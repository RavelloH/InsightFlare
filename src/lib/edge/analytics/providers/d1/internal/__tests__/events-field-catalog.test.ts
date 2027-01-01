// @vitest-environment node
import type { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createMigratedDatabase } from "@/../scripts/schema/database";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import { EMPTY_FILTER_DOCUMENT } from "@/lib/edge/analytics/contract";
import {
  queryEventFieldsFromD1,
  queryEventFieldsPageFromD1,
} from "@/lib/edge/analytics/providers/d1/internal/events-fields";
import {
  addEvent,
  emptyCheckpoint,
} from "@/lib/edge/events/aggregation/accumulator";
import type { Env } from "@/lib/edge/types";
import { analyticsFilterRegistry, parseFilterDsl } from "@/lib/filter-contract";

import { insertFixtureEvent } from "./m3-event-fixture";

const SITE = "catalog-site";
const H = 3_600_000;
const WINDOW = {
  startMs: 10 * H + 30 * 60_000,
  endExclusiveMs: 19 * H + 15 * 60_000,
  nowMs: 20 * H,
  timeZone: "UTC",
};

let db: DatabaseSync;
let env: Env;
let click: number;
let legacyAt: number;
let seq = 0;

function add(name: number, at: number, properties: object) {
  seq += 1;
  insertFixtureEvent(db, {
    sitePk: 7,
    eventId: `e${seq}`,
    eventNameId: name,
    occurredAt: at,
    visitorId: "v",
    properties,
  });
}

function rollup(hour: number, name: number, complete = true) {
  const checkpoint = emptyCheckpoint();
  const rows = db
    .prepare(
      "SELECT properties_json AS p FROM events WHERE site_pk = 7 AND event_name_id = ? AND occurred_at >= ? AND occurred_at < ?",
    )
    .all(name, hour * H, (hour + 1) * H) as Array<{ p: string }>;
  if (rows.length === 0) return;
  for (const row of rows) addEvent(checkpoint, name, JSON.parse(row.p));
  const entry = checkpoint.names[String(name)]!;
  db.prepare(
    `INSERT INTO event_hourly_rollups(site_pk, event_name_id, hour_bucket, event_count,
      count_complete, field_stats_json, field_stats_complete, numeric_stats_json,
      coverage_json, input_cutoff_ms) VALUES (7, ?, ?, ?, 1, ?, ?, ?, ?, 0)`,
  ).run(
    name,
    hour,
    entry.count,
    complete ? JSON.stringify(entry.fields) : "{}",
    complete ? 1 : 0,
    complete ? JSON.stringify(entry.numeric) : "{}",
    JSON.stringify({ fields: complete, numeric: complete }),
  );
}

beforeEach(() => {
  seq = 0;
  db = createMigratedDatabase();
  db.exec(
    `INSERT INTO site_identities(site_pk, site_id) VALUES (7, '${SITE}');`,
  );
  const name = db.prepare(
    "INSERT INTO event_names(site_pk, name) VALUES (?, ?) RETURNING id",
  );
  click = Number((name.get(7, "click") as { id: number }).id);
  legacyAt = Number((name.get(7, "@purchase") as { id: number }).id);
  for (let hour = 10; hour <= 18; hour += 1) {
    add(click, hour * H + 10 * 60_000, {
      plan: "pro",
      items: [{ sku: "A", qty: hour }, { sku: "B" }],
      "a/b": true,
    });
    add(click, hour * H + 40 * 60_000, {
      plan: "free",
      n: hour,
      nested: { k: null },
    });
    add(legacyAt, hour * H + 20 * 60_000, { note: "legacy" });
    add(-1, hour * H + 50 * 60_000, {
      orderId: `o${hour}`,
      amountMinor: 100 + hour,
      currency: "EUR",
    });
  }
  add(click, 12 * H + 45 * 60_000, { legacy: "only-early" });
  for (const hour of [10, 11, 12, 13, 14, 15, 16]) {
    for (const nameId of [click, legacyAt, -1])
      rollup(hour, nameId, !(hour === 14 && nameId === click));
  }
  db.prepare(
    "INSERT INTO event_hourly_aggregation_state(site_pk, aggregated_until_hour) VALUES (7, 16)",
  ).run();
  // Late event behind the watermark: hour 11 gains a field after its rollup
  // was published and is dirty. Hour 13 is dirty without change.
  add(click, 11 * H + 55 * 60_000, { late: { deep: "x" }, plan: "pro" });
  db.prepare(
    "INSERT INTO event_dirty_hours(site_pk, hour_bucket) VALUES (7, 11), (7, 13)",
  ).run();
  env = {
    DB: createSqliteD1Database(db),
    MAIN_SECRET: "test-secret-test-secret-test-secret",
  } as unknown as Env;
});

afterEach(() => db.close());

type Rows = Awaited<ReturnType<typeof queryEventFieldsFromD1>>;
const key = (rows: Rows | readonly Rows[number][]) =>
  rows.map((row) => [row.path, row.valueType, row.events, row.occurrences]);

async function both(target: Parameters<typeof queryEventFieldsFromD1>[4]) {
  const hybrid = await queryEventFieldsFromD1(
    env,
    SITE,
    WINDOW,
    EMPTY_FILTER_DOCUMENT,
    target,
    500,
  );
  const raw = await queryEventFieldsFromD1(
    env,
    SITE,
    WINDOW,
    EMPTY_FILTER_DOCUMENT,
    target,
    500,
    { forceRaw: true },
  );
  return { hybrid, raw };
}

describe("event field catalog reader", () => {
  it("equals the raw scan on mixed data (dirty, incomplete, late, tail, edges)", async () => {
    for (const target of [
      undefined,
      "click",
      "@purchase",
      { system: true as const, name: "@purchase" },
    ]) {
      const { hybrid, raw } = await both(target);
      expect(raw.length).toBeGreaterThan(0);
      expect(key(hybrid)).toEqual(key(raw));
    }
    const { hybrid } = await both("click");
    expect(hybrid.some((row) => row.path === "/late/deep")).toBe(true);
    expect(hybrid.some((row) => row.path === "/items/*/sku")).toBe(true);
  });

  it("includes late facts when a clean hour becomes dirty during the read", async () => {
    const d1 = createSqliteD1Database(db);
    let injected = false;
    const coverageReads: string[] = [];
    const prepare = d1.prepare.bind(d1);
    d1.prepare = (sql: string) => {
      if (
        /event_hourly_aggregation_state|event_dirty_hours|event_hourly_rollups/.test(
          sql,
        )
      )
        coverageReads.push(sql);
      // At the boundary where the old implementation had already read
      // the dirty set, but not yet fetched rollups, commit a late fact.
      if (!injected && sql.includes("event_hourly_rollups")) {
        injected = true;
        add(click, 12 * H + 50 * 60_000, { concurrent: "late" });
        db.prepare(
          "INSERT INTO event_dirty_hours(site_pk, hour_bucket) VALUES (7, 12)",
        ).run();
      }
      return prepare(sql);
    };
    env.DB = d1;
    const { hybrid, raw } = await both("click");
    expect(injected).toBe(true);
    expect(coverageReads).toHaveLength(1);
    expect(key(hybrid)).toEqual(key(raw));
    expect(hybrid.find((row) => row.path === "/concurrent")?.events).toBe(1);
  });

  it("keeps ordinary and system @purchase distinct", async () => {
    const ordinary = await both("@purchase");
    const system = await both({ system: true, name: "@purchase" });
    expect(ordinary.hybrid.map((row) => row.path)).toEqual(["/note"]);
    expect(system.hybrid.map((row) => row.path).sort()).toEqual([
      "/amountMinor",
      "/currency",
      "/orderId",
    ]);
  });

  it("pages like the raw scan and still answers filtered queries", async () => {
    const first = await queryEventFieldsPageFromD1(
      env,
      SITE,
      WINDOW,
      EMPTY_FILTER_DOCUMENT,
      "click",
      3,
    );
    const rawFirst = await queryEventFieldsPageFromD1(
      env,
      SITE,
      WINDOW,
      EMPTY_FILTER_DOCUMENT,
      "click",
      3,
      null,
      "private-dashboard",
      { forceRaw: true },
    );
    expect(key(first.items)).toEqual(key(rawFirst.items));
    expect(first.pagination.hasMore).toBe(true);
    expect(first.pagination.nextCursor).toBeTruthy();
    const filters = parseFilterDsl(
      'event.name eq "click"',
      analyticsFilterRegistry,
    );
    {
      const filtered = await queryEventFieldsFromD1(
        env,
        SITE,
        WINDOW,
        filters,
        "click",
        50,
      );
      expect(filtered.length).toBeGreaterThan(0);
    }
  });

  it("uses the capped catalog only for examples, never to hide a field", async () => {
    // Overflowed definition without any catalog values: fields still appear.
    db.exec(`
      INSERT INTO event_property_paths(site_pk, path) VALUES (7, '/legacy');
      INSERT INTO event_property_definitions(site_pk, event_name_id, path_id, value_type, enum_state)
        SELECT 7, ${click}, id, 1, 2 FROM event_property_paths WHERE path = '/legacy';
    `);
    const { hybrid, raw } = await both("click");
    expect(key(hybrid)).toEqual(key(raw));
    expect(hybrid.some((row) => row.path === "/legacy")).toBe(true);
    // Rollup-only example comes from the catalog when raw has none.
    db.exec(`
      INSERT INTO event_property_value_catalog(site_pk, event_name_id, path_id, value_type, value_json)
        SELECT 7, ${click}, id, 1, '"cataloged"' FROM event_property_paths WHERE path = '/legacy';
      DELETE FROM events WHERE properties_json LIKE '%only-early%';
    `);
    const after = await queryEventFieldsFromD1(
      env,
      SITE,
      WINDOW,
      EMPTY_FILTER_DOCUMENT,
      "click",
      500,
    );
    expect(after.find((row) => row.path === "/legacy")?.stringValue).toBe(
      "cataloged",
    );
  });

  it("reads the fields of a busy event without a sample ceiling", async () => {
    db.exec("BEGIN");
    for (let index = 0; index < 1_500; index += 1)
      add(click, 17 * H + index, { busy: true });
    db.exec("COMMIT");
    const page = await queryEventFieldsPageFromD1(
      env,
      SITE,
      WINDOW,
      EMPTY_FILTER_DOCUMENT,
      "click",
      50,
    );
    expect(page.items.find((row) => row.path === "/busy")?.events).toBe(1_500);
  });
});
