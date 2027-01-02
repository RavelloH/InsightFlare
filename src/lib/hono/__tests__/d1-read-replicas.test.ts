import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import { requireObservedFactReadScope } from "@/lib/edge/analytics/application/query-validation";
import { prepareScopedApiPageEventConversion } from "@/lib/edge/analytics/composition/edge-runtime";
import {
  createQueryTime,
  teamQueryContext,
} from "@/lib/edge/analytics/contract";
import type { SiteId, TeamId } from "@/lib/edge/analytics/contract/types";
import { createSemanticSubjectDomain } from "@/lib/edge/analytics/engine/semantic/subject";
import { createSemanticTemporalDomains } from "@/lib/edge/analytics/engine/semantic/time";
import { DASHBOARD_QUERY_PATHS } from "@/lib/edge/analytics/interfaces/dashboard/protocol/router";
import { insertFixtureEvent } from "@/lib/edge/analytics/providers/d1/internal/__tests__/m3-event-fixture";
import {
  readObservedSessionEvidenceFacts,
  readObservedSessionFacts,
  readScopedObservedHistogramPartitionsFromD1,
} from "@/lib/edge/analytics/providers/d1/internal/team";
import {
  readRawObservedVisitHoursFromD1,
  readRawVisitSiteMetricPartitionsFromD1,
} from "@/lib/edge/analytics/providers/d1/internal/visit-explore";
import type { InvocationMetricsPoint } from "@/lib/edge/analytics-engine/invocation-schema";
import { createSessionToken } from "@/lib/edge/auth/session-auth";
import {
  allowReplicaReads,
  instrumentEnv,
} from "@/lib/edge/observability/bindings";
import { createInvocationLogger } from "@/lib/edge/observability/logger";
import type { Env } from "@/lib/edge/types";
import { apiApp } from "@/lib/hono/app";

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 0, 20, 10, 30);
const FROM = NOW - 5 * 24 * HOUR;
const ORIGIN = "https://insight.example.org";
/** What a replica may be asked for. Everything else belongs to the primary. */
const FACT_TABLES = new Set([
  "visits",
  "visit_hourly_rollups",
  "visit_hourly_aggregation_state",
  "events",
  "event_names",
  "event_hourly_rollups",
  "event_hourly_aggregation_state",
  "event_dirty_hours",
  "event_property_paths",
  "event_property_value_catalog",
  // Which site a fact belongs to, joined in the statements that read facts.
  "sites",
  "site_identities",
]);

function seed(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync("docs/schema.sql", "utf8"));
  db.exec(`PRAGMA foreign_keys = OFF;
    INSERT INTO users(id,email,username) VALUES('u','user@example.org','test');
    INSERT INTO teams(id,name,slug,owner_user_id) VALUES('t','Team','team','u');
    INSERT INTO team_members(team_id,user_id) VALUES('t','u');
    INSERT INTO sites(id,team_id,name,domain,created_at,updated_at)
      VALUES('s','t','Site','example.org',${(FROM - HOUR) / 1000},${(FROM - HOUR) / 1000});
    INSERT OR IGNORE INTO site_identities(site_pk,site_id) VALUES(1,'s');
    INSERT INTO event_names(id,site_pk,name) VALUES(1,(SELECT site_pk FROM site_identities WHERE site_id='s'),'signup');`);
  const { site_pk: sitePk } = db
    .prepare("SELECT site_pk FROM site_identities WHERE site_id='s'")
    .get() as { site_pk: number };
  for (let i = 0; i < 40; i++) addVisit(db, sitePk, i, FROM + i * 2.9 * HOUR);
  // All but the last day is aggregated, so reports join both kinds of facts.
  const until = Math.floor(NOW / HOUR) - 24;
  db.exec(`INSERT INTO visit_hourly_aggregation_state(site_id,site_pk,aggregated_until_hour)
      VALUES('s',${sitePk},${until});
    INSERT INTO visit_hourly_rollups(site_id,site_pk,hour_bucket,views,sessions,visitors,
      duration_ms_sum,duration_ms_count,visitor_set_json,session_counts_json,input_cutoff_ms)
    SELECT 's',${sitePk},started_at/${HOUR},1,1,1,duration_ms,1,json_array(visitor_id),
      json_array(json_array(session_id,1)),${NOW}
    FROM visits WHERE started_at/${HOUR} <= ${until}`);
  return db;
}

function addVisit(db: DatabaseSync, sitePk: number, i: number, at: number) {
  const startedAt = Math.round(at);
  db.prepare(
    `INSERT INTO visits(visit_id,site_id,site_pk,visitor_id,session_id,status,started_at,last_activity_at,
      duration_ms,pathname,hostname,title,referrer_host,utm_source,country,browser,os,device_type,language,
      latitude,longitude,timezone,perf_lcp_ms)
     VALUES(?,'s',?,?,?,'complete',?,?,?,?,'example.org','Title',?,?,?,?,'Windows','desktop','en',1.5,2.5,'UTC',900)`,
  ).run(
    `v${i}`,
    sitePk,
    `person${i % 7}`,
    `session${i >> 1}`,
    startedAt,
    startedAt + 1000,
    1000 + i,
    `/page-${i % 4}`,
    i % 3 ? "ref.example" : "",
    i % 5 ? "" : "mail",
    i % 2 ? "SG" : "DE",
    i % 2 ? "Chrome" : "Firefox",
  );
  if (i % 2)
    insertFixtureEvent(db, {
      sitePk,
      eventId: `e${i}`,
      eventNameId: 1,
      occurredAt: startedAt + 10,
      visitId: `v${i}`,
      properties: { plan: i % 4 ? "pro" : "free" },
    });
}

/** Answers with where it ran, as a remote D1 does. */
function served(db: DatabaseSync, sql: string[], region: string) {
  const local = createSqliteD1Database(db);
  const meta = (result: D1Result) => ({
    ...result,
    meta: {
      ...result.meta,
      rows_read: 1,
      served_by_region: region,
      served_by_primary: region === "WNAM",
      timings: { sql_duration_ms: 2 },
    },
  });
  const statements = new WeakMap<object, D1PreparedStatement>();
  const wrap = (statement: D1PreparedStatement, text: string) => {
    const wrapped = {
      bind: (...values: unknown[]) => wrap(statement.bind(...values), text),
      first: (column?: string) => {
        sql.push(text);
        return statement.first(column as string);
      },
      all: async () => {
        sql.push(text);
        return meta(await statement.all());
      },
      run: async () => {
        sql.push(text);
        return meta(await statement.run());
      },
    } as unknown as D1PreparedStatement;
    statements.set(wrapped, statement);
    return wrapped;
  };
  return {
    prepare: (text: string) => wrap(local.prepare(text), text),
    batch: async (items: D1PreparedStatement[]) =>
      (await local.batch(items.map((item) => statements.get(item)!))).map(meta),
  };
}

function replicatedD1(primary: DatabaseSync, replica: DatabaseSync) {
  const primarySql: string[] = [];
  const replicaSql: string[] = [];
  const sessions: string[] = [];
  const near = served(replica, replicaSql, "APAC");
  const far = served(primary, primarySql, "WNAM");
  const DB = {
    ...far,
    withSession(start: string) {
      sessions.push(start);
      let asked = start !== "first-primary";
      return {
        prepare: (text: string) => {
          const to = asked ? near : far;
          asked = true;
          return to.prepare(text);
        },
        batch: near.batch,
        getBookmark: () => null,
      };
    },
  } as unknown as D1Database;
  return { DB, primarySql, replicaSql, sessions };
}

/** A replica of the facts alone: any other read of it fails. */
function factsOnly(): DatabaseSync {
  const db = seed();
  const others = (
    db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
      )
      .all() as { name: string }[]
  ).filter(({ name }) => !FACT_TABLES.has(name));
  for (const { name } of others) db.exec(`DROP TABLE "${name}"`);
  return db;
}

const databases: DatabaseSync[] = [];
const track = (db: DatabaseSync) => {
  databases.push(db);
  return db;
};
beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  for (const level of ["log", "warn", "error"] as const)
    vi.spyOn(console, level).mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const db of databases.splice(0)) db.close();
});

async function client(DB: D1Database) {
  const points: InvocationMetricsPoint[] = [];
  const env = {
    DB,
    MAIN_SECRET: "test-secret-with-enough-entropy",
    SITE_SETTINGS_KV: { get: async () => null, put: async () => {} },
    INVOCATION_METRICS: {
      writeDataPoint: (point: InvocationMetricsPoint) => points.push(point),
    },
  } as unknown as Env;
  const cookie = `if_session=${await createSessionToken(env, {
    id: "u",
    username: "test",
    name: null,
    systemRole: "user",
    passwordHash: null,
  })}`;
  const send = async (path: string, init?: RequestInit) => {
    const work: Promise<unknown>[] = [];
    const response = await apiApp.fetch(
      new Request(`${ORIGIN}/api/private/${path}`, {
        ...init,
        headers: {
          cookie,
          origin: ORIGIN,
          "content-type": "application/json",
          "user-agent": "Mozilla/5.0",
        },
      }),
      env,
      {
        waitUntil: (task: Promise<unknown>) => void work.push(task),
        passThroughOnException: () => {},
      } as unknown as ExecutionContext,
    );
    const body = (await response.json()) as Record<string, unknown>;
    while (work.length) await Promise.all(work.splice(0));
    return { status: response.status, body };
  };
  return { send, points };
}

const PERIOD = `siteId=s&from=${FROM}&to=${NOW}&interval=day&timeZone=UTC&limit=20`;
/** What a report needs besides its site and period. */
const EXTRA: Partial<Record<(typeof DASHBOARD_QUERY_PATHS)[number], string>> = {
  "filter-values": "filterKey=geo.country",
  "browser-cross-breakdown":
    "primaryDimension=browser&secondaryDimension=operatingSystem",
  "client-cross-breakdown":
    "primaryDimension=browser&secondaryDimension=operatingSystem",
  "client-dimension-trend": "dimension=browser",
  "utm-dimension-trend": "dimension=source",
  "revenue-breakdown": "currency=USD&dimension=country",
  "revenue-distribution": "currency=USD",
  "revenue-orders": "currency=USD",
  "event-type-fields": "eventName=signup",
  "event-type-field-values":
    "eventName=signup&fieldPath=%2Fplan&fieldValueType=string",
  "event-type-context": "eventName=signup&cards=path",
  "event-type-detail": "eventName=signup",
  "event-record-detail": "eventId=e1",
  "journey-event-detail": "eventId=e1",
  "visitor-events": "visitorId=person1",
  "visitor-sessions": "visitorId=person1",
  "visitor-detail": "visitorId=person1",
  "session-events": "sessionId=session1",
  "session-detail": "sessionId=session1",
  "team-dashboard": "teamId=t",
};
const COMPARE_ONLY = "events-compare-";

/** Saves a goal and a funnel through the API and gives their ids. */
async function saveDefinitions(
  send: Awaited<ReturnType<typeof client>>["send"],
) {
  const post = (path: string, body: object) =>
    send(`${path}?siteId=s`, { method: "POST", body: JSON.stringify(body) });
  const goal = await post("goals", {
    name: "Goal",
    filterDslVersion: 1,
    filterDsl: 'page.path eq "/page-1"',
  });
  const funnel = await post("funnels", {
    name: "Funnel",
    steps: [
      { id: "a", filterDsl: 'page.path eq "/page-0"' },
      { id: "b", filterDsl: 'page.path eq "/page-1"' },
    ],
  });
  expect([goal.status, funnel.status]).toEqual([201, 201]);
  return {
    goal: (goal.body.data as { goal: { id: string } }).goal.id,
    funnel: (funnel.body.data as { funnel: { id: string } }).funnel.id,
  };
}

describe("reports that a D1 replica answers", () => {
  it("are the ones the primary gives, and take only facts from the replica", async () => {
    const before = await client(createSqliteD1Database(track(seed())));
    const db = replicatedD1(track(seed()), track(factsOnly()));
    const after = await client(db.DB);
    const oldIds = await saveDefinitions(before.send);
    const newIds = await saveDefinitions(after.send);
    // The definitions are not in the replica, and still found at once.
    expect(db.replicaSql).toEqual([]);

    const answered: string[] = [];
    for (const path of DASHBOARD_QUERY_PATHS) {
      const kind = path.startsWith("goal")
        ? "goal"
        : path === "funnels"
          ? "funnel"
          : undefined;
      const url = `${path}?${PERIOD}&${EXTRA[path] ?? ""}${
        path.startsWith(COMPARE_ONLY) ? "&compare=previous" : ""
      }`;
      const read = async (
        { send }: Pick<typeof after, "send">,
        ids: typeof newIds,
      ) => {
        const { status, body } = await send(
          kind ? `${url}&id=${ids[kind]}` : url,
        );
        const text = JSON.stringify({ ...body, requestId: "" });
        return { status, text: kind ? text.replaceAll(ids[kind], "id") : text };
      };
      const expected = await read(before, oldIds);
      db.replicaSql.length = 0;
      expect(await read(after, newIds), path).toEqual(expected);
      if (expected.status === 200 && db.replicaSql.length) answered.push(path);
    }
    expect(DASHBOARD_QUERY_PATHS.filter((p) => !answered.includes(p))).toEqual(
      [],
    );
  });

  it("come from one session of the request, batched reads included", async () => {
    const db = replicatedD1(track(seed()), track(factsOnly()));
    const { send, points } = await client(db.DB);
    const { goal, funnel } = await saveDefinitions(send);
    points.length = 0;
    for (const items of [
      [goal, goal].map((id) => ({
        path: "goal-summary",
        query: `${PERIOD}&id=${id}`,
      })),
      [funnel, funnel].map((id) => ({
        path: "funnels",
        query: `${PERIOD}&id=${id}`,
      })),
      ["overview-page-path", "overview-geo-country"].map((path) => ({
        path,
        query: PERIOD,
      })),
    ]) {
      db.sessions.length = 0;
      db.replicaSql.length = 0;
      const { status, body } = await send("query-batch?siteId=s", {
        method: "POST",
        body: JSON.stringify({ items }),
      });
      expect(status, JSON.stringify(body)).toBe(200);
      // A read that fails has its status here and not on the response.
      expect(
        (body.items as { status: number }[]).map((item) => item.status),
        JSON.stringify(body),
      ).toEqual(items.map(() => 200));
      expect(db.sessions).toEqual(["first-unconstrained"]);
      expect(db.replicaSql.length).toBeGreaterThan(0);
    }
    // The metrics tell the replica from the primary, which found the goal.
    const { d1Served } = JSON.parse(points[0]!.blobs[18]!) as {
      d1Served: { region: string; replica: boolean; statements: number }[];
    };
    expect(d1Served).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ region: "APAC", replica: true }),
        expect.objectContaining({ region: "WNAM", replica: false }),
      ]),
    );
  });

  it("start at the primary when the browser continues them live", async () => {
    const db = replicatedD1(track(seed()), track(factsOnly()));
    const { send } = await client(db.DB);
    db.primarySql.length = 0;
    const { status, body } = await send(
      `overview?${PERIOD}&includeViewsBaseline=1&viewsBaselineTailFromMs=${NOW - HOUR / 4}`,
    );
    expect(status).toBe(200);
    expect(db.sessions).toEqual(["first-primary"]);
    expect(
      db.primarySql.filter((sql) => sql.includes("aggregation_state")),
    ).toHaveLength(1);
    expect(db.replicaSql.length).toBeGreaterThan(0);
    expect(JSON.stringify(body)).toContain("viewsBaseline");
  });

  it("leave out a site that the team has just lost", async () => {
    const primary = track(seed());
    const db = replicatedD1(primary, track(factsOnly()));
    const { send } = await client(db.DB);
    const sites = async () => {
      const { body } = await send(`team-dashboard?${PERIOD}&teamId=t`);
      return (body.data as { sites: { id: string }[] }).sites.map((s) => s.id);
    };
    expect(await sites()).toEqual(["s"]);
    primary.exec("UPDATE sites SET team_id='other'");
    expect(await sites()).toEqual([]);
  });

  it("are not what a notification rule that is run by hand counts", async () => {
    const primary = track(seed());
    const db = replicatedD1(primary, track(factsOnly()));
    const { send } = await client(db.DB);
    const condition = {
      version: 2,
      timezone: "UTC",
      combinator: "all",
      conditions: ["events", "views"].map((metric) => ({
        metric,
        window: { kind: "rolling", hours: 72 },
        compare: "value",
        operator: ">=",
        value: 1,
      })),
    };
    primary
      .prepare(
        `INSERT INTO notification_rules(id,team_id,site_id,name,type,condition_json,recipient_json,created_by_user_id)
         VALUES('r','t','s','Rule','threshold',?,'{"mode":"creator"}','u')`,
      )
      .run(JSON.stringify(condition));
    for (const action of ["preview", "run"]) {
      const { status, body } = await send(
        `admin/notification-rules/${action}`,
        {
          method: "POST",
          body: JSON.stringify({ ruleId: "r" }),
        },
      );
      expect(status, JSON.stringify(body)).toBe(200);
      expect(JSON.stringify(body)).toContain('"status":"triggered"');
    }
    expect(db.sessions).toEqual([]);
  });

  it("never decide which sites a team owns", async () => {
    const primary = track(seed());
    const db = replicatedD1(primary, track(seed()));
    const logger = createInvocationLogger({
      source: "worker",
      trigger: "request",
    });
    allowReplicaReads(logger);
    const env = instrumentEnv({ DB: db.DB } as unknown as Env, logger);
    const siteIds = ["s" as SiteId];
    const subject = createSemanticSubjectDomain({
      origin: "team",
      teamId: "t" as TeamId,
      siteIds,
    });
    const context = teamQueryContext("t", "private-dashboard", siteIds);
    // Page facts are only for callers that may do nothing else.
    const exploreOnly = {
      ...context,
      policy: {
        ...context.policy,
        allowedOperations: new Set(["explore"] as const),
        allowedDimensions: new Set<never>(),
        allowedFilters: new Set<never>(),
        allowedDetails: new Set<never>(),
        cursorPagination: false,
      },
    };
    const end = Math.floor(NOW / HOUR) * HOUR;
    const queryTime = createQueryTime(end - 48 * HOUR, end, "UTC", end);
    const time = createSemanticTemporalDomains({
      candidate: queryTime.range,
      read: { kind: "bounded", range: queryTime.range },
      capturedAtMs: queryTime.capturedAtMs,
      reportingTimeZone: queryTime.reportingTimeZone,
    });
    const facts = requireObservedFactReadScope(
      "private-facts",
      context,
      subject,
    );
    const request = {
      context,
      time: queryTime,
      authorizationFingerprint: "test",
    };
    const convert = () =>
      prepareScopedApiPageEventConversion(
        env,
        subject,
        {
          ...exploreOnly,
          policy: {
            ...exploreOnly.policy,
            audience: "api-v1",
            cursorPagination: true,
          },
        },
        time,
        {},
        { system: true, name: "@purchase" },
      ).execute();
    const reads = [
      () => readObservedSessionFacts(env, facts, time),
      () =>
        readObservedSessionEvidenceFacts(env, facts, {
          ...time,
          read: {
            kind: "bounded",
            range: createQueryTime(end - 49 * HOUR, end, "UTC", end).range,
          },
        }),
      () =>
        readScopedObservedHistogramPartitionsFromD1(
          "session",
          env,
          requireObservedFactReadScope(
            "private-histogram",
            exploreOnly,
            subject,
          ),
          time,
          "histogram",
        ),
      () => readRawObservedVisitHoursFromD1(env, subject, request, "hours"),
      () =>
        readRawVisitSiteMetricPartitionsFromD1(
          env,
          subject,
          request,
          "partitions",
          "views",
        ),
      convert,
    ];
    for (const read of reads) await read();
    // A replica that is behind still has the site where it was.
    expect(db.sessions).toEqual([]);
    primary.exec("UPDATE sites SET team_id='other'");
    for (const read of reads)
      await expect(read()).rejects.toMatchObject({
        domainError: { kind: "not-found" },
      });
    expect(db.sessions).toEqual([]);
  });
});
