import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  type DashboardCardV2,
  type DashboardConfigV2,
  dashboardConfigV2Schema,
} from "@/lib/custom-dashboards/contract/config-v2";
import type { CardSize } from "@/lib/custom-dashboards/contract/sizes";
import { readPrivateCanvasCardData } from "@/lib/custom-dashboards/server/canvas-private";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import type { Env } from "@/lib/edge/types";

/**
 * Two sites of one team over four weeks in the released schema, read through
 * the private dashboard host. The ids are the ones the shared answers name,
 * so every preset can be asked of real SQL.
 */
export const NOW = Date.parse("2026-12-16T15:00:00Z");
const DAY = 86_400_000;
/** The last two weeks; the two before them are the previous period. */
export const REPORT = { from: NOW - 14 * DAY, to: NOW };

const PAGES = ["/", "/pricing", "/docs", "/blog/launch", "/about"];
const SOURCES = ["", "google.com", "news.example", "github.com"];
const PLACES = [
  ["US", "California", "San Francisco", "NA", "America/Los_Angeles"],
  ["DE", "Berlin", "Berlin", "EU", "Europe/Berlin"],
  ["CN", "Zhejiang", "Hangzhou", "AS", "Asia/Shanghai"],
] as const;
const CLIENTS = [
  ["desktop", "Chrome", "Windows", "en-US", 1920],
  ["mobile", "Safari", "iOS", "de-DE", 390],
  ["tablet", "Firefox", "Android", "zh-CN", 1024],
] as const;

function insert(db: DatabaseSync, table: string, row: object) {
  const columns = Object.keys(row);
  db.prepare(
    `INSERT INTO ${table}(${columns.join(",")}) VALUES (${columns
      .map(() => "?")
      .join(",")})`,
  ).run(...Object.values(row));
}

export function openPresetDatabase({ migrate = false } = {}) {
  const db = new DatabaseSync(":memory:");
  if (migrate) {
    const migrations = readdirSync("migrations")
      .filter((file) => file.endsWith(".sql"))
      .sort();
    for (const file of migrations)
      db.exec(readFileSync(join("migrations", file), "utf8"));
  } else {
    db.exec(readFileSync("docs/schema.sql", "utf8"));
  }
  db.exec(`INSERT INTO users(id,email,username,system_role)
      VALUES ('owner','owner@example.test','owner','user');
    INSERT INTO teams(id,name,slug,owner_user_id)
      VALUES ('team-a','Team','team','owner');
    INSERT INTO sites(id,team_id,name,domain) VALUES
      ('site-a','team-a','A','a.test'),('site-b','team-a','B','b.test');
    INSERT INTO site_identities(site_pk,site_id) VALUES (1,'site-a'),(2,'site-b');
    INSERT INTO event_names(id,site_pk,name) VALUES (11,1,'signup'),(12,1,'open');`);
  const filter = { filterDslVersion: 1 };
  const definition = (id: string, kind: string, version: number, c: object) =>
    insert(db, "analysis_definitions", {
      id,
      site_id: "site-a",
      kind,
      name: id,
      config_json: JSON.stringify(c),
      config_version: version,
    });
  definition("goal-1", "goal", 1, {
    ...filter,
    filterDsl: 'page.path eq "/pricing"',
  });
  definition("funnel-1", "funnel", 2, {
    ...filter,
    progressionScope: "session",
    conversionWindowMs: null,
    steps: [
      { id: "one", filterDsl: 'page.path eq "/"' },
      { id: "two", filterDsl: 'page.path eq "/pricing"' },
    ],
  });
  for (const [index, siteId] of ["site-a", "site-b"].entries())
    for (let day = 0; day < 28; day++)
      // More sessions on some days, and twice as many on the first site.
      for (let s = 0; s < (index ? 2 : 4) + (day % 3); s++) {
        const session = `${siteId}-${day}-${s}`;
        const start = NOW - 60_000 - (day * 24 + s * 3) * 3_600_000;
        const place = PLACES[(day + s) % PLACES.length]!;
        const client = CLIENTS[(s + index) % CLIENTS.length]!;
        for (let page = 0; page <= (day + s) % 3; page++)
          insert(db, "visits", {
            visit_id: `${session}-${page}`,
            site_pk: index + 1,
            site_id: siteId,
            session_id: session,
            // Visitors come back every fifth day.
            visitor_id: `${siteId}-visitor-${day % 5}-${s}`,
            status: "complete",
            started_at: start + page * 1_000,
            last_activity_at: start + page * 1_000 + 500,
            duration_ms: 4_000 + ((day * 7 + s * 13 + page * 29) % 60) * 1_000,
            pathname: PAGES[(page + s) % PAGES.length]!,
            title: "Page " + String((page + s) % PAGES.length),
            hostname: siteId + ".test",
            referrer_host: page ? "" : SOURCES[(day + s) % SOURCES.length]!,
            referrer_url:
              page || !SOURCES[(day + s) % SOURCES.length]
                ? ""
                : `https://${SOURCES[(day + s) % SOURCES.length]}/`,
            utm_source: s % 2 ? "newsletter" : "",
            utm_medium: s % 2 ? "email" : "",
            utm_campaign: s % 2 ? "winter" : "",
            country: place[0],
            region: place[1],
            city: place[2],
            continent: place[3],
            timezone: place[4],
            as_organization: "Example Net",
            device_type: client[0],
            browser: client[1],
            os: client[2],
            os_version: "1",
            language: client[3],
            screen_width: client[4],
            screen_height: 900,
            perf_ttfb_ms: 200 + day * 10,
            perf_fcp_ms: 900 + s * 100,
            perf_lcp_ms: 1_500 + ((day + s) % 9) * 200,
            perf_cls: 0.02 * (s + 1),
            perf_inp_ms: 80 + s * 40,
          });
        if (index) continue;
        const payload = JSON.stringify({
          plan: s % 2 ? "pro" : "free",
          property: 5 + ((day * 11 + s * 7) % 90),
          secondProperty: 10 + ((day * 3 + s) % 80),
        });
        for (let at = 0; at <= s % 2; at++)
          insert(db, "events", {
            event_id: `${session}-e${at}`,
            site_pk: 1,
            event_name_id: 11,
            occurred_at: start + 200 + at,
            received_at: start + 200 + at,
            source: "browser",
            visit_id: `${session}-0`,
            properties_json: payload,
            node_count: 4,
            payload_bytes: payload.length,
          });
      }
  const env = {
    DB: createSqliteD1Database(db),
    MAIN_SECRET: "local-canvas-test-only",
    SITE_SETTINGS_KV: { get: async () => null },
  } as unknown as Env;
  return { db, env };
}

const fixtureSession = {
  userId: "owner",
  username: "owner",
  displayName: "owner",
  systemRole: "user",
  exp: 9_999_999_999,
} as const;

function fixtureRange(report: typeof REPORT) {
  return {
    kind: "absolute",
    from: new Date(report.from).toISOString(),
    to: new Date(report.to).toISOString(),
    timeZone: "UTC",
  } as const;
}

/** Reads the card as a team dashboard does, compared with the period before. */
export function readPresetCard(
  env: Env,
  card: DashboardCardV2,
  size: CardSize,
  report = REPORT,
  /** Whether the page's header compares with the period before. */
  compared = true,
) {
  return readPrivateCanvasCardData(
    new Request("https://app.test/api/private/dashboards"),
    env,
    {
      session: fixtureSession,
      dashboardTeamId: "team-a",
      allowScopedExplore: true,
      visibleOnly: true,
      config: dashboardConfigV2Schema.parse({
        version: 2,
        defaults: { comparison: { mode: "previous" } },
        cards: [card],
        layout: { baseColumns: 6, items: [{ cardId: card.id, size }] },
      }),
      card,
      timeRange: fixtureRange(report),
      nowMs: NOW,
    },
  );
}

/** Same site-bound Canvas host used by private official and custom analysis reads. */
export function readProjectPresetCard(
  env: Env,
  config: DashboardConfigV2,
  card: DashboardCardV2,
  report = REPORT,
  /** Whether the page's header compares with the period before. */
  compared = true,
) {
  return readPrivateCanvasCardData(
    new Request("https://app.test/api/private/custom-analyses?siteId=site-a"),
    env,
    {
      session: fixtureSession,
      dashboardTeamId: null,
      project: { kind: "site", siteId: "site-a", revision: "preset-fixture" },
      config,
      card,
      visibleOnly: true,
      timeRange: fixtureRange(report),
      ...(compared ? { reference: { mode: "previous" as const } } : {}),
      nowMs: NOW,
    },
  );
}
