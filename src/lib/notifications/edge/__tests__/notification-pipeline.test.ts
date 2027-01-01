import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  AI_BACKGROUND_USER_ID,
  AI_MODELS,
  AI_REPORT_FEATURE,
  SYSTEM_AI_CONFIG_KEY,
} from "@/lib/ai/config";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import type { Actor } from "@/lib/edge/admin/auth";
import { AiUsageLedger } from "@/lib/edge/ai/ledger";
import { REPORT_SUMMARY_TIME_MS } from "@/lib/edge/ai/report-summary";
import { isBackgroundAiUsable, readAiConfig } from "@/lib/edge/ai/workers-ai";
import { encryptNotificationSecret } from "@/lib/edge/auth/secret-encryption";
import { DurableSqlHarness } from "@/lib/edge/ingest/__tests__/v2-harness";
import type { ScheduledTaskContext } from "@/lib/edge/scheduled-tasks/runner";
import type { Env } from "@/lib/edge/types";
import { notificationChartOf } from "@/lib/notifications/chart";
import { loadNotificationChart } from "@/lib/notifications/edge/chart-data";
import {
  handleNotificationImageRequest,
  NOTIFICATION_IMAGE_PATH,
  notificationImageUrl,
} from "@/lib/notifications/edge/chart-image-endpoint";
import { runNotificationTick } from "@/lib/notifications/edge/notification-task";
import {
  createNotificationRule,
  type NotificationRule,
} from "@/lib/notifications/edge/rule-store";
import { SYSTEM_NOTIFICATION_EMAIL_CONFIG_KEY } from "@/lib/notifications/email-config";
import { DEFAULT_RETENTION_CONFIG } from "@/lib/retention";

const HOUR = 3600;
const HOUR_MS = HOUR * 1000;
const NOW = Date.parse("2026-12-10T09:00:00Z") / 1000;
const NOW_MS = NOW * 1000;
const NOW_HOUR = Math.floor(NOW_MS / HOUR_MS);
const BASE_URL = "https://analytics.example.test";
const actor = { user: { id: "owner" }, isAdmin: true } as unknown as Actor;

interface CapturedEmail {
  from: string;
  to: string[];
  subject: string;
  text?: string;
  html?: string;
}

interface StoredMessageRow {
  id: string;
  rule_id: string | null;
  type: string;
  title: string;
  data_json: string;
  delivery_results_json: string;
}

let db: DatabaseSync;
let ledger: AiUsageLedger;
let aiRun: ReturnType<typeof vi.fn<() => Promise<unknown>>>;
let sentEmails: CapturedEmail[];
let env: Env;
let context: ScheduledTaskContext;
let warnLogs: Array<{ code: string; details?: Record<string, unknown> }>;

const setClock = (seconds: number) => vi.setSystemTime(seconds * 1000);

function writeConfig(key: string, value: Record<string, unknown>) {
  db.prepare(
    `INSERT INTO configs (config_key, value_json, updated_at, created_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(config_key) DO UPDATE SET
       value_json = excluded.value_json,
       updated_at = excluded.updated_at`,
  ).run(key, JSON.stringify(value), NOW, NOW);
}

function seedRollupHour(input: {
  sitePk: number;
  siteId: string;
  hourBucket: number;
  views: number;
  visitorIds: string[];
  sessions?: Array<[string, number]>;
}) {
  const sessions =
    input.sessions ??
    input.visitorIds.map((visitorId): [string, number] => [
      `sess-${visitorId}`,
      1,
    ]);
  db.prepare(
    `INSERT INTO visit_hourly_rollups (
       site_pk, site_id, hour_bucket, views, sessions, visitors, bounces,
       duration_ms_sum, duration_ms_count, visitor_set_json, session_counts_json,
       input_cutoff_ms
     ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`,
  ).run(
    input.sitePk,
    input.siteId,
    input.hourBucket,
    input.views,
    sessions.length,
    input.visitorIds.length,
    input.views * 3000,
    input.views,
    JSON.stringify(input.visitorIds),
    JSON.stringify(sessions),
    (input.hourBucket + 1) * HOUR_MS,
  );
}

function seedAggregationState(
  sitePk: number,
  siteId: string,
  aggregatedUntilHour = NOW_HOUR + 1,
) {
  db.prepare(
    `INSERT INTO visit_hourly_aggregation_state (
       site_pk, site_id, aggregated_until_hour, lag_hours
     ) VALUES (?, ?, ?, 0)
     ON CONFLICT(site_pk) DO UPDATE SET
       aggregated_until_hour = excluded.aggregated_until_hour`,
  ).run(sitePk, siteId, aggregatedUntilHour);
}

function seedDailyReportTraffic(
  sitePk: number,
  siteId: string,
  hostname: string,
  dayStartMs: number,
  visitorCount: number,
) {
  const startHour = Math.floor(dayStartMs / HOUR_MS);
  const visitorIds = Array.from(
    { length: visitorCount },
    (_, index) => `${siteId}-v-${startHour}-${index}`,
  );
  seedRollupHour({
    sitePk,
    siteId,
    hourBucket: startHour + 10,
    views: visitorCount * 2,
    visitorIds,
  });
  // Seed a couple of raw visits for top pages / referrers queries.
  for (let index = 0; index < 3; index += 1) {
    const startedAt = dayStartMs + (10 * HOUR + index * 60) * 1000;
    db.prepare(
      `INSERT INTO visits (
         visit_id, site_pk, site_id, visitor_id, session_id, status,
         started_at, last_activity_at, pathname, hostname, referrer_host
       ) VALUES (?, ?, ?, ?, ?, 'closed', ?, ?, ?, ?, ?)`,
    ).run(
      `${siteId}-visit-${startHour}-${index}`,
      sitePk,
      siteId,
      visitorIds[index]!,
      `sess-${visitorIds[index]!}`,
      startedAt,
      startedAt + 5000,
      index === 0 ? "/pricing" : "/",
      hostname,
      index === 0 ? "news.ycombinator.com" : "",
    );
  }
}

function extractChartImageUrls(html: string | undefined): string[] {
  if (!html) return [];
  const matches = html.match(
    /https:\/\/[^"'<>\s]+notification-image[^"'<>\s]*/g,
  );
  return [
    ...new Set((matches ?? []).map((url) => url.replaceAll("&amp;", "&"))),
  ];
}

function storedMessages(): StoredMessageRow[] {
  return db
    .prepare(
      `SELECT id, rule_id, type, title, data_json, delivery_results_json
       FROM notification_messages
       ORDER BY rowid ASC`,
    )
    .all() as unknown as StoredMessageRow[];
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  setClock(NOW - HOUR);

  db = new DatabaseSync(":memory:");
  db.exec(readFileSync("docs/schema.sql", "utf8"));
  db.exec(`
    PRAGMA foreign_keys = ON;
    INSERT INTO users (id, username, email, system_role) VALUES
      ('owner', 'owner', 'owner@example.test', 'user');
    INSERT INTO teams (id, name, slug, owner_user_id) VALUES
      ('team-1', 'Team One', 'team-one', 'owner');
    INSERT INTO sites (id, team_id, name, domain) VALUES
      ('site-1', 'team-1', 'Alpha', 'alpha.example'),
      ('site-2', 'team-1', 'Beta', 'beta.example'),
      ('site-3', 'team-1', 'Gamma', 'gamma.example');
    INSERT INTO site_identities (site_pk, site_id) VALUES
      (1, 'site-1'),
      (2, 'site-2'),
      (3, 'site-3');
    INSERT INTO team_members (team_id, user_id, role, site_ids_json) VALUES
      ('team-1', 'owner', 'owner', '["site-1","site-2","site-3"]');
  `);

  const storage = new DurableSqlHarness();
  ledger = new AiUsageLedger(
    { storage } as unknown as DurableObjectState,
    {} as Env,
  );
  aiRun = vi.fn<() => Promise<unknown>>();
  sentEmails = [];
  warnLogs = [];

  env = {
    DB: createSqliteD1Database(db),
    MAIN_SECRET: "pipeline-test-main-secret",
    AI: { run: aiRun } as unknown as Ai,
    AI_LEDGER_DO: {
      idFromName: (name: string) => name as unknown as DurableObjectId,
      get: () => ledger,
    } as unknown as Env["AI_LEDGER_DO"],
  } as unknown as Env;

  const encryptedResendKey = await encryptNotificationSecret(
    env,
    "re_test_pipeline_key",
  );
  writeConfig(SYSTEM_NOTIFICATION_EMAIL_CONFIG_KEY, {
    version: 1,
    enabled: true,
    provider: "resend",
    fromName: "InsightFlare",
    fromEmail: "alerts@example.test",
    replyTo: "",
    baseUrl: BASE_URL,
    resend: {
      apiKeyEncrypted: encryptedResendKey,
      apiKeyHint: "re_t...key",
      configured: true,
    },
    updatedAt: NOW,
    updatedByUserId: "owner",
  });

  const externalFetch: typeof fetch = vi.fn(async (_input, init) => {
    const payload = JSON.parse(String(init?.body ?? "{}")) as CapturedEmail;
    sentEmails.push(payload);
    return new Response(JSON.stringify({ id: `re_msg_${sentEmails.length}` }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });

  const noopLog = vi.fn(async () => {});
  context = {
    env,
    runId: "pipeline-run-1",
    startedAt: Date.now(),
    logger: {
      debug: noopLog,
      info: noopLog,
      warn: vi.fn(
        async (
          code: string,
          _message: string,
          details?: Record<string, unknown>,
        ) => {
          warnLogs.push({ code, details });
        },
      ),
      error: noopLog,
    },
    externalFetch,
    retention: DEFAULT_RETENTION_CONFIG,
  } as unknown as ScheduledTaskContext;
});

afterEach(() => {
  vi.useRealTimers();
  db.close();
});

describe("notification pipeline integration (real SQLite + DurableSqlHarness)", () => {
  it("evaluates a milestone rule, renders a valid chart and HTTP 200 SVG email image, and guards milestone chart edge cases", async () => {
    seedAggregationState(1, "site-1");
    // Seed cumulative views across two days before NOW reaching 1,050 views.
    seedRollupHour({
      sitePk: 1,
      siteId: "site-1",
      hourBucket: NOW_HOUR - 30,
      views: 600,
      visitorIds: ["v1", "v2"],
    });
    seedRollupHour({
      sitePk: 1,
      siteId: "site-1",
      hourBucket: NOW_HOUR - 2,
      views: 450,
      visitorIds: ["v3", "v4"],
    });

    const rule = await createNotificationRule(env, actor, {
      teamId: "team-1",
      siteId: "site-1",
      name: "1k views milestone",
      type: "milestone",
      schedule: { kind: "interval", everyMinutes: 30 },
      condition: { metric: "views", step: 1000 },
      recipient: { mode: "creator" },
    });
    // Record a baseline below 1,000 so crossing 1,000 triggers on the due tick.
    db.prepare(
      `UPDATE notification_rules
       SET state_json = ?, last_checked_at = ?, next_run_at = ?
       WHERE id = ?`,
    ).run(
      JSON.stringify({
        milestone: { views: { lastBucket: 0, lastValue: 600 } },
      }),
      NOW - HOUR,
      NOW,
      rule.id,
    );

    setClock(NOW);
    const outcome = await runNotificationTick(context);
    expect(outcome.status).toBe("success");
    expect(outcome.summary).toMatchObject({
      rulesScanned: 1,
      rulesTriggered: 1,
      messagesCreated: 1,
      emailSent: 1,
      emailFailed: 0,
    });

    const rows = storedMessages();
    expect(rows).toHaveLength(1);
    const data = JSON.parse(rows[0]!.data_json) as Record<string, unknown>;
    const persistedChart = notificationChartOf(data.chart);
    expect(persistedChart).not.toBeNull();
    expect(persistedChart!.kind).toBe("lines");
    expect(persistedChart!.level).toBe(1000);
    expect(persistedChart!.marks).toBeDefined();
    expect(persistedChart!.marks!.every((at) => at >= 0)).toBe(true);

    expect(sentEmails).toHaveLength(1);
    const imageUrls = extractChartImageUrls(sentEmails[0]!.html);
    expect(imageUrls).toHaveLength(1);
    expect(new URL(imageUrls[0]!).pathname).toBe(NOTIFICATION_IMAGE_PATH);

    const imageResponse = await handleNotificationImageRequest(
      new Request(imageUrls[0]!),
      env,
    );
    expect(imageResponse.status).toBe(200);
    expect(imageResponse.headers.get("content-type")).toContain(
      "image/svg+xml",
    );
    const svg = await imageResponse.text();
    expect(svg).toContain("<svg");
    expect(svg).not.toContain("NaN");

    // Edge cases against real SQLite rollups:
    // 1) data.value < data.bucket (950 < 1000) -> no -1 in marks, accepted by notificationChartOf, HTTP 200 SVG
    const belowRule: NotificationRule = { ...rule };
    const belowChart = await loadNotificationChart(
      env,
      belowRule,
      {
        type: "milestone",
        severity: "success",
        requiresAttention: false,
        title: "Milestone",
        summary: "Milestone",
        bodyText: "Milestone",
        data: { metric: "views", value: 950, bucket: 1000 },
      },
      NOW,
    );
    expect(belowChart).toBeDefined();
    expect(belowChart!.marks).toBeUndefined();
    expect(notificationChartOf(belowChart)).toBe(belowChart);

    const belowUrl = await notificationImageUrl(
      env,
      BASE_URL,
      belowChart!,
      "positive",
    );
    expect(belowUrl).not.toBeNull();
    const belowResponse = await handleNotificationImageRequest(
      new Request(belowUrl!),
      env,
    );
    expect(belowResponse.status).toBe(200);
    expect(belowResponse.headers.get("content-type")).toContain(
      "image/svg+xml",
    );

    // 2) missing data.value -> returns undefined rather than invalid chart
    const missingValueChart = await loadNotificationChart(
      env,
      belowRule,
      {
        type: "milestone",
        severity: "success",
        requiresAttention: false,
        title: "Milestone",
        summary: "Milestone",
        bodyText: "Milestone",
        data: { metric: "views", bucket: 1000 },
      },
      NOW,
    );
    expect(missingValueChart).toBeUndefined();
  });

  it("evaluates a window-based threshold rule through windowsChart and renders an HTTP 200 SVG email image", async () => {
    seedAggregationState(1, "site-1");
    for (let offset = 1; offset <= 6; offset += 1) {
      seedRollupHour({
        sitePk: 1,
        siteId: "site-1",
        hourBucket: NOW_HOUR - offset,
        views: offset === 1 ? 240 : 40,
        visitorIds: Array.from(
          { length: offset === 1 ? 15 : 5 },
          (_, index) => `w-${offset}-${index}`,
        ),
      });
    }

    const rule = await createNotificationRule(env, actor, {
      teamId: "team-1",
      siteId: "site-1",
      name: "Hourly views spike",
      type: "threshold",
      schedule: { kind: "interval", everyMinutes: 30 },
      condition: {
        version: 2,
        timezone: "UTC",
        combinator: "any",
        conditions: [
          {
            metric: "views",
            window: { kind: "rolling", hours: 1 },
            compare: "value",
            operator: ">=",
            value: 200,
          },
        ],
      },
      recipient: { mode: "creator" },
    });
    db.prepare(
      "UPDATE notification_rules SET next_run_at = ? WHERE id = ?",
    ).run(NOW, rule.id);

    setClock(NOW);
    const outcome = await runNotificationTick(context);
    expect(outcome.status).toBe("success");
    expect(outcome.summary).toMatchObject({
      rulesScanned: 1,
      rulesTriggered: 1,
      messagesCreated: 1,
      emailSent: 1,
    });

    const rows = storedMessages();
    expect(rows).toHaveLength(1);
    const data = JSON.parse(rows[0]!.data_json) as Record<string, unknown>;
    const chart = notificationChartOf(data.chart);
    expect(chart).not.toBeNull();
    expect(chart!.kind).toBe("bars");
    expect(chart!.times).toHaveLength(chart!.values.length);
    expect(chart!.values.at(-1)).toBe(240);

    expect(sentEmails).toHaveLength(1);
    const imageUrls = extractChartImageUrls(sentEmails[0]!.html);
    expect(imageUrls).toHaveLength(1);
    const imageResponse = await handleNotificationImageRequest(
      new Request(imageUrls[0]!),
      env,
    );
    expect(imageResponse.status).toBe(200);
    expect(imageResponse.headers.get("content-type")).toContain(
      "image/svg+xml",
    );
  });

  it("reads D1 AI config with userDailyLimit=0, accounts to AI_BACKGROUND_USER_ID, and enforces dailyLimit across multiple due reports", async () => {
    const yesterdayStartMs = Date.parse("2026-12-09T00:00:00Z");
    const twoDaysAgoStartMs = Date.parse("2026-12-08T00:00:00Z");

    for (const [sitePk, siteId, host] of [
      [1, "site-1", "alpha.example"],
      [2, "site-2", "beta.example"],
    ] as const) {
      seedAggregationState(sitePk, siteId);
      seedDailyReportTraffic(sitePk, siteId, host, twoDaysAgoStartMs, 20);
      seedDailyReportTraffic(sitePk, siteId, host, yesterdayStartMs, 30);
    }

    // Configure AI in D1 configs with interactive userDailyLimit = 0 and a tight dailyLimit
    // that allows the first report summary (~22 neurons) but rejects the second via AiUsageLedger.
    writeConfig(SYSTEM_AI_CONFIG_KEY, {
      enabled: true,
      dailyLimit: 200,
      userDailyLimit: 0,
      model: AI_MODELS[0].id,
      updatedAt: NOW,
    });

    const storedAiConfig = await readAiConfig(env);
    expect(storedAiConfig.userDailyLimit).toBe(0);
    expect(isBackgroundAiUsable(env, storedAiConfig)).toBe(true);

    aiRun.mockResolvedValue({
      choices: [
        {
          message: {
            content: "- Visitors were up 50% compared with the previous day.",
          },
        },
      ],
      usage: {
        prompt_tokens: 600,
        completion_tokens: 40,
        neurons: 45,
      },
    });

    const ruleOne = await createNotificationRule(env, actor, {
      teamId: "team-1",
      siteId: "site-1",
      name: "Alpha daily report",
      type: "report",
      schedule: { kind: "daily", time: "09:00", timezone: "UTC" },
      condition: { reportType: "daily", aiSummary: true },
      recipient: { mode: "creator" },
    });
    const ruleTwo = await createNotificationRule(env, actor, {
      teamId: "team-1",
      siteId: "site-2",
      name: "Beta daily report",
      type: "report",
      schedule: { kind: "daily", time: "09:00", timezone: "UTC" },
      condition: { reportType: "daily", aiSummary: true },
      recipient: { mode: "creator" },
    });
    db.prepare(
      "UPDATE notification_rules SET next_run_at = ? WHERE id IN (?, ?)",
    ).run(NOW, ruleOne.id, ruleTwo.id);

    setClock(NOW);
    const outcome = await runNotificationTick(context);
    expect(outcome.status).toBe("success");
    expect(outcome.summary).toMatchObject({
      rulesScanned: 2,
      rulesTriggered: 2,
      messagesCreated: 2,
      emailSent: 2,
    });

    // Only the first report reached Workers AI; the second was blocked by AiUsageLedger background/daily limit
    // (background daily limit = min(2000, 200 / 4) = 50; first settled 45 neurons, second estimate exceeds remaining 5).
    expect(aiRun).toHaveBeenCalledTimes(1);

    const usageToday = await ledger.history("neurons", 1);
    expect(usageToday.used).toBe(45);
    expect(usageToday.reserved).toBe(0);
    expect(usageToday.entries).toEqual([
      {
        userId: AI_BACKGROUND_USER_ID,
        feature: AI_REPORT_FEATURE,
        model: AI_MODELS[0].id,
        amount: 45,
        inputTokens: 600,
        cachedTokens: 0,
        outputTokens: 40,
        requests: 1,
      },
    ]);

    const rows = storedMessages();
    expect(rows).toHaveLength(2);
    const firstData = JSON.parse(rows[0]!.data_json) as Record<string, unknown>;
    const secondData = JSON.parse(rows[1]!.data_json) as Record<
      string,
      unknown
    >;
    expect(firstData.overview).toEqual([
      "Visitors were up 50% compared with the previous day.",
    ]);
    expect(secondData.overview).toBeUndefined();
    expect(sentEmails).toHaveLength(2);
    expect(
      warnLogs.some(
        (entry) =>
          entry.code === "notification_report_summary_skipped" &&
          entry.details?.ruleId === ruleTwo.id &&
          (entry.details?.reason === "user_limit" ||
            entry.details?.reason === "daily_limit"),
      ),
    ).toBe(true);
  });

  it("enforces shared cache.reportSummaryTime across multiple due report rules and delivers later reports without AI summary", async () => {
    const yesterdayStartMs = Date.parse("2026-12-09T00:00:00Z");
    const twoDaysAgoStartMs = Date.parse("2026-12-08T00:00:00Z");

    for (const [sitePk, siteId, host] of [
      [1, "site-1", "alpha.example"],
      [2, "site-2", "beta.example"],
      [3, "site-3", "gamma.example"],
    ] as const) {
      seedAggregationState(sitePk, siteId);
      seedDailyReportTraffic(sitePk, siteId, host, twoDaysAgoStartMs, 20);
      seedDailyReportTraffic(sitePk, siteId, host, yesterdayStartMs, 30);
    }

    writeConfig(SYSTEM_AI_CONFIG_KEY, {
      enabled: true,
      dailyLimit: 8000,
      userDailyLimit: 0,
      model: AI_MODELS[0].id,
      updatedAt: NOW,
    });

    // Advance the fake Date clock inside env.AI.run so two calls consume the full REPORT_SUMMARY_TIME_MS budget.
    aiRun.mockImplementation(() => {
      vi.setSystemTime(Date.now() + REPORT_SUMMARY_TIME_MS / 2);
      return Promise.resolve({
        choices: [
          {
            message: {
              content: "- Visitors were up 50% compared with the previous day.",
            },
          },
        ],
        usage: {
          prompt_tokens: 500,
          completion_tokens: 30,
          neurons: 10,
        },
      });
    });

    const rules: NotificationRule[] = [];
    for (const [siteId, name] of [
      ["site-1", "Alpha report"],
      ["site-2", "Beta report"],
      ["site-3", "Gamma report"],
    ] as const) {
      const created = await createNotificationRule(env, actor, {
        teamId: "team-1",
        siteId,
        name,
        type: "report",
        schedule: { kind: "daily", time: "09:00", timezone: "UTC" },
        condition: { reportType: "daily", aiSummary: true },
        recipient: { mode: "creator" },
      });
      rules.push(created);
    }
    db.prepare(
      "UPDATE notification_rules SET next_run_at = ? WHERE id IN (?, ?, ?)",
    ).run(NOW, rules[0]!.id, rules[1]!.id, rules[2]!.id);

    setClock(NOW);
    const outcome = await runNotificationTick(context);
    expect(outcome.status).toBe("success");
    expect(outcome.summary).toMatchObject({
      rulesScanned: 3,
      rulesTriggered: 3,
      messagesCreated: 3,
      emailSent: 3,
    });

    // First two reports used the entire REPORT_SUMMARY_TIME_MS budget; third skipped Workers AI immediately.
    expect(aiRun).toHaveBeenCalledTimes(2);

    const rows = storedMessages();
    expect(rows).toHaveLength(3);
    expect(
      (JSON.parse(rows[0]!.data_json) as Record<string, unknown>).overview,
    ).toEqual(["Visitors were up 50% compared with the previous day."]);
    expect(
      (JSON.parse(rows[1]!.data_json) as Record<string, unknown>).overview,
    ).toEqual(["Visitors were up 50% compared with the previous day."]);
    expect(
      (JSON.parse(rows[2]!.data_json) as Record<string, unknown>).overview,
    ).toBeUndefined();
    expect(sentEmails).toHaveLength(3);
    expect(
      warnLogs.some(
        (entry) =>
          entry.code === "notification_report_summary_skipped" &&
          entry.details?.ruleId === rules[2]!.id &&
          entry.details?.reason === "no_time_left",
      ),
    ).toBe(true);
  });
});
