// @vitest-environment node
import type { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createMigratedDatabase } from "@/../scripts/schema/database";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import { EMPTY_FILTER_DOCUMENT } from "@/lib/edge/analytics/contract";
import { queryEventTypeOverviewFromD1 } from "@/lib/edge/analytics/providers/d1/internal/events-overview";
import { queryEventTotalFromD1 } from "@/lib/edge/analytics/providers/d1/internal/events-summary";
import type { Env } from "@/lib/edge/types";
import { analyticsFilterRegistry, parseFilterDsl } from "@/lib/filter-contract";

import { insertFixtureEvent } from "./m3-event-fixture";

const SITE = "hybrid-site";
const H = 3_600_000;
const BASE = 1_000; // first hour bucket of the fixture

let db: DatabaseSync;
let env: Env;
let click: number;
let legacyAtPurchase: number;
let seq = 0;

function add(name: number, at: number) {
  seq += 1;
  insertFixtureEvent(db, {
    sitePk: 7,
    eventId: `e${seq}`,
    eventNameId: name,
    occurredAt: at,
    ...(name === -1
      ? { source: "server", visitorId: "v" }
      : { visitorId: "v" }),
    properties:
      name === -1
        ? { orderId: `o${seq}`, amountMinor: 1, currency: "EUR" }
        : {},
  });
}

/** Publish one hour from the raw facts, like the aggregation pipeline does. */
function publish(hour: number) {
  db.prepare("DELETE FROM event_hourly_rollups WHERE hour_bucket = ?").run(
    hour,
  );
  db.prepare(
    `INSERT INTO event_hourly_rollups(site_pk, event_name_id, hour_bucket, event_count,
       count_complete, input_cutoff_ms)
     SELECT site_pk, event_name_id, ?, count(*), 1, 0 FROM events
     WHERE site_pk = 7 AND occurred_at >= ? AND occurred_at < ?
     GROUP BY event_name_id`,
  ).run(hour, hour * H, (hour + 1) * H);
}

function setWatermark(hour: number) {
  db.prepare(
    `INSERT INTO event_hourly_aggregation_state(site_pk, aggregated_until_hour)
     VALUES (7, ?) ON CONFLICT(site_pk) DO UPDATE SET aggregated_until_hour = excluded.aggregated_until_hour`,
  ).run(hour);
}

const window = (startMs: number, endExclusiveMs: number) => ({
  startMs,
  endExclusiveMs,
  nowMs: endExclusiveMs,
  timeZone: "UTC",
});

async function bothTotals(startMs: number, endExclusiveMs: number) {
  const w = window(startMs, endExclusiveMs);
  const hybrid = await queryEventTotalFromD1(
    env,
    SITE,
    w,
    EMPTY_FILTER_DOCUMENT,
  );
  const raw = await queryEventTotalFromD1(env, SITE, w, EMPTY_FILTER_DOCUMENT, {
    forceRaw: true,
  });
  return { hybrid, raw };
}

beforeEach(() => {
  db = createMigratedDatabase();
  db.exec(
    `INSERT INTO site_identities(site_pk, site_id) VALUES (7, '${SITE}')`,
  );
  const name = db.prepare(
    "INSERT INTO event_names(site_pk, name) VALUES (?, ?) RETURNING id",
  );
  click = Number((name.get(7, "click") as { id: number }).id);
  legacyAtPurchase = Number((name.get(7, "@purchase") as { id: number }).id);
  // Hours BASE..BASE+9; BASE+3 is empty. Mixed ordinary, legacy "@purchase"
  // and system "@purchase" facts, some at hour edges.
  for (let hour = BASE; hour < BASE + 10; hour++) {
    if (hour === BASE + 3) continue;
    add(click, hour * H + 5);
    add(click, hour * H + H - 1);
    if (hour % 2 === 0) add(legacyAtPurchase, hour * H + 1_000);
    if (hour % 3 === 0) add(-1, hour * H + 2_000);
  }
  env = { DB: createSqliteD1Database(db) } as unknown as Env;
});

afterEach(() => db.close());

describe("hybrid event totals", () => {
  it("equals the raw count with no aggregation state at all", async () => {
    const { hybrid, raw } = await bothTotals(BASE * H, (BASE + 10) * H);
    expect(hybrid).toBe(raw);
    expect(raw).toBeGreaterThan(0);
  });

  it("equals the raw count over aligned and unaligned windows with a published prefix", async () => {
    for (let hour = BASE; hour <= BASE + 6; hour++) publish(hour);
    setWatermark(BASE + 6);
    for (const [from, to] of [
      [BASE * H, (BASE + 10) * H],
      [BASE * H + 123_456, (BASE + 8) * H + 999],
      [(BASE + 2) * H, (BASE + 6) * H],
      [(BASE + 3) * H, (BASE + 4) * H], // the proven-empty hour
      [(BASE + 5) * H + 1, (BASE + 5) * H + 2], // inside one published hour
      [(BASE + 8) * H, (BASE + 10) * H], // entirely the unpublished tail
      [(BASE - 5) * H, (BASE + 20) * H], // beyond both ends
    ] as const) {
      const { hybrid, raw } = await bothTotals(from, to);
      expect({ from, to, hybrid }).toEqual({ from, to, hybrid: raw });
    }
  });

  it("serves proven hours from rollups, but never dirty ones", async () => {
    for (let hour = BASE; hour <= BASE + 6; hour++) publish(hour);
    setWatermark(BASE + 6);
    const from = BASE * H;
    const to = (BASE + 10) * H;
    const { raw } = await bothTotals(from, to);
    // Sentinel: corrupt one published, clean hour. Rollups are authoritative
    // for it, which proves the hybrid reader actually reads rollups.
    db.prepare(
      "UPDATE event_hourly_rollups SET event_count = event_count + 100 WHERE hour_bucket = ? AND event_name_id = ?",
    ).run(BASE + 1, click);
    expect((await bothTotals(from, to)).hybrid).toBe(raw + 100);
    // The same corruption in a dirty hour is repaired from raw facts.
    db.prepare(
      "INSERT INTO event_dirty_hours(site_pk, hour_bucket) VALUES (7, ?)",
    ).run(BASE + 1);
    expect((await bothTotals(from, to)).hybrid).toBe(raw);
  });

  it("reads incomplete count rows raw without double-counting dirty hours", async () => {
    for (let hour = BASE; hour <= BASE + 6; hour++) publish(hour);
    setWatermark(BASE + 6);
    db.prepare(
      "UPDATE event_hourly_rollups SET count_complete = 0, event_count = 999 WHERE hour_bucket = ? AND event_name_id = ?",
    ).run(BASE + 2, click);
    const from = BASE * H;
    const to = (BASE + 10) * H;
    let result = await bothTotals(from, to);
    expect(result.hybrid).toBe(result.raw);
    db.prepare(
      "INSERT INTO event_dirty_hours(site_pk, hour_bucket) VALUES (7, ?)",
    ).run(BASE + 2);
    add(click, (BASE + 2) * H + 3_000);
    result = await bothTotals(from, to);
    expect(result.hybrid).toBe(result.raw);
  });

  it("counts late events below the watermark through the dirty set", async () => {
    for (let hour = BASE; hour <= BASE + 6; hour++) publish(hour);
    setWatermark(BASE + 6);
    // A late fact in a published hour and one in the empty hour: the writer
    // marks both hours dirty in the same transaction.
    add(click, (BASE + 2) * H + 3_000);
    add(-1, (BASE + 3) * H + 4_000);
    db.prepare(
      "INSERT INTO event_dirty_hours(site_pk, hour_bucket) VALUES (7, ?), (7, ?)",
    ).run(BASE + 2, BASE + 3);
    for (const [from, to] of [
      [BASE * H, (BASE + 10) * H],
      [(BASE + 2) * H + 2_000, (BASE + 3) * H + 5_000],
    ] as const) {
      const { hybrid, raw } = await bothTotals(from, to);
      expect(hybrid).toBe(raw);
    }
    // Repair publishes the hour again and clears the dirty marker.
    publish(BASE + 2);
    publish(BASE + 3);
    db.prepare("DELETE FROM event_dirty_hours").run();
    const { hybrid, raw } = await bothTotals(BASE * H, (BASE + 10) * H);
    expect(hybrid).toBe(raw);
  });

  it("falls back to the raw statement when a filter or scope applies", async () => {
    for (let hour = BASE; hour <= BASE + 6; hour++) publish(hour);
    setWatermark(BASE + 6);
    // Sentinel in a covered hour: an unfiltered read sees it, a filtered one
    // must not use rollups at all.
    db.prepare(
      "UPDATE event_hourly_rollups SET event_count = event_count + 100 WHERE hour_bucket = ? AND event_name_id = ?",
    ).run(BASE + 1, click);
    const w = window(BASE * H, (BASE + 10) * H);
    const unfiltered = await queryEventTotalFromD1(
      env,
      SITE,
      w,
      EMPTY_FILTER_DOCUMENT,
    );
    const filter = parseFilterDsl(
      'event.name eq "click"',
      analyticsFilterRegistry,
    );
    const filtered = await queryEventTotalFromD1(env, SITE, w, filter);
    const filteredRaw = await queryEventTotalFromD1(env, SITE, w, filter, {
      forceRaw: true,
    });
    expect(filtered).toBe(filteredRaw);
    const { raw } = await bothTotals(BASE * H, (BASE + 10) * H);
    expect(unfiltered).toBe(raw + 100);
  });

  it("keeps the event type share denominator exact (hybrid equals raw)", async () => {
    for (let hour = BASE; hour <= BASE + 6; hour++) publish(hour);
    setWatermark(BASE + 6);
    add(click, (BASE + 4) * H + 7_000); // late
    db.prepare(
      "INSERT INTO event_dirty_hours(site_pk, hour_bucket) VALUES (7, ?)",
    ).run(BASE + 4);
    const w = window(BASE * H + 30_000, (BASE + 9) * H + 30_000);
    for (const target of [
      "click",
      { system: true as const, name: "@purchase" },
      "@purchase",
    ]) {
      const hybrid = await queryEventTypeOverviewFromD1(
        env,
        SITE,
        w,
        EMPTY_FILTER_DOCUMENT,
        target,
      );
      const raw = await queryEventTypeOverviewFromD1(
        env,
        SITE,
        w,
        EMPTY_FILTER_DOCUMENT,
        target,
        { forceRaw: true },
      );
      expect(hybrid.summary).toEqual(raw.summary);
    }
  });
});
