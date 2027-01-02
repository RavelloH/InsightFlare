import { describe, expect, it, vi } from "vitest";

import { resolveDemoComparison } from "@/lib/demo/realtime/comparison";
import {
  generateDemoEventComparison,
  generateDemoEventsRecords,
  generateDemoEventsSummary,
  generateDemoEventTypes,
} from "@/lib/demo/realtime/events";
import {
  createDemoCustomEventFacts,
  type DemoCustomEventFact,
} from "@/lib/demo/realtime/events-facts";
import { filterDemoCustomEventsByPayload } from "@/lib/demo/realtime/events-payload-filter";
import {
  applyDemoFilters,
  buildCanonicalDemoFacts,
} from "@/lib/demo/realtime/fact-filters";
import { parseDemoFilters } from "@/lib/demo/realtime/filters";
import type { DemoFactDataset, DemoVisitFact } from "@/lib/demo/realtime/types";
import { demoQueryParameters } from "@/lib/demo/runtime/query-parameters";
import {
  analyticsFilterRegistry,
  type CanonicalJsonPath,
  type FilterCondition,
  type FilterDocument,
  type FilterExpression,
  type FilterOperator,
  parseFilterDsl,
  serializeFilterParams,
} from "@/lib/filter-contract";
const path = (value: string) => value as CanonicalJsonPath;
function payloadCondition(
  targetPath: string,
  operator: FilterOperator,
  value?: FilterCondition["value"],
): FilterCondition {
  return {
    kind: "condition",
    target: { kind: "event-payload", path: path(targetPath) },
    operator,
    ...(value === undefined ? {} : { value }),
  };
}
function fieldCondition(
  field: string,
  operator: FilterOperator,
  value?: FilterCondition["value"],
): FilterCondition {
  return {
    kind: "condition",
    target: { kind: "field", field: field as never },
    operator,
    ...(value === undefined ? {} : { value }),
  };
}
function document(root: FilterExpression | null): FilterDocument {
  return { version: 1, root };
}
function withPayload(
  condition: FilterCondition,
  payloadValue = "home",
): FilterDocument {
  return document({
    kind: "and",
    children: [
      condition,
      payloadCondition("/page/path", "eq", `/${payloadValue}`),
    ],
  });
}
// Two of these need 4 of the usual 5 seconds on a free runner, and more on a
// busy one.
vi.setConfig({ testTimeout: 20_000 });

describe("events payload filter complete operator coverage", () => {
  it("evaluates payload scalar, set, string, ordering, and presence operators", () => {
    const visit = makeVisit({
      pathname: "/home",
      title: "",
      screenSize: "1920x1080",
      eventType: "signup",
    });
    const [event] = createDemoCustomEventFacts([visit]);
    if (!event) throw new Error("Expected custom event");
    const events = [event];
    const matching = (condition: FilterCondition) =>
      expect(
        filterDemoCustomEventsByPayload(events, withPayload(condition)),
      ).toHaveLength(1);
    const missing = (condition: FilterCondition) =>
      expect(
        filterDemoCustomEventsByPayload(events, withPayload(condition)),
      ).toHaveLength(0);

    matching(payloadCondition("/page/path", "eq", "/home"));
    matching(payloadCondition("/page/path", "neq", "/pricing"));
    matching(payloadCondition("/page/path", "in", ["/pricing", "/home"]));
    matching(payloadCondition("/page/path", "notIn", ["/pricing"]));
    matching(payloadCondition("/page/path", "contains", "om"));
    matching(payloadCondition("/page/path", "startsWith", "/"));
    matching(payloadCondition("/page/path", "endsWith", "home"));
    matching(payloadCondition("/device/screen/width", "gt", 1919));
    matching(payloadCondition("/device/screen/width", "gte", 1920));
    matching(payloadCondition("/device/screen/width", "lt", 1921));
    matching(payloadCondition("/device/screen/width", "lte", 1920));
    matching(payloadCondition("/device/screen/width", "between", [1900, 2000]));
    matching(payloadCondition("/device/screen/width", "in", [1, 1920]));
    matching(payloadCondition("/device/screen/width", "notIn", [1, 2]));
    matching(payloadCondition("/page/path", "exists"));
    matching(payloadCondition("/items/*", "isNull"));
    matching(payloadCondition("/items/*", "notNull"));
    matching(payloadCondition("/page/title", "isEmpty"));
    matching(payloadCondition("/page/path", "notEmpty"));
    missing(payloadCondition("/missing", "exists"));
    matching(payloadCondition("/missing", "notExists"));
    missing(payloadCondition("/page/path", "contains", "pricing"));
    missing(payloadCondition("/device/screen/width", "gt", 1920));
    missing(payloadCondition("/device/screen/width", "between", [2000, 3000]));
    missing(payloadCondition("/page/path", "eq", 123));
    missing({
      ...payloadCondition("/page/path", "eq", "/home"),
      operator: "unsupported" as FilterOperator,
    });
  });

  it("evaluates event-context fields and nested event expressions", () => {
    const visit = makeVisit({
      pathname: "/home",
      title: "Home",
      durationMs: 100,
      eventType: "signup",
      userId: undefined,
    });
    const [event] = createDemoCustomEventFacts([visit]);
    if (!event) throw new Error("Expected custom event");
    const events = [event];
    const facts = buildCanonicalDemoFacts(makeDataset([visit]));
    const payload = payloadCondition("/page/path", "eq", "/home");
    const matches = (condition: FilterCondition) =>
      filterDemoCustomEventsByPayload(events, withPayload(condition)).length;

    expect(matches(fieldCondition("page.path", "exists"))).toBe(1);
    expect(matches(fieldCondition("page.path", "notNull"))).toBe(1);
    expect(matches(fieldCondition("event.name", "eq", "signup"))).toBe(1);
    expect(matches(fieldCondition("event.name", "neq", "purchase"))).toBe(1);
    expect(matches(fieldCondition("page.path", "in", ["/home"]))).toBe(1);
    expect(matches(fieldCondition("page.path", "notIn", ["/pricing"]))).toBe(1);
    expect(matches(fieldCondition("page.path", "contains", "om"))).toBe(1);
    expect(matches(fieldCondition("page.path", "startsWith", "/"))).toBe(1);
    expect(matches(fieldCondition("page.path", "endsWith", "home"))).toBe(1);
    expect(
      matches(fieldCondition("page.durationMs", "between", [90, 110])),
    ).toBe(1);
    expect(matches(fieldCondition("page.durationMs", "gt", 99))).toBe(1);
    expect(matches(fieldCondition("page.durationMs", "gte", 100))).toBe(1);
    expect(matches(fieldCondition("page.durationMs", "lt", 101))).toBe(1);
    expect(matches(fieldCondition("page.durationMs", "lte", 100))).toBe(1);
    expect(matches(fieldCondition("user.id", "notExists"))).toBe(1);
    expect(matches(fieldCondition("page.path", "notEmpty"))).toBe(1);
    expect(matches(fieldCondition("page.path", "isEmpty"))).toBe(0);
    expect(matches(fieldCondition("page.path", "gt", "z"))).toBe(0);
    expect(matches(fieldCondition("user.id", "eq", "missing"))).toBe(0);
    expect(
      filterDemoCustomEventsByPayload(
        events,
        document({
          kind: "not",
          child: {
            kind: "and",
            children: [fieldCondition("page.path", "eq", "/pricing"), payload],
          },
        }),
      ),
    ).toHaveLength(1);
    expect(facts.sessions.size).toBe(1);
  });

  it("preserves no-op filters and uses all events as scoped payload witnesses", () => {
    const candidateVisit = makeVisit({
      visitId: "candidate",
      sessionId: "shared",
      visitorId: "visitor",
      eventType: "signup",
    });
    const witnessVisit = makeVisit({
      visitId: "witness",
      sessionId: "shared",
      visitorId: "visitor",
      eventType: "purchase",
    });
    const candidate = createDemoCustomEventFacts([candidateVisit])[0]!;
    const candidates = [candidate];
    expect(filterDemoCustomEventsByPayload(candidates, document(null))).toBe(
      candidates,
    );
    expect(
      filterDemoCustomEventsByPayload(candidates, {
        version: 1,
        root: fieldCondition("page.path", "eq", "/home"),
      }),
    ).toBe(candidates);

    const payload = document(payloadCondition("/order/currency", "eq", "USD"));
    expect(
      filterDemoCustomEventsByPayload(
        candidates,
        { filterDocument: payload, scope: "session" },
        { allVisits: [candidateVisit, witnessVisit] },
      ),
    ).toHaveLength(1);
    expect(
      filterDemoCustomEventsByPayload(
        candidates,
        { filterDocument: payload, scope: "visitor" },
        { allVisits: [candidateVisit, witnessVisit] },
      ),
    ).toHaveLength(1);
    expect(
      filterDemoCustomEventsByPayload(
        candidates,
        {
          filterDocument: document({
            kind: "or",
            children: [
              fieldCondition("page.path", "eq", "/missing"),
              payload.root!,
            ],
          }),
          scope: "session",
        },
        { allVisits: [candidateVisit, witnessVisit] },
      ),
    ).toHaveLength(1);
  });

  it("matches container leaves, exact numeric indexes, literal '*' keys, and scoped witnesses via shared evaluator", () => {
    const containerVisit = makeVisit({
      visitId: "v-container",
      sessionId: "s-shared",
      visitorId: "u-shared",
      eventType: "cart",
      customEventPayload: {
        items: [{ sku: [] }, { sku: "B" }],
        "*": "literal-star",
      },
    });
    const peerVisit = makeVisit({
      visitId: "v-peer",
      sessionId: "s-shared",
      visitorId: "u-shared",
      eventType: "signup",
      customEventPayload: {
        items: [{ other: 1 }],
      },
    });
    const otherSessionSameVisitor = makeVisit({
      visitId: "v-other-session",
      sessionId: "s-other",
      visitorId: "u-shared",
      eventType: "cart",
      customEventPayload: {
        items: [{ sku: { q: 1 } }],
      },
    });
    const events = createDemoCustomEventFacts([
      containerVisit,
      peerVisit,
      otherSessionSameVisitor,
    ]);
    const idsFor = (
      condition: FilterCondition,
      scope?: "event" | "session" | "visitor",
    ) =>
      filterDemoCustomEventsByPayload(
        events,
        { filterDocument: document(condition), ...(scope ? { scope } : {}) },
        { allVisits: [containerVisit, peerVisit, otherSessionSameVisitor] },
      )
        .map((e) => e.eventId)
        .sort();

    // Container leaves [] and {q:1} exist under wildcard and exact numeric index /items/0/sku
    expect(idsFor(payloadCondition("/items/*/sku", "exists"))).toEqual([
      "v-container:cart",
      "v-other-session:cart",
    ]);
    expect(idsFor(payloadCondition("/items/*/sku", "notExists"))).toEqual([
      "v-peer:signup",
    ]);
    expect(idsFor(payloadCondition("/items/0/sku", "exists"))).toEqual([
      "v-container:cart",
      "v-other-session:cart",
    ]);
    expect(idsFor(payloadCondition("/items/0/sku", "isEmpty"))).toEqual([
      "v-container:cart",
    ]);
    expect(idsFor(payloadCondition("/items/1/sku", "eq", "B"))).toEqual([
      "v-container:cart",
    ]);
    expect(idsFor(payloadCondition("/*", "eq", "literal-star"))).toEqual([
      "v-container:cart",
    ]);
    // Containers are excluded from neq
    expect(idsFor(payloadCondition("/items/0/sku", "neq", "A"))).toEqual([]);
    // Session and visitor scoping preserve witness expansion
    expect(
      idsFor(payloadCondition("/items/0/sku", "isEmpty"), "session"),
    ).toEqual(["v-container:cart", "v-peer:signup"]);
    expect(
      idsFor(payloadCondition("/items/0/sku", "isEmpty"), "visitor"),
    ).toEqual(["v-container:cart", "v-other-session:cart", "v-peer:signup"]);
  });

  it("does not let system @purchase events inherit ordinary event.name in direct or cached evaluation", () => {
    const purchaseVisit = makeVisit({
      visitId: "v-purchase-sys",
      sessionId: "s-purchase-sys",
      visitorId: "u-purchase-sys",
      startedAt: 1_000,
      eventType: "purchase",
      customEventPayload: { amountMinor: 2_500 },
    });
    const ordinaryPurchase = createDemoCustomEventFacts([purchaseVisit])[0]!;
    const systemPurchase: DemoCustomEventFact = {
      ...ordinaryPurchase,
      eventId: `${ordinaryPurchase.eventId}:system:purchase`,
      eventName: "@purchase",
      system: true,
      source: "server",
      properties: {
        orderId: "order-v-purchase-sys",
        currency: "USD",
        amountMinor: 4_900,
      },
    };

    const nameAndAmount = document({
      kind: "and",
      children: [
        fieldCondition("event.name", "eq", "purchase"),
        payloadCondition("/amountMinor", "gt", 0),
      ],
    });
    const keyAndAmount = document({
      kind: "and",
      children: [
        fieldCondition("event.key", "eq", "system:@purchase"),
        payloadCondition("/amountMinor", "gt", 0),
      ],
    });
    const nameNotExistsAndAmount = document({
      kind: "and",
      children: [
        fieldCondition("event.name", "notExists"),
        payloadCondition("/amountMinor", "gt", 0),
      ],
    });

    // Direct evaluation: system @purchase must never match ordinary event.name="purchase"
    expect(
      filterDemoCustomEventsByPayload([systemPurchase], nameAndAmount),
    ).toEqual([]);
    expect(
      filterDemoCustomEventsByPayload(
        [ordinaryPurchase, systemPurchase],
        nameAndAmount,
      ).map((e) => e.eventId),
    ).toEqual([ordinaryPurchase.eventId]);
    expect(
      filterDemoCustomEventsByPayload([systemPurchase], keyAndAmount).map(
        (e) => e.eventId,
      ),
    ).toEqual([systemPurchase.eventId]);
    expect(
      filterDemoCustomEventsByPayload(
        [ordinaryPurchase, systemPurchase],
        nameNotExistsAndAmount,
      ).map((e) => e.eventId),
    ).toEqual([systemPurchase.eventId]);

    // Cached evaluation (applyDemoFilters with event.key/event.source): must apply the same namespace rules
    const cachedVisits = Array.from({ length: 40 }, (_, index) =>
      makeVisit({
        visitId: `v-cached-${index}`,
        sessionId: `s-cached-${index}`,
        visitorId: `u-cached-${index}`,
        startedAt: 10_000 + index * 100,
        eventType: "purchase",
      }),
    );
    const cachedDataset: DemoFactDataset = {
      from: 0,
      to: 100_000,
      viewWeight: 1,
      visits: cachedVisits,
      sessions: new Map(),
      visitors: new Map(),
    };
    const cachedSystemFilter = parseDemoFilters({
      siteId: "demo-site-002",
      from: 0,
      to: 100_000,
      __filterDsl:
        'event.key eq "system:@purchase" AND event.payload("/amountMinor") gt 0',
    });
    const cachedSystem = applyDemoFilters(cachedDataset, cachedSystemFilter);
    expect(cachedSystem.matchingEventIds?.size ?? 0).toBeGreaterThan(0);
    for (const id of cachedSystem.matchingEventIds ?? []) {
      expect(id).toContain(":system:purchase");
    }

    const cachedWrongNamespaceFilter = parseDemoFilters({
      siteId: "demo-site-002",
      from: 0,
      to: 100_000,
      __filterDsl:
        'event.key exists AND event.name eq "purchase" AND event.payload("/amountMinor") gt 0',
    });
    const cachedWrongNamespace = applyDemoFilters(
      cachedDataset,
      cachedWrongNamespaceFilter,
    );
    for (const id of cachedWrongNamespace.matchingEventIds ?? []) {
      expect(id).not.toContain(":system:");
    }
  });

  it("handles legal fractional Visit.startedAt timestamps with integer-ms half-open fallback bounds", () => {
    const cases = [
      { startedAt: 100.5, occurredAt: 100.5 },
      { startedAt: 100.5, occurredAt: 1100 },
      { startedAt: 100.0, occurredAt: 100.0 },
      { startedAt: 100.999, occurredAt: 100.999 },
      { startedAt: 0.5, occurredAt: 0.5 },
    ] as const;

    const matchDoc = document(payloadCondition("/page/path", "eq", "/home"));
    const missDoc = document(payloadCondition("/page/path", "eq", "/other"));

    for (const { startedAt, occurredAt } of cases) {
      const visit = makeVisit({
        visitId: `v-frac-${startedAt}-${occurredAt}`,
        startedAt,
        pathname: "/home",
        eventType: "signup",
      });
      const event: DemoCustomEventFact = {
        ...createDemoCustomEventFacts([visit])[0]!,
        occurredAt,
      };
      expect(filterDemoCustomEventsByPayload([event], matchDoc)).toEqual([
        event,
      ]);
      expect(filterDemoCustomEventsByPayload([event], missDoc)).toEqual([]);
    }
  });

  it("uses each comparison leg's own candidateRange for resolveDemoComparison compare=previous and compare=same", () => {
    const currentVisit = makeVisit({
      visitId: "v-curr",
      sessionId: "s-curr",
      visitorId: "u-curr",
      startedAt: 4_000,
      eventType: "purchase",
      customEventPayload: { sku: "A", amountMinor: 100 },
    });
    const prevVisit = makeVisit({
      visitId: "v-prev",
      sessionId: "s-prev",
      visitorId: "u-prev",
      startedAt: 1_500,
      eventType: "purchase",
      customEventPayload: { sku: "A", amountMinor: 100 },
    });
    const prevDistinctVisit = makeVisit({
      visitId: "v-prev-b",
      sessionId: "s-prev-b",
      visitorId: "u-prev-b",
      startedAt: 1_600,
      eventType: "purchase",
      customEventPayload: { sku: "B", amountMinor: 200 },
    });
    const currentEvent = {
      ...createDemoCustomEventFacts([currentVisit])[0]!,
      occurredAt: 4_100,
    };
    const prevEvent = {
      ...createDemoCustomEventFacts([prevVisit])[0]!,
      occurredAt: 1_600,
    };
    const prevDistinctEvent = {
      ...createDemoCustomEventFacts([prevDistinctVisit])[0]!,
      occurredAt: 1_700,
    };

    // Explicit window + identical filter (compare=previous without compareFilter)
    const params = {
      compare: "previous",
      from: 3_000,
      to: 5_000,
      __filterDsl: 'event.payload("/sku") eq "A"',
    };
    const currentFilters = parseDemoFilters(params);
    const comparison = resolveDemoComparison(params, currentFilters);
    expect(comparison).not.toBeNull();
    expect(comparison?.filters.candidateRange).toEqual({
      startMs: 999,
      endExclusiveMs: 2_999,
    });
    expect(
      filterDemoCustomEventsByPayload(
        [currentEvent, prevEvent],
        currentFilters,
      ).map((e) => e.eventId),
    ).toEqual([currentEvent.eventId]);
    expect(
      filterDemoCustomEventsByPayload(
        [currentEvent, prevEvent],
        comparison!.filters,
      ).map((e) => e.eventId),
    ).toEqual([prevEvent.eventId]);

    // Distinct reference filter on compare=previous
    const skuBCompareParams = Object.fromEntries(
      Array.from(
        serializeFilterParams(
          parseFilterDsl(
            'event.payload("/sku") eq "B"',
            analyticsFilterRegistry,
          ),
          analyticsFilterRegistry,
        ).entries(),
      ).map(([key, value]) => [key.replace(/^filter/, "compareFilter"), value]),
    );
    const distinctPrevParams = {
      compare: "previous",
      from: 3_000,
      to: 5_000,
      ...skuBCompareParams,
    };
    const distinctPrev = resolveDemoComparison(
      distinctPrevParams,
      currentFilters,
    );
    expect(distinctPrev?.filters.candidateRange).toEqual({
      startMs: 999,
      endExclusiveMs: 2_999,
    });
    expect(
      filterDemoCustomEventsByPayload(
        [currentEvent, prevEvent, prevDistinctEvent],
        distinctPrev!.filters,
      ).map((e) => e.eventId),
    ).toEqual([prevDistinctEvent.eventId]);

    // Distinct reference filter on compare=same
    const sameVisitB = makeVisit({
      visitId: "v-curr-b",
      sessionId: "s-curr-b",
      visitorId: "u-curr-b",
      startedAt: 4_200,
      eventType: "purchase",
      customEventPayload: { sku: "B", amountMinor: 300 },
    });
    const sameEventB = {
      ...createDemoCustomEventFacts([sameVisitB])[0]!,
      occurredAt: 4_300,
    };
    const distinctSame = resolveDemoComparison(
      {
        compare: "same",
        from: 3_000,
        to: 5_000,
        ...skuBCompareParams,
      },
      currentFilters,
    );
    expect(distinctSame?.filters.candidateRange).toEqual({
      startMs: 3_000,
      endExclusiveMs: 5_000,
    });
    expect(
      filterDemoCustomEventsByPayload(
        [currentEvent, prevDistinctEvent, sameEventB],
        distinctSame!.filters,
      ).map((e) => e.eventId),
    ).toEqual([sameEventB.eventId]);

    // Inferred window (no candidateRange on currentFilters) still matches previous record
    const inferredFilters = parseDemoFilters({
      __filterDsl: 'event.payload("/sku") eq "A"',
    });
    const inferredComparison = resolveDemoComparison(
      { compare: "previous", from: 3_000, to: 5_000 },
      inferredFilters,
    );
    expect(inferredComparison?.filters.candidateRange).toBeUndefined();
    expect(
      filterDemoCustomEventsByPayload(
        [prevEvent],
        inferredComparison!.filters,
      ).map((e) => e.eventId),
    ).toEqual([prevEvent.eventId]);
  });

  it("isolates event.name from system events across actual Demo event entrypoints and preserves scope", () => {
    const from = Date.UTC(2026, 11, 1);
    const to = Date.UTC(2026, 11, 2);
    const siteId = "demo-site-002";

    const byNameSummary = generateDemoEventsSummary(siteId, {
      from,
      to,
      scope: "event",
      __filterDsl: 'event.name eq "purchase"',
    }) as {
      summary: { events: number; eventTypes: number };
      cards: {
        event: {
          name: Array<{ label: string; eventKey?: string; views: number }>;
        };
      };
    };
    const byKeyControlSummary = generateDemoEventsSummary(siteId, {
      from,
      to,
      scope: "event",
      __filterDsl: 'event.key eq "custom:purchase"',
    }) as {
      summary: { events: number; eventTypes: number };
      cards: {
        event: {
          name: Array<{ label: string; eventKey?: string; views: number }>;
        };
      };
    };

    expect(byNameSummary.summary.events).toBeGreaterThan(0);
    expect(byNameSummary.summary.events).toBe(
      byKeyControlSummary.summary.events,
    );
    expect(byNameSummary.summary.eventTypes).toBe(1);
    expect(byNameSummary.cards.event.name.map((row) => row.eventKey)).toEqual([
      "custom:purchase",
    ]);

    const byNameTypes = generateDemoEventTypes(siteId, {
      from,
      to,
      scope: "event",
      __filterDsl: 'event.name eq "purchase"',
    }) as {
      data: { items: Array<{ eventKey: string; views: number }> };
    };
    expect(byNameTypes.data.items.map((item) => item.eventKey)).toEqual([
      "custom:purchase",
    ]);
    expect(byNameTypes.data.items[0]?.views).toBe(
      byKeyControlSummary.summary.events,
    );

    const byNameRecords = generateDemoEventsRecords(siteId, {
      from,
      to,
      scope: "event",
      limit: 50,
      __filterDsl: 'event.name eq "purchase"',
    }) as {
      data: { items: Array<{ eventKey: string; eventName: string }> };
    };
    expect(byNameRecords.data.items.length).toBeGreaterThan(0);
    expect(
      byNameRecords.data.items.every(
        (item) =>
          item.eventKey === "custom:purchase" && item.eventName === "purchase",
      ),
    ).toBe(true);

    // System event names must never match ordinary event.name predicates.
    const systemNameSummary = generateDemoEventsSummary(siteId, {
      from,
      to,
      scope: "event",
      __filterDsl: 'event.name eq "@purchase"',
    }) as { summary: { events: number } };
    expect(systemNameSummary.summary.events).toBe(0);

    // event.name notExists combined with payload predicate must return system @purchase and @refund, not ordinary purchase.
    const notExistsTypes = generateDemoEventTypes(siteId, {
      from,
      to,
      scope: "event",
      __filterDsl:
        'event.name notExists AND event.payload("/amountMinor") gt 0',
    }) as {
      data: { items: Array<{ eventKey: string; views: number }> };
    };
    const notExistsKeys = notExistsTypes.data.items
      .map((item) => item.eventKey)
      .sort();
    expect(notExistsKeys).toEqual(["system:@purchase", "system:@refund"]);

    // Session and visitor scopes must expand to all in-window events of matching sessions/visitors, matching the event.key control.
    for (const scope of ["session", "visitor"] as const) {
      const scopedByName = generateDemoEventTypes(siteId, {
        from,
        to,
        scope,
        __filterDsl: 'event.name eq "purchase"',
      }) as { data: { items: Array<{ eventKey: string; views: number }> } };
      const scopedControl = generateDemoEventTypes(siteId, {
        from,
        to,
        scope,
        __filterDsl: 'event.key eq "custom:purchase"',
      }) as { data: { items: Array<{ eventKey: string; views: number }> } };
      expect(scopedByName.data.items).toEqual(scopedControl.data.items);
      expect(
        scopedByName.data.items.some(
          (item) => item.eventKey === "system:@purchase",
        ),
      ).toBe(true);
    }
  });

  it("resolves current and previous comparison bounds independently when runtime supplies current read/filter ranges", () => {
    const from = Date.UTC(2026, 11, 1);
    const to = Date.UTC(2026, 11, 2);
    const siteId = "demo-site-002";
    const dsl =
      'time gte @range.start AND time lt @range.end AND event.key eq "custom:purchase"';
    const filterDoc = parseFilterDsl(dsl, analyticsFilterRegistry);

    const runtimeParams = demoQueryParameters({
      url: new URL(
        `https://app.test/api/private/events/comparison?compare=previous&from=${from}&to=${to}`,
      ),
      siteId,
      operation: "comparison",
      resolvedScope: "session",
      canonicalQuery: {
        current: {
          time: {
            range: { startMs: from, endExclusiveMs: to },
            filterRange: { startMs: from, endExclusiveMs: to },
            readRange: { startMs: from, endExclusiveMs: to },
            reportingTimeZone: "UTC",
            capturedAtMs: to - 1,
          },
          filters: filterDoc,
          scopePreference: "session",
        },
      },
    });
    expect(runtimeParams).not.toBeNull();
    expect(runtimeParams?.readFromMs).toBe(from);
    expect(runtimeParams?.filterFromMs).toBe(from);

    type ComparisonRow = {
      eventKey?: string;
      views: number;
      reference: { views: number };
    };
    const withRuntimeBounds = generateDemoEventComparison(
      siteId,
      "name",
      runtimeParams!,
    ) as { ok: boolean; data: { items: ComparisonRow[] } };
    expect(withRuntimeBounds.ok).toBe(true);
    const purchaseRow = withRuntimeBounds.data.items.find(
      (row) => row.eventKey === "custom:purchase",
    );
    expect(purchaseRow).toBeDefined();
    expect(purchaseRow!.views).toBeGreaterThan(0);
    expect(purchaseRow!.reference.views).toBeGreaterThan(0);

    // Control 1: omitting inherited read/filter bounds yields the exact same counts.
    const withoutInheritedBounds = generateDemoEventComparison(siteId, "name", {
      compare: "previous",
      from,
      to,
      timeZone: "UTC",
      nowMs: to - 1,
      scope: "session",
      resolvedScope: "session",
      __filterDsl: dsl,
    }) as { ok: boolean; data: { items: ComparisonRow[] } };
    const controlOmittedRow = withoutInheritedBounds.data.items.find(
      (row) => row.eventKey === "custom:purchase",
    );
    expect(purchaseRow!.views).toBe(controlOmittedRow?.views);
    expect(purchaseRow!.reference.views).toBe(
      controlOmittedRow?.reference.views,
    );

    // Control 2: independent query on the reference window yields the exact same reference count.
    const comparisonWindow = resolveDemoComparison(
      runtimeParams!,
      parseDemoFilters(runtimeParams!),
    );
    expect(comparisonWindow).not.toBeNull();
    const independentRef = generateDemoEventTypes(siteId, {
      from: comparisonWindow!.from,
      to: comparisonWindow!.to,
      timeZone: "UTC",
      nowMs: to - 1,
      scope: "session",
      resolvedScope: "session",
      __filterDsl: dsl,
    }) as { data: { items: Array<{ eventKey: string; views: number }> } };
    const independentPurchase = independentRef.data.items.find(
      (row) => row.eventKey === "custom:purchase",
    );
    expect(purchaseRow!.reference.views).toBe(independentPurchase?.views);

    // 7-day window with runtime-supplied current read/filter bounds must not span both periods or throw filter_activity_limit_exceeded.
    const weekTo = Date.UTC(2026, 11, 8);
    const weekParams = demoQueryParameters({
      url: new URL(
        `https://app.test/api/private/events/comparison?compare=previous&from=${from}&to=${weekTo}`,
      ),
      siteId,
      operation: "comparison",
      resolvedScope: "session",
      canonicalQuery: {
        current: {
          time: {
            range: { startMs: from, endExclusiveMs: weekTo },
            filterRange: { startMs: from, endExclusiveMs: weekTo },
            readRange: { startMs: from, endExclusiveMs: weekTo },
            reportingTimeZone: "UTC",
            capturedAtMs: weekTo - 1,
          },
          filters: filterDoc,
          scopePreference: "session",
        },
      },
    });
    const weekComparison = generateDemoEventComparison(
      siteId,
      "name",
      weekParams!,
    ) as { ok: boolean; data: { items: ComparisonRow[] } };
    expect(weekComparison.ok).toBe(true);
    const weekPurchase = weekComparison.data.items.find(
      (row) => row.eventKey === "custom:purchase",
    );
    expect(weekPurchase?.views).toBeGreaterThan(0);
    expect(weekPurchase?.reference.views).toBeGreaterThan(0);
  });
});
function makeDataset(visits: DemoVisitFact[]): DemoFactDataset {
  return {
    from: 0,
    to: 1,
    viewWeight: 1,
    visits,
    sessions: new Map(),
    visitors: new Map(),
  };
}
function makeVisit(overrides: Partial<DemoVisitFact> = {}): DemoVisitFact {
  return {
    visitId: "visit-1",
    sessionId: "s1",
    visitorId: "u1",
    startedAt: 0,
    pathname: "/home",
    title: "Home",
    hostname: "example.test",
    referrerHost: "",
    referrerUrl: "",
    browser: "Chrome",
    browserVersion: "138",
    osVersion: "Windows 11",
    deviceType: "Desktop",
    language: "en-US",
    screenSize: "1920x1080",
    country: "US",
    regionCode: "CA",
    regionName: "California",
    region: "US::CA::California",
    cityName: "San Francisco",
    city: "US::CA::California::San Francisco",
    continent: "North America",
    timezone: "UTC",
    organization: "Example ISP",
    latitude: 0,
    longitude: 0,
    eventType: "signup",
    durationMs: 1000,
    ...overrides,
  };
}
