// @vitest-environment node
import type { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createMigratedDatabase } from "@/../scripts/schema/database";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import { EMPTY_FILTER_DOCUMENT } from "@/lib/edge/analytics/contract";
import { queryEventFieldsFromD1 } from "@/lib/edge/analytics/providers/d1/internal/events-fields";
import {
  queryEventRecordDetailFromD1,
  queryEventRecordPageFromD1,
} from "@/lib/edge/analytics/providers/d1/internal/events-records";
import { queryEventSummaryMetricsFromD1 } from "@/lib/edge/analytics/providers/d1/internal/events-summary";
import {
  queryJourneyEventsPageFromD1,
  queryJourneyTargetExistsFromD1,
} from "@/lib/edge/analytics/providers/d1/internal/journey-list-queries";
import type { Env } from "@/lib/edge/types";
import { analyticsFilterRegistry, parseFilterDsl } from "@/lib/filter-contract";

import { insertFixtureEvent } from "./m3-event-fixture";

const SITE = "m3-site";
const WINDOW = {
  startMs: 1_000,
  endExclusiveMs: 10_000,
  nowMs: 10_000,
  timeZone: "UTC",
};

let db: DatabaseSync;
let env: Env;
let legacyAtPurchase: number;
let click: number;

beforeEach(() => {
  db = createMigratedDatabase();
  db.exec(`
    INSERT INTO site_identities(site_pk, site_id) VALUES (7, '${SITE}'), (8, 'other-site');
    INSERT INTO visits(visit_id, site_id, site_pk, visitor_id, session_id, status,
      started_at, last_activity_at, pathname, hostname, country, user_id)
    VALUES ('v1', '${SITE}', 7, 'visitor-1', 'session-1', 'closed', 1500, 1500,
      '/checkout', 'shop.test', 'DE', 'user-from-visit');
  `);
  const name = db.prepare(
    "INSERT INTO event_names(site_pk, name) VALUES (?, ?) RETURNING id",
  );
  click = Number((name.get(7, "click") as { id: number }).id);
  // A historical ordinary event that happens to be called "@purchase".
  legacyAtPurchase = Number((name.get(7, "@purchase") as { id: number }).id);
  insertFixtureEvent(db, {
    sitePk: 7,
    eventId: "linked-click",
    eventNameId: click,
    occurredAt: 2_000,
    sequence: 3,
    visitId: "v1",
    properties: { items: [{ sku: "A" }, { sku: "B" }], "a/b": true },
  });
  insertFixtureEvent(db, {
    sitePk: 7,
    eventId: "legacy-at-purchase",
    eventNameId: legacyAtPurchase,
    occurredAt: 3_000,
    visitId: "v1",
    properties: { note: "not revenue" },
  });
  insertFixtureEvent(db, {
    sitePk: 7,
    eventId: "server-purchase",
    eventNameId: -1,
    occurredAt: 4_000,
    source: "server",
    visitorId: "visitor-1",
    userId: "user-direct",
    properties: { orderId: "o-1", amountMinor: 1999, currency: "EUR" },
  });
  insertFixtureEvent(db, {
    sitePk: 7,
    eventId: "standalone-click",
    eventNameId: click,
    occurredAt: 5_000,
    source: "server",
    sessionId: "server-session",
    properties: {},
  });
  env = { DB: createSqliteD1Database(db) } as unknown as Env;
});

afterEach(() => db.close());

const recordPage = (filters = EMPTY_FILTER_DOCUMENT) =>
  queryEventRecordPageFromD1(env, SITE, WINDOW, filters, {
    limit: 20,
    sort: { key: "occurredAt", direction: "asc" },
  });

describe("M3 event readers", () => {
  it("lists linked, standalone and system events with Visit-derived identity", async () => {
    const page = await recordPage();
    expect(
      page.rows.map((row) => [
        row.eventId,
        row.eventName,
        Boolean(row.system),
        row.visitId,
        row.sessionId,
        row.visitorId,
        row.userId,
        row.sequence,
        row.valueCount,
      ]),
    ).toEqual([
      [
        "linked-click",
        "click",
        false,
        "v1",
        "session-1",
        "visitor-1",
        "user-from-visit",
        3,
        3,
      ],
      [
        "legacy-at-purchase",
        "@purchase",
        false,
        "v1",
        "session-1",
        "visitor-1",
        "user-from-visit",
        null,
        1,
      ],
      [
        "server-purchase",
        "@purchase",
        true,
        null,
        null,
        "visitor-1",
        "user-direct",
        null,
        3,
      ],
      [
        "standalone-click",
        "click",
        false,
        null,
        "server-session",
        null,
        null,
        null,
        0,
      ],
    ]);
    expect(page.rows[0]).toMatchObject({
      pathname: "/checkout",
      country: "DE",
    });
    expect(page.rows[3]).toMatchObject({ pathname: null, country: null });
  });

  it("never lets an event name string match a system event", async () => {
    const byName = await recordPage(
      parseFilterDsl('event.name eq "@purchase"', analyticsFilterRegistry),
    );
    expect(byName.rows.map((row) => row.eventId)).toEqual([
      "legacy-at-purchase",
    ]);
    const byPayload = await recordPage(
      parseFilterDsl(
        'event.payload("/currency") eq "EUR"',
        analyticsFilterRegistry,
      ),
    );
    expect(byPayload.rows.map((row) => row.eventId)).toEqual([
      "server-purchase",
    ]);
    const escaped = await recordPage(
      parseFilterDsl('event.payload("/a~1b") eq true', analyticsFilterRegistry),
    );
    expect(escaped.rows.map((row) => row.eventId)).toEqual(["linked-click"]);
  });

  it("keeps name-keyed aggregates on ordinary events only", async () => {
    const summary = await queryEventSummaryMetricsFromD1(
      env,
      SITE,
      WINDOW,
      EMPTY_FILTER_DOCUMENT,
    );
    expect(summary).toMatchObject({ events: 3, eventTypes: 2 });
  });

  it("reads standalone and system event detail without a Visit", async () => {
    const detail = await queryEventRecordDetailFromD1(
      env,
      SITE,
      "server-purchase",
    );
    expect(detail?.event).toMatchObject({
      eventId: "server-purchase",
      system: true,
      visitId: null,
      visitorId: "visitor-1",
      userId: "user-direct",
      valueCount: 3,
    });
    expect(detail?.context.visitId).toBeNull();
    expect(detail?.eventData).toEqual({
      orderId: "o-1",
      amountMinor: 1999,
      currency: "EUR",
    });
    await expect(
      queryEventRecordDetailFromD1(env, "other-site", "server-purchase"),
    ).resolves.toBeNull();
  });

  it("includes standalone events in identity journeys only without Visit filters", async () => {
    const target = { type: "session" as const, value: "server-session" };
    await expect(
      queryJourneyTargetExistsFromD1(env, SITE, target, WINDOW),
    ).resolves.toBe(true);
    const page = await queryJourneyEventsPageFromD1(
      env,
      SITE,
      WINDOW,
      EMPTY_FILTER_DOCUMENT,
      target,
      10,
    );
    expect(page.items.map((item) => [item.id, item.sessionId])).toEqual([
      ["standalone-click", "server-session"],
    ]);
    const filtered = await queryJourneyEventsPageFromD1(
      env,
      SITE,
      WINDOW,
      parseFilterDsl('page.path eq "/checkout"', analyticsFilterRegistry),
      target,
      10,
    );
    expect(filtered.items).toEqual([]);
  });

  it("discovers fields from properties_json with legacy wildcard paths", async () => {
    const fields = await queryEventFieldsFromD1(
      env,
      SITE,
      WINDOW,
      EMPTY_FILTER_DOCUMENT,
      "click",
      20,
    );
    expect(
      fields.map((row) => [
        row.path,
        row.valueType,
        row.events,
        row.occurrences,
      ]),
    ).toEqual([
      ["/items/*/sku", 1, 1, 2],
      ["/a~1b", 3, 1, 1],
    ]);
  });
});
