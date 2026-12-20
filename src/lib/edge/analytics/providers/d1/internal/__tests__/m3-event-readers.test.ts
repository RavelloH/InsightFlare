// @vitest-environment node
import type { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createMigratedDatabase } from "@/../scripts/schema/database";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import {
  attachScopedFilterMetadata,
  createQueryTime,
  createScopedFilterPlan,
  EMPTY_FILTER_DOCUMENT,
} from "@/lib/edge/analytics/contract";
import {
  mapEventFieldValue,
  mapEventRecord,
} from "@/lib/edge/analytics/providers/d1/internal/core-mappers";
import {
  queryEventFieldsFromD1,
  queryEventFieldValuesPageFromD1,
} from "@/lib/edge/analytics/providers/d1/internal/events-fields";
import { queryEventTypeOverviewFromD1 } from "@/lib/edge/analytics/providers/d1/internal/events-overview";
import {
  queryEventRecordDetailFromD1,
  queryEventRecordPageFromD1,
} from "@/lib/edge/analytics/providers/d1/internal/events-records";
import {
  decodeEventTypeCursor,
  queryEventsSummaryFromD1,
  queryEventSummaryMetricsFromD1,
  queryEventTotalFromD1,
  queryEventTypeAggregate,
  queryEventTypePageFromD1,
} from "@/lib/edge/analytics/providers/d1/internal/events-summary";
import {
  queryEventsTrendFromD1,
  queryEventTypeTrendFromD1,
} from "@/lib/edge/analytics/providers/d1/internal/events-trend";
import { queryFilterValuesPageFromD1 } from "@/lib/edge/analytics/providers/d1/internal/filter-values";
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
  env = {
    DB: createSqliteD1Database(db),
    DAILY_SALT_SECRET: "test-secret",
  } as unknown as Env;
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
    expect(page.rows[3]).toMatchObject({ pathname: "", country: null });
  });

  it("ranks element observations by exact system key, filtered range, and visitor coverage", async () => {
    expect(
      db
        .prepare(
          "SELECT id, site_pk, name FROM event_names WHERE id IN (-104, -105) ORDER BY id DESC",
        )
        .all(),
    ).toEqual([
      { id: -104, site_pk: null, name: "#element_click" },
      { id: -105, site_pk: null, name: "#element_impression" },
    ]);
    const historical = db
      .prepare(
        "INSERT INTO event_names(site_pk,name) VALUES (7,'#element_click') RETURNING id",
      )
      .get() as { id: number };
    const facts = [
      { eventId: "click-1", visitId: "v1" },
      { eventId: "click-2", visitId: "v1" },
      { eventId: "click-no-id" },
      {
        eventId: "click-second-key",
        visitId: "v1",
        properties: { elementKey: "secondary", group: "pricing" },
      },
      { eventId: "click-ungrouped", properties: { elementKey: "ungrouped" } },
      { eventId: "click-outside", occurredAt: WINDOW.endExclusiveMs },
      { eventId: "foreign", sitePk: 8 },
      { eventId: "ordinary", eventNameId: historical.id },
      { eventId: "impression", eventNameId: -105 },
    ];
    for (const f of facts)
      insertFixtureEvent(db, {
        sitePk: 7,
        eventNameId: -104,
        occurredAt: 6000,
        properties: { elementKey: "primary", group: "pricing" },
        ...f,
      });
    const get = (
      field: string,
      filter = "",
      target: Parameters<typeof queryEventFieldValuesPageFromD1>[4] = {
        system: true,
        name: "#element_click",
      },
      limit = 10,
      search?: string,
    ) =>
      queryEventFieldValuesPageFromD1(
        env,
        SITE,
        WINDOW,
        filter
          ? parseFilterDsl(filter, analyticsFilterRegistry)
          : EMPTY_FILTER_DOCUMENT,
        target,
        field,
        "string",
        limit,
        search,
      ).then((r) => ({ ...r, items: r.items.map(mapEventFieldValue) }));
    expect((await get("/elementKey")).items).toMatchObject([
      {
        value: "primary",
        events: 3,
        identifiableVisitors: 1,
        eventsWithoutVisitor: 1,
      },
      {
        value: "secondary",
        events: 1,
        identifiableVisitors: 1,
        eventsWithoutVisitor: 0,
      },
      {
        value: "ungrouped",
        events: 1,
        identifiableVisitors: 0,
        eventsWithoutVisitor: 1,
      },
    ]);
    expect((await get("/group")).items).toMatchObject([
      {
        value: "pricing",
        events: 4,
        identifiableVisitors: 1,
        eventsWithoutVisitor: 1,
      },
    ]);
    expect(
      (await get("/group", 'event.payload("/elementKey") eq "secondary"'))
        .items,
    ).toMatchObject([
      {
        value: "pricing",
        events: 1,
        identifiableVisitors: 1,
        eventsWithoutVisitor: 0,
      },
    ]);
    expect(
      (await get("/elementKey", 'event.key eq "system:#element_impression"'))
        .items,
    ).toEqual([]);
    expect(
      (
        await get("/elementKey", "", {
          system: true,
          name: "#element_impression",
        })
      ).items,
    ).toMatchObject([
      {
        value: "primary",
        events: 1,
        identifiableVisitors: 0,
        eventsWithoutVisitor: 1,
      },
    ]);
    const filter = parseFilterDsl(
      'event.payload("/elementKey") eq "secondary"',
      analyticsFilterRegistry,
    );
    const plan = createScopedFilterPlan("event-field-values", filter, "event");
    if (!plan) throw Error("Missing event scope plan");
    const scoped = attachScopedFilterMetadata(filter, {
      requestedScope: "event",
      resolvedScope: plan.scope,
      plan,
      siteIds: [SITE],
      time: createQueryTime(
        WINDOW.startMs,
        WINDOW.endExclusiveMs,
        "UTC",
        WINDOW.nowMs,
      ),
    });
    const result = await queryEventFieldValuesPageFromD1(
      env,
      SITE,
      WINDOW,
      scoped,
      { system: true, name: "#element_click" },
      "/group",
      "string",
      10,
    );
    expect(result.items).toMatchObject([
      {
        stringValue: "pricing",
        events: 1,
        identifiableVisitors: 1,
        eventsWithoutVisitor: 0,
      },
    ]);
    const raw = await get("/elementKey", "", "#element_click");
    expect(raw.items[0]).toMatchObject({ value: "primary", events: 1 });
    expect(raw.items[0]).not.toHaveProperty("identifiableVisitors");
    expect(
      (await get("/elementKey", "", undefined, 1)).pagination.hasMore,
    ).toBe(true);
    expect(
      (await get("/elementKey", "", undefined, 10, "second")).items,
    ).toMatchObject([{ value: "secondary", events: 1 }]);
  });

  it("keeps historical ordinary filters and destination data separate from the system event", async () => {
    const custom = db
      .prepare(
        "INSERT INTO event_names(site_pk, name) VALUES (7, '#outbound_click') RETURNING id",
      )
      .get() as { id: number };
    const old = db
      .prepare(
        "INSERT INTO event_names(site_pk, name) VALUES (7, 'outbound_click') RETURNING id",
      )
      .get() as { id: number };
    for (const [id, eventId] of [
      [old.id, "old-outbound"],
      [-100, "system-outbound"],
      [custom.id, "legacy-custom-hash-outbound"],
    ] as const) {
      insertFixtureEvent(db, {
        sitePk: 7,
        eventId,
        eventNameId: id,
        occurredAt: 6000,
        visitId: "v1",
        properties: {
          domain: `${eventId}.example`,
          url: `https://${eventId}.example/path`,
        },
      });
    }
    for (const source of [
      'event.name eq "outbound_click"',
      'event.key eq "custom:outbound_click"',
      'event.key in ["custom:outbound_click", "custom:nope"]',
      'event.key startsWith "custom:outbound_"',
      'event.key contains "custom:outbound"',
      'event.key endsWith "ustom:outbound_click"',
      'event.key startsWith "custom:outbound_" OR event.key startsWith "nope:"',
    ]) {
      const page = await recordPage(
        parseFilterDsl(source, analyticsFilterRegistry),
      );
      expect(
        page.rows.map(({ eventId }) => eventId),
        source,
      ).toEqual(["old-outbound"]);
    }
    for (const [field, expected] of [
      ["/domain", "system-outbound.example"],
      ["/url", "https://system-outbound.example/path"],
    ]) {
      for (const target of [
        "outbound_click",
        { system: true, name: "#outbound_click" },
      ] as const) {
        const destination = await queryEventFieldValuesPageFromD1(
          env,
          SITE,
          WINDOW,
          EMPTY_FILTER_DOCUMENT,
          target,
          field!,
          "string",
          10,
        );
        expect(
          destination.items.map(({ stringValue, events }) => [
            stringValue,
            events,
          ]),
        ).toEqual([
          [
            typeof target === "string"
              ? expected!.replace("system-outbound", "old-outbound")
              : expected,
            1,
          ],
        ]);
      }
    }
    const shareRows = await queryEventTypeAggregate(
      env,
      SITE,
      WINDOW,
      EMPTY_FILTER_DOCUMENT,
      20,
      undefined,
      { ordinaryOnly: true },
    );
    const targets = shareRows.map((row) => [row.value, row.system ?? 0]);
    expect(targets).not.toContainEqual(["#outbound_click", 1]);
    expect(targets).toContainEqual(["outbound_click", 0]);
    expect(targets).toContainEqual(["#outbound_click", 0]);
    expect(targets).not.toContainEqual(["@purchase", 1]);
    expect(targets).toContainEqual(["@purchase", 0]);
    const customPage = await recordPage(
      parseFilterDsl(
        'event.key eq "custom:#outbound_click"',
        analyticsFilterRegistry,
      ),
    );
    expect(customPage.rows.map(({ eventId }) => eventId)).toEqual([
      "legacy-custom-hash-outbound",
    ]);
  });

  it("qualifies tagged and stored-source events and returns scoped filter suggestions", async () => {
    const ids = async (source: string) =>
      (
        await recordPage(parseFilterDsl(source, analyticsFilterRegistry))
      ).rows.map(({ eventId }) => eventId);
    expect(
      await ids('event.key eq "system:@purchase" AND event.source eq "server"'),
    ).toEqual(["server-purchase"]);
    expect(
      await ids('event.key eq "custom:click" AND event.source eq "server"'),
    ).toEqual(["standalone-click"]);
    expect(await ids('event.key eq "custom:@purchase"')).toEqual([
      "legacy-at-purchase",
    ]);
    db.prepare(
      "UPDATE events SET source='unknown' WHERE site_pk=7 AND event_id=?",
    ).run("legacy-at-purchase");
    expect(
      await ids('NOT (event.source eq "server") AND event.source eq "unknown"'),
    ).toEqual(["legacy-at-purchase"]);
    const otherClick = db
      .prepare(
        "INSERT INTO event_names(site_pk, name) VALUES (8, 'click') RETURNING id",
      )
      .get() as { id: number };
    insertFixtureEvent(db, {
      sitePk: 8,
      eventId: "standalone-click",
      eventNameId: otherClick.id,
      occurredAt: 5500,
      source: "server",
    });
    expect(await ids('event.key eq "custom:click"')).toEqual([
      "linked-click",
      "standalone-click",
    ]);
    const values = (field: string, search?: string) =>
      queryFilterValuesPageFromD1(
        env,
        SITE,
        WINDOW,
        EMPTY_FILTER_DOCUMENT,
        field,
        20,
        null,
        search,
      );
    expect(
      (await values("event.key", "system:")).items.map(({ value }) => value),
    ).toEqual(["system:@purchase"]);
    expect(
      (await values("event.key", "@purchase")).items.map(({ value }) => value),
    ).toEqual(expect.arrayContaining(["custom:@purchase", "system:@purchase"]));
    expect(
      (await values("event.source")).items.map(({ value }) => value),
    ).toEqual(["browser", "server", "internal", "unknown"]);
    expect(
      (
        await queryFilterValuesPageFromD1(
          env,
          SITE,
          WINDOW,
          EMPTY_FILTER_DOCUMENT,
          "event.key",
          20,
          null,
          undefined,
          "public-share",
        )
      ).items,
    ).toEqual([]);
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

  it("counts system events as their own identities in generic aggregates", async () => {
    const summary = await queryEventSummaryMetricsFromD1(
      env,
      SITE,
      WINDOW,
      EMPTY_FILTER_DOCUMENT,
    );
    // click, ordinary "@purchase" and system "@purchase" are three identities.
    expect(summary).toMatchObject({ events: 4, eventTypes: 3 });
    const types = await queryEventTypeAggregate(
      env,
      SITE,
      WINDOW,
      EMPTY_FILTER_DOCUMENT,
      10,
    );
    expect(types.map((row) => [row.value, row.system ?? 0, row.views])).toEqual(
      [
        ["click", 0, 2],
        ["@purchase", 0, 1],
        ["@purchase", 1, 1],
      ],
    );
    // `event.name` suggestions address ordinary names only.
    const ordinary = await queryEventTypeAggregate(
      env,
      SITE,
      WINDOW,
      EMPTY_FILTER_DOCUMENT,
      10,
      undefined,
      { ordinaryOnly: true },
    );
    expect(ordinary.map((row) => [row.value, row.system ?? 0])).toEqual([
      ["click", 0],
      ["@purchase", 0],
    ]);
    const page = await queryEventTypePageFromD1(
      env,
      SITE,
      WINDOW,
      EMPTY_FILTER_DOCUMENT,
      2,
    );
    expect(page.pagination.hasMore).toBe(true);
    const cursor = await decodeEventTypeCursor(
      env,
      SITE,
      WINDOW,
      EMPTY_FILTER_DOCUMENT,
      undefined,
      page.pagination.nextCursor,
    );
    const rest = await queryEventTypePageFromD1(
      env,
      SITE,
      WINDOW,
      EMPTY_FILTER_DOCUMENT,
      2,
      undefined,
      cursor,
    );
    expect(rest.items.map((row) => [row.value, row.system ?? 0])).toEqual([
      ["@purchase", 1],
    ]);
    const cards = await queryEventsSummaryFromD1(
      env,
      SITE,
      WINDOW,
      EMPTY_FILTER_DOCUMENT,
    );
    expect(cards.summary).toMatchObject({ events: 4, eventTypes: 3 });
    expect(
      cards.cards.event.name.map((row) => [row.value, row.system ?? 0]),
    ).toEqual([
      ["click", 0],
      ["@purchase", 0],
      ["@purchase", 1],
    ]);
    expect(
      await queryEventTotalFromD1(env, SITE, WINDOW, EMPTY_FILTER_DOCUMENT),
    ).toBe(4);
  });

  it("keeps ordinary and system identities separate in trend series", async () => {
    const trend = await queryEventsTrendFromD1(
      env,
      SITE,
      WINDOW,
      "day",
      EMPTY_FILTER_DOCUMENT,
      10,
    );
    expect(trend.series.map((s) => [s.eventKey, s.kind, s.events])).toEqual([
      ["custom:click", "custom", 2],
      ["custom:@purchase", "custom", 1],
      ["system:@purchase", "business", 1],
    ]);
    expect(new Set(trend.series.map((s) => s.key)).size).toBe(3);
    // A series limit folds identities into Other without merging them.
    const limited = await queryEventsTrendFromD1(
      env,
      SITE,
      WINDOW,
      "day",
      EMPTY_FILTER_DOCUMENT,
      1,
    );
    expect(limited.series.map((s) => [s.eventKey, s.events])).toEqual([
      ["custom:click", 2],
      [undefined, 2],
    ]);
  });

  it("targets system events by identity while names stay ordinary", async () => {
    const eventIds = async (
      eventName: Parameters<typeof queryEventRecordPageFromD1>[4]["eventName"],
    ) =>
      (
        await queryEventRecordPageFromD1(
          env,
          SITE,
          WINDOW,
          EMPTY_FILTER_DOCUMENT,
          {
            limit: 20,
            sort: { key: "occurredAt", direction: "asc" },
            eventName,
          },
        )
      ).rows.map((row) => row.eventId);
    expect(await eventIds("@purchase")).toEqual(["legacy-at-purchase"]);
    expect(await eventIds({ system: true, name: "@purchase" })).toEqual([
      "server-purchase",
    ]);
    expect(await eventIds({ system: true, name: "click" })).toEqual([]);
    // Saved `event.name` filters never start matching system events.
    const byFilter = await recordPage(
      parseFilterDsl('event.name eq "@purchase"', analyticsFilterRegistry),
    );
    expect(byFilter.rows.map((row) => row.eventId)).toEqual([
      "legacy-at-purchase",
    ]);
    const overview = await queryEventTypeOverviewFromD1(
      env,
      SITE,
      WINDOW,
      EMPTY_FILTER_DOCUMENT,
      { system: true, name: "@purchase" },
    );
    expect(overview.summary).toMatchObject({
      events: 1,
      shareOfAllEvents: 0.25,
    });
    const ordinaryOverview = await queryEventTypeOverviewFromD1(
      env,
      SITE,
      WINDOW,
      EMPTY_FILTER_DOCUMENT,
      "@purchase",
    );
    expect(ordinaryOverview.summary.events).toBe(1);
    const systemTrend = await queryEventTypeTrendFromD1(
      env,
      SITE,
      WINDOW,
      "day",
      EMPTY_FILTER_DOCUMENT,
      { system: true, name: "@purchase" },
    );
    expect(systemTrend.data.reduce((sum, point) => sum + point.events, 0)).toBe(
      1,
    );
  });

  it("normalizes missing Visit context on both list and detail wire records", async () => {
    const page = await recordPage();
    const missing = {
      pathname: "",
      title: "",
      hostname: "",
      referrerHost: "",
      country: "",
      region: "",
      city: "",
      browser: "",
      browserVersion: "",
      os: "",
      osVersion: "",
      deviceType: "",
    };
    const standalone = page.rows.find(
      (row) => row.eventId === "standalone-click",
    )!;
    expect(standalone.referrerHost).toBeNull();
    expect(mapEventRecord(standalone)).toMatchObject({
      ...missing,
      visitId: null,
      sessionId: "server-session",
      visitorId: "",
    });
    const detail = await queryEventRecordDetailFromD1(
      env,
      SITE,
      "standalone-click",
    );
    expect(detail?.event).toMatchObject(missing);
    expect(detail?.context).toMatchObject({
      ...missing,
      visitId: null,
      sessionId: "server-session",
      visitorId: "",
    });
    expect(detail?.context.startedAt).toBeUndefined();
    expect(detail?.context.isEU).toBeUndefined();
    expect(detail?.context).toMatchObject({
      userName: "",
      referrerUrl: "",
      queryString: "",
      status: "",
      durationSource: "",
    });
    expect(
      mapEventRecord(page.rows.find((row) => row.eventId === "linked-click")!),
    ).toMatchObject({
      pathname: "/checkout",
      hostname: "shop.test",
      country: "DE",
    });
  });

  it("paginates nullable paths in both directions without losing standalone events", async () => {
    for (const direction of ["asc", "desc"] as const) {
      const sort = { key: "pathname" as const, direction };
      const expected = await queryEventRecordPageFromD1(
        env,
        SITE,
        WINDOW,
        EMPTY_FILTER_DOCUMENT,
        { limit: 20, sort },
      );
      const received: string[] = [];
      let cursor = null;
      for (let i = 0; i < 5; i++) {
        const page = await queryEventRecordPageFromD1(
          env,
          SITE,
          WINDOW,
          EMPTY_FILTER_DOCUMENT,
          { limit: 1, sort, cursor },
        );
        received.push(...page.rows.map((row) => row.eventId));
        cursor = page.nextCursor;
        if (!cursor) break;
        expect(typeof cursor.sortValue).toBe("string");
      }
      expect(cursor).toBeNull();
      expect(received).toHaveLength(4);
      expect(received).toEqual(expected.rows.map((row) => row.eventId));
    }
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
