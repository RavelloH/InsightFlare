// @vitest-environment node
import type { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createMigratedDatabase } from "@/../scripts/schema/database";
import {
  createSqliteD1Database,
  type SqliteD1Trace,
} from "@/lib/db/__tests__/sqlite-d1";
import { insertFixtureEvent } from "@/lib/edge/analytics/providers/d1/internal/__tests__/m3-event-fixture";
import type { Env } from "@/lib/edge/types";
import {
  loadConditionMetric,
  metricWindowFor,
} from "@/lib/notifications/edge/metric-data";
import { notificationConditionError } from "@/lib/notifications/edge/metric-filter";
import { createNotificationInvocationCache } from "@/lib/notifications/edge/notification-cache";
import type {
  MetricCondition,
  MetricWindow,
} from "@/lib/notifications/metric-condition";

const iso = (window: { startMs: number; endExclusiveMs: number }) => [
  new Date(window.startMs).toISOString(),
  new Date(window.endExclusiveMs).toISOString(),
];
const at = (value: string) => Date.parse(value) / 1000;

describe("metric windows", () => {
  const read = (
    window: MetricWindow,
    now: string,
    timezone: string,
    compareTo?: "previous_period" | "same_period_last_week",
  ) => iso(metricWindowFor({ window, now: at(now), timezone, compareTo }));

  it("reads rolling windows and the period before them", () => {
    const window = { kind: "rolling", hours: 6 } as const;
    expect(read(window, "2026-06-10T12:00:30Z", "UTC")).toEqual([
      "2026-06-10T06:00:30.000Z",
      "2026-06-10T12:00:30.000Z",
    ]);
    expect(
      read(window, "2026-06-10T12:00:30Z", "UTC", "previous_period"),
    ).toEqual(["2026-06-10T00:00:30.000Z", "2026-06-10T06:00:30.000Z"]);
  });

  it("starts a day without a midnight at its first moment", () => {
    // Santiago skipped from 00:00 to 01:00 on 2026-09-06, Beirut on 2026-03-29.
    const day = { kind: "previous", unit: "day" } as const;
    expect(read(day, "2026-09-07T12:00:00Z", "America/Santiago")).toEqual([
      "2026-09-06T04:00:00.000Z",
      "2026-09-07T03:00:00.000Z",
    ]);
    expect(read(day, "2026-03-30T12:00:00Z", "Asia/Beirut")).toEqual([
      "2026-03-28T22:00:00.000Z",
      "2026-03-29T21:00:00.000Z",
    ]);
  });

  it("keeps calendar windows on local midnights when clocks change", () => {
    // Berlin moved to summer time on 2026-03-29, a day of 23 hours.
    const now = "2026-03-30T10:00:00Z";
    const day = { kind: "previous", unit: "day" } as const;
    expect(read(day, now, "Europe/Berlin")).toEqual([
      "2026-03-28T23:00:00.000Z",
      "2026-03-29T22:00:00.000Z",
    ]);
    expect(read(day, now, "Europe/Berlin", "previous_period")).toEqual([
      "2026-03-27T23:00:00.000Z",
      "2026-03-28T23:00:00.000Z",
    ]);
    expect(read(day, now, "Europe/Berlin", "same_period_last_week")).toEqual([
      "2026-03-21T23:00:00.000Z",
      "2026-03-22T23:00:00.000Z",
    ]);
    expect(
      read({ kind: "previous", unit: "week" }, now, "Europe/Berlin"),
    ).toEqual(["2026-03-22T23:00:00.000Z", "2026-03-29T22:00:00.000Z"]);
    expect(
      read(
        { kind: "previous", unit: "month" },
        "2026-01-15T00:00:00Z",
        "Asia/Shanghai",
        "previous_period",
      ),
    ).toEqual(["2025-10-31T16:00:00.000Z", "2025-11-30T16:00:00.000Z"]);
    // The same wall-clock hours, not exactly 168 hours earlier.
    expect(
      read(
        { kind: "rolling", hours: 1 },
        now,
        "Europe/Berlin",
        "same_period_last_week",
      ),
    ).toEqual(["2026-03-23T10:00:00.000Z", "2026-03-23T11:00:00.000Z"]);
  });
});

describe("condition metrics", () => {
  const HOUR = 3_600_000;
  const NOW = Date.parse("2026-06-10T12:00:00Z");
  let db: DatabaseSync;
  let env: Env;
  let trace: SqliteD1Trace;

  beforeEach(() => {
    db = createMigratedDatabase();
    db.exec("PRAGMA foreign_keys = OFF");
    db.exec(
      "INSERT INTO site_identities(site_pk, site_id) VALUES (7, 'site-7')",
    );
    const insertName = db.prepare(
      "INSERT INTO event_names(site_pk, name) VALUES (7, ?) RETURNING id",
    );
    const signup = Number((insertName.get("signup") as { id: number }).id);
    const purchase = Number((insertName.get("@purchase") as { id: number }).id);
    const visit = db.prepare(
      `INSERT INTO visits(site_pk, site_id, visit_id, session_id, visitor_id,
         status, started_at, last_activity_at, pathname, hostname, country, duration_ms)
       VALUES (7, 'site-7', ?, ?, ?, 'complete', ?, ?, ?, 'a.test', ?, ?)`,
    );
    // Two sessions: one page in Japan, two pages in France.
    const visits = [
      ["v1", "s1", "a", "/", "JP", 10_000],
      ["v2", "s2", "b", "/", "FR", 20_000],
      ["v3", "s2", "b", "/pricing", "FR", 60_000],
    ] as const;
    for (const [id, session, visitor, path, country, duration] of visits) {
      const time = NOW - HOUR;
      visit.run(id, session, visitor, time, time, path, country, duration);
    }
    const events = [
      [signup, "v1"],
      [signup, "v3"],
      [signup, "v3"],
      [purchase, "v3"],
      [-1, "v1"],
    ] as const;
    events.forEach(([eventNameId, visitId], index) =>
      insertFixtureEvent(db, {
        sitePk: 7,
        eventId: `e${index}`,
        eventNameId,
        occurredAt: NOW - HOUR + index,
        visitId,
        properties:
          eventNameId === -1
            ? { orderId: "o", amountMinor: 1, currency: "EUR" }
            : {},
        ...(eventNameId === -1 ? { source: "server" } : {}),
      }),
    );
    trace = { preparedSql: [], bindings: [] } as unknown as SqliteD1Trace;
    env = { DB: createSqliteD1Database(db, trace) } as unknown as Env;
  });
  afterEach(() => db.close());

  const condition = (patch: Partial<MetricCondition>): MetricCondition => ({
    metric: "views",
    window: { kind: "rolling", hours: 3 },
    compare: "value",
    operator: ">",
    value: 0,
    minSample: 0,
    ...patch,
  });
  const filter = (filterDsl: string) =>
    ({ filterDslVersion: 1, filterDsl }) as const;
  const load = async (
    patch: Partial<MetricCondition>,
    cache = createNotificationInvocationCache(),
  ) => {
    const { value, sample } = await loadConditionMetric(env, {
      siteId: "site-7",
      condition: condition(patch),
      window: metricWindowFor({
        window: { kind: "rolling", hours: 3 },
        now: NOW / 1000,
      }),
      cache,
    });
    return [value, sample];
  };

  it("reads traffic with and without a filter", async () => {
    expect(await load({})).toEqual([3, 3]);
    expect(await load({ metric: "bounceRate" })).toEqual([50, 2]);
    expect(await load({ metric: "avgDuration" })).toEqual([45, 2]);
    const japan = filter('geo.country eq "JP"');
    expect(await load({ metric: "visitors", filter: japan })).toEqual([1, 1]);
    expect(await load({ metric: "bounceRate", filter: japan })).toEqual([
      100, 1,
    ]);
    expect(
      await load({
        metric: "avgDuration",
        filter: filter('page.path eq "/missing"'),
      }),
    ).toEqual([0, 0]);
  });

  it("counts events by name, kind and filter", async () => {
    const events = (patch: Partial<MetricCondition>) =>
      load({ metric: "events", ...patch }).then(([value]) => value);
    expect(await events({})).toBe(5);
    expect(await events({ eventName: "signup" })).toBe(3);
    // An ordinary "@purchase" and the built-in one stay apart.
    expect(await events({ eventName: "@purchase" })).toBe(1);
    expect(await events({ eventName: "@purchase", eventSystem: true })).toBe(1);
    expect(await events({ eventName: "never" })).toBe(0);
    expect(await events({ eventName: "never", eventSystem: true })).toBe(0);
    const pricing = filter('page.path eq "/pricing"');
    expect(await events({ filter: pricing })).toBe(3);
    expect(await events({ filter: pricing, eventName: "signup" })).toBe(2);
    expect(
      await events({
        filter: pricing,
        eventName: "@purchase",
        eventSystem: true,
      }),
    ).toBe(0);
  });

  it("reads each window and filter once per run", async () => {
    const cache = createNotificationInvocationCache();
    const japan = filter('geo.country eq "JP"');
    await load({ filter: japan }, cache);
    const queries = trace.preparedSql.length;
    await load({ metric: "sessions", filter: japan }, cache);
    await load({ metric: "bounceRate", filter: japan }, cache);
    expect(trace.preparedSql).toHaveLength(queries);

    await load({ metric: "events" }, cache);
    const counted = trace.preparedSql.length;
    await load({ metric: "events" }, cache);
    expect(trace.preparedSql).toHaveLength(counted);
  });

  it("refuses filters that need everything a visitor ever did", () => {
    const error = (filterDsl: string) =>
      notificationConditionError(
        "threshold",
        {
          version: 2,
          timezone: "UTC",
          combinator: "all",
          conditions: [condition({ filter: filter(filterDsl) })],
        },
        { kind: "interval", everyMinutes: 60 },
      );
    expect(error('geo.country eq "JP"')).toBeNull();
    expect(error('session.entryPath eq "/"')).toBeNull();
    expect(error("count(EVENT) gte 3")).toBeNull();
    expect(error("time(first(PAGE)) lt @now-30d")).toBe("filter_full_history");
    expect(error("nothing eq")).toBe("invalid_filter");
    expect(
      notificationConditionError(
        "report",
        {},
        { kind: "interval", everyMinutes: 60 },
      ),
    ).toBeNull();
  });
});
