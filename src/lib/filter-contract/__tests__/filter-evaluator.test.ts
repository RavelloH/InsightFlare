import { describe, expect, it } from "vitest";

import {
  analyticsFilterRegistry,
  assertFilterAudience,
  evaluateFilterDocument,
  type FilterEvaluationDataset,
  type FilterEvaluationEntity,
  formatFilterDsl,
  parseFilterDsl,
} from "@/lib/filter-contract";

function page(
  id: string,
  time: number,
  sessionId: string,
  visitorId: string,
  path = `/${id}`,
): FilterEvaluationEntity {
  return {
    kind: "page",
    id,
    visitId: id,
    sessionId,
    visitorId,
    time,
    fields: { "page.path": path, "client.browser": "Chrome" },
  };
}

function event(
  id: string,
  name: string,
  time: number,
  sessionId: string,
  visitorId: string,
  payload: unknown = {},
): FilterEvaluationEntity {
  return {
    kind: "event",
    id,
    visitId: `visit-${id}`,
    sessionId,
    visitorId,
    time,
    fields: { "event.name": name, "client.browser": "Chrome" },
    payload,
  };
}

it("keeps tagged identity and source through visual DSL roundtrip and real evaluation", () => {
  const visits = [page("v", 10, "s", "u"), page("only-page", 11, "s2", "u2")];
  const document = parseFilterDsl(
    'event.key eq "system:@purchase" AND NOT (event.source eq "unknown")',
    analyticsFilterRegistry,
  );
  expect(
    parseFilterDsl(formatFilterDsl(document), analyticsFilterRegistry),
  ).toEqual(document);
  expect(() =>
    assertFilterAudience(document, analyticsFilterRegistry, "public-share"),
  ).toThrow();
  expect(() =>
    assertFilterAudience(
      document,
      analyticsFilterRegistry,
      "private-dashboard",
    ),
  ).not.toThrow();
  const evaluate = (dsl: string, scope: "event" | "session") =>
    evaluateFilterDocument(
      parseFilterDsl(dsl, analyticsFilterRegistry),
      {
        pages: visits,
        coverageRange: { startMs: 0, endExclusiveMs: 50 },
        events: [
          {
            ...event("system", "@purchase", 20, "s", "u"),
            visitId: "v",
            fields: {
              "event.key": "system:@purchase",
              "event.source": "server",
            },
          },
          {
            ...event("legacy", "@purchase", 24, "s", "u"),
            visitId: "v",
            fields: {
              "event.name": "@purchase",
              "event.key": "custom:@purchase",
              "event.source": "unknown",
            },
          },
        ],
      },
      {
        scope,
        candidateRange: { startMs: 0, endExclusiveMs: 50 },
        reportingTimeZone: "UTC",
        capturedAtMs: 49,
      },
    );
  expect([
    ...evaluate(formatFilterDsl(document), "event").matchingEventIds,
  ]).toEqual(["system"]);
  expect([
    ...evaluate('event.name eq "@purchase"', "event").matchingEventIds,
  ]).toEqual(["legacy"]);
  expect([
    ...evaluate(
      'count(EVENT { $.key eq "custom:@purchase" AND $.source eq "unknown" }) gte 1',
      "session",
    ).matchingVisitIds,
  ]).toEqual(["v"]);
});

const fixture: FilterEvaluationDataset = {
  pages: [
    page("v-a-1", 10, "s-a", "u-a", "/start"),
    page("v-a-2", 25, "s-a", "u-a", "/between"),
    page("v-b-1", 15, "s-b", "u-b", "/start"),
  ],
  events: [
    event("a-signup", "signup", 10, "s-a", "u-a"),
    event("a-purchase-low", "purchase", 27, "s-a", "u-a", { amount: 5 }),
    event("a-purchase-high", "purchase", 30, "s-a", "u-a", {
      amount: 50,
      explicitNull: null,
    }),
    event("a-cancel-before", "cancellation", 5, "s-a", "u-a"),
    event("b-signup", "signup", 15, "s-b", "u-b"),
    event("b-purchase", "purchase", 40, "s-b", "u-b", { amount: 10 }),
  ],
  coverageRange: { startMs: 0, endExclusiveMs: 100 },
};

function evaluate(
  source: string,
  scope: "event" | "session" | "visitor" = "visitor",
) {
  return evaluateFilterDocument(
    parseFilterDsl(source, analyticsFilterRegistry),
    fixture,
    {
      scope,
      candidateRange: { startMs: 0, endExclusiveMs: 100 },
      reportingTimeZone: "UTC",
      capturedAtMs: 80,
    },
  );
}

describe("filter evaluator", () => {
  it("treats an empty document as matching every in-range Event activity", () => {
    const dataset: FilterEvaluationDataset = {
      pages: [
        page("page-in", 10, "s-a", "u-a"),
        { kind: "page", id: "orphan-page", time: 20, fields: {} },
      ],
      events: [
        event("event-in", "signup", 15, "s-a", "u-a"),
        {
          kind: "event",
          id: "orphan-event",
          time: 25,
          fields: { "event.name": "orphan" },
        },
        event("outside", "signup", 100, "s-a", "u-a"),
      ],
      coverageRange: { startMs: 0, endExclusiveMs: 200 },
    };
    const result = evaluateFilterDocument(
      parseFilterDsl("", analyticsFilterRegistry),
      dataset,
      {
        scope: "event",
        candidateRange: { startMs: 0, endExclusiveMs: 50 },
        reportingTimeZone: "UTC",
        capturedAtMs: 80,
      },
    );

    expect(result.matchingScopeEntityIds).toEqual(new Set());
    expect(result.matchingVisitIds).toEqual(
      new Set(["page-in", "visit-event-in"]),
    );
    expect(result.matchingEventIds).toEqual(
      new Set(["event-in", "orphan-event"]),
    );
  });

  it("resolves nested Page and Event collections for unlinked activities", () => {
    const dataset: FilterEvaluationDataset = {
      pages: [page("orphan-page", 10, "", "", "/orphan")],
      events: [event("orphan-event", "orphan", 20, "", "")],
      coverageRange: { startMs: 0, endExclusiveMs: 100 },
    };
    const options = {
      scope: "event" as const,
      candidateRange: { startMs: 0, endExclusiveMs: 100 },
      reportingTimeZone: "UTC",
      capturedAtMs: 80,
    };

    expect(
      evaluateFilterDocument(
        parseFilterDsl(
          'PAGE { $.path eq "/orphan" } exists',
          analyticsFilterRegistry,
        ),
        dataset,
        options,
      ).matchingVisitIds,
    ).toEqual(new Set(["orphan-page"]));
    const eventResult = evaluateFilterDocument(
      parseFilterDsl(
        'EVENT { $.name eq "orphan" } exists',
        analyticsFilterRegistry,
      ),
      dataset,
      options,
    );
    expect(eventResult.matchingVisitIds).toEqual(
      new Set(["visit-orphan-event"]),
    );
    expect(eventResult.matchingEventIds).toEqual(new Set(["orphan-event"]));
  });

  it("evaluates all conditions in a Selector against the same event", () => {
    const result = evaluate(
      'count(EVENT { $.name eq "purchase" AND $.payload("/amount") gt 20 }) eq 1',
    );
    expect(result.matchingScopeEntityIds).toEqual(new Set(["u-a"]));
  });

  it("lifts Session descendant fields over every Page and Event in the Session", () => {
    const dataset: FilterEvaluationDataset = {
      pages: [
        page("first-page", 10, "s-a", "u-a", "/home"),
        page("later-page", 20, "s-a", "u-a", "/pricing"),
      ],
      events: [
        event("first-event", "signup", 11, "s-a", "u-a"),
        event("later-event", "purchase", 30, "s-a", "u-a"),
      ],
      coverageRange: { startMs: 0, endExclusiveMs: 100 },
    };
    const evaluateSession = (source: string) =>
      evaluateFilterDocument(
        parseFilterDsl(source, analyticsFilterRegistry),
        dataset,
        {
          scope: "session",
          candidateRange: { startMs: 0, endExclusiveMs: 100 },
          reportingTimeZone: "UTC",
          capturedAtMs: 80,
        },
      );

    expect(
      evaluateSession('SESSION { PAGE { $.path eq "/pricing" } exists } exists')
        .matchingScopeEntityIds,
    ).toEqual(new Set(["s-a"]));
    expect(
      evaluateSession(
        'SESSION { EVENT { $.name eq "purchase" } exists } exists',
      ).matchingScopeEntityIds,
    ).toEqual(new Set(["s-a"]));
    expect(
      evaluateSession(
        'SESSION { PAGE { $.path eq "/pricing" } exists AND EVENT { $.name eq "purchase" } exists } exists',
      ).matchingScopeEntityIds,
    ).toEqual(new Set(["s-a"]));
  });

  it("keeps bare descendant conditions independent while nested selectors anchor one Page", () => {
    const dataset: FilterEvaluationDataset = {
      pages: [
        {
          ...page("page-a", 10, "s-a", "u-a", "/pricing"),
          fields: { "page.path": "/pricing", "page.title": "Home" },
        },
        {
          ...page("page-b", 20, "s-a", "u-a", "/home"),
          fields: { "page.path": "/home", "page.title": "Checkout" },
        },
      ],
      events: [],
      coverageRange: { startMs: 0, endExclusiveMs: 100 },
    };
    const evaluateSession = (source: string) =>
      evaluateFilterDocument(
        parseFilterDsl(source, analyticsFilterRegistry),
        dataset,
        {
          scope: "session",
          candidateRange: { startMs: 0, endExclusiveMs: 100 },
          reportingTimeZone: "UTC",
          capturedAtMs: 80,
        },
      );

    expect(
      evaluateSession(
        'SESSION { PAGE { $.path eq "/pricing" } exists AND PAGE { $.title eq "Checkout" } exists } exists',
      ).matchingScopeEntityIds,
    ).toEqual(new Set(["s-a"]));
    expect(
      evaluateSession(
        'SESSION { PAGE { $.path eq "/pricing" AND $.title eq "Checkout" } exists } exists',
      ).matchingScopeEntityIds,
    ).toEqual(new Set());
  });

  it("distinguishes negated equality from existential inequality", () => {
    const dataset: FilterEvaluationDataset = {
      pages: [
        page("page-home", 10, "s-a", "u-a", "/home"),
        page("page-pricing", 20, "s-a", "u-a", "/pricing"),
      ],
      events: [],
      coverageRange: { startMs: 0, endExclusiveMs: 100 },
    };
    const evaluateSession = (source: string) =>
      evaluateFilterDocument(
        parseFilterDsl(source, analyticsFilterRegistry),
        dataset,
        {
          scope: "session",
          candidateRange: { startMs: 0, endExclusiveMs: 100 },
          reportingTimeZone: "UTC",
          capturedAtMs: 80,
        },
      );

    expect(
      evaluateSession(
        'SESSION { NOT PAGE { $.path eq "/admin" } exists } exists',
      ).matchingScopeEntityIds,
    ).toEqual(new Set(["s-a"]));
    expect(
      evaluateSession(
        'SESSION { NOT PAGE { $.path eq "/pricing" } exists } exists',
      ).matchingScopeEntityIds,
    ).toEqual(new Set());
    expect(
      evaluateSession(
        'SESSION { PAGE { $.path neq "/pricing" } exists } exists',
      ).matchingScopeEntityIds,
    ).toEqual(new Set(["s-a"]));
  });

  it("lifts Visitor conditions to descendant Sessions and Events", () => {
    const dataset: FilterEvaluationDataset = {
      pages: [
        page("session-a-page", 10, "s-a", "u-a", "/home"),
        page("session-b-page", 30, "s-b", "u-a", "/pricing"),
      ],
      events: [event("purchase", "purchase", 40, "s-b", "u-a")],
      sessions: [
        {
          kind: "session",
          id: "s-a",
          time: 10,
          sessionId: "s-a",
          visitorId: "u-a",
          fields: { "session.durationMs": 1_000 },
        },
        {
          kind: "session",
          id: "s-b",
          time: 30,
          sessionId: "s-b",
          visitorId: "u-a",
          fields: { "session.durationMs": 400_000 },
        },
      ],
      coverageRange: { startMs: 0, endExclusiveMs: 1_000_000 },
    };
    const evaluateVisitor = (source: string) =>
      evaluateFilterDocument(
        parseFilterDsl(source, analyticsFilterRegistry),
        dataset,
        {
          scope: "visitor",
          candidateRange: { startMs: 0, endExclusiveMs: 1_000_000 },
          reportingTimeZone: "UTC",
          capturedAtMs: 800_000,
        },
      );

    expect(
      evaluateVisitor(
        'VISITOR { EVENT { $.name eq "purchase" } exists } exists',
      ).matchingScopeEntityIds,
    ).toEqual(new Set(["u-a"]));
    expect(
      evaluateVisitor(
        "VISITOR { SESSION { $.durationMs gt 300000 } exists } exists",
      ).matchingScopeEntityIds,
    ).toEqual(new Set(["u-a"]));
  });

  it("uses registry entity domains for aggregate and activity selectors", () => {
    const dataset: FilterEvaluationDataset = {
      pages: [
        {
          ...page(
            "domain-page",
            10,
            "domain-session",
            "domain-visitor",
            "/pricing",
          ),
          fields: {
            "page.path": "/pricing",
            "geo.country": "US",
          },
        },
      ],
      events: [
        {
          ...event(
            "domain-event",
            "purchase",
            20,
            "domain-session",
            "domain-visitor",
          ),
          fields: { "event.name": "purchase", "geo.country": "US" },
        },
      ],
      sessions: [
        {
          kind: "session",
          id: "domain-session",
          time: 10,
          sessionId: "domain-session",
          visitorId: "domain-visitor",
          fields: { "session.durationMs": 1_200 },
        },
      ],
      visitors: [
        {
          kind: "visitor",
          id: "domain-visitor",
          time: 10,
          visitorId: "domain-visitor",
          fields: { "visitor.sessions": 1, "visitor.views": 1 },
        },
      ],
      coverageRange: { startMs: 0, endExclusiveMs: 100 },
    };
    const run = (source: string, scope: "event" | "session" | "visitor") =>
      evaluateFilterDocument(
        parseFilterDsl(source, analyticsFilterRegistry),
        dataset,
        {
          scope,
          candidateRange: { startMs: 0, endExclusiveMs: 100 },
          reportingTimeZone: "UTC",
          capturedAtMs: 80,
        },
      );

    expect(
      run(
        'VISITOR { $.sessions eq 1 AND SESSION { $.durationMs gte 1000 AND PAGE { $.path eq "/pricing" AND $.geo.country eq "US" } exists AND EVENT { $.name eq "purchase" AND $.geo.country eq "US" } exists } exists } exists',
        "visitor",
      ).matchingScopeEntityIds,
    ).toEqual(new Set(["domain-visitor"]));
    expect(
      run(
        'VISITOR { $.views eq 1 } exists AND SESSION { PAGE { $.path eq "/pricing" AND $.geo.country eq "US" } exists AND EVENT { $.name eq "purchase" AND $.geo.country eq "US" } exists } exists',
        "session",
      ).matchingScopeEntityIds,
    ).toEqual(new Set(["domain-session"]));
    expect(
      run(
        "VISITOR { $.sessions eq 1 } exists AND time between [@range.start, @range.end]",
        "visitor",
      ).matchingScopeEntityIds,
    ).toEqual(new Set(["domain-visitor"]));
  });

  it("rejects Page and Event sibling fields inside a single-activity selector", () => {
    expect(() =>
      evaluate(
        'EVENT { $.name eq "purchase" AND page.path eq "/pricing" } exists',
      ),
    ).toThrow(expect.objectContaining({ code: "invalid_context_member" }));
    expect(() => evaluate('PAGE { event.name eq "purchase" } exists')).toThrow(
      expect.objectContaining({ code: "invalid_context_member" }),
    );
  });

  it("uses contextual JSON payload narrowing and keeps JSON scalar types distinct", () => {
    const dataset: FilterEvaluationDataset = {
      pages: [],
      events: [
        event("string", "api_request", 10, "s-a", "u-a", {
          amount: "0",
          productId: "123",
        }),
        event("number-1", "api_request", 20, "s-a", "u-a", {
          amount: 150,
          productId: 123,
        }),
        event("number-2", "api_request", 30, "s-a", "u-a", {
          amount: 200,
          productId: "123",
        }),
      ],
      coverageRange: { startMs: 0, endExclusiveMs: 100 },
    };
    const options = {
      scope: "visitor" as const,
      candidateRange: { startMs: 0, endExclusiveMs: 100 },
      reportingTimeZone: "UTC",
      capturedAtMs: 80,
    };
    const minimum = evaluateFilterDocument(
      parseFilterDsl(
        'min(EVENT -> payload("/amount")) gt 100',
        analyticsFilterRegistry,
      ),
      dataset,
      options,
    );
    const distinct = evaluateFilterDocument(
      parseFilterDsl(
        'countDistinct(EVENT -> payload("/productId")) eq 2',
        analyticsFilterRegistry,
      ),
      dataset,
      options,
    );
    const numericArithmetic = evaluateFilterDocument(
      parseFilterDsl(
        'div(sub(sum(EVENT -> payload("/amount")), sum(EVENT -> payload("/refund"))), count(EVENT)) gt 50',
        analyticsFilterRegistry,
      ),
      dataset,
      options,
    );
    const stringMinimum = evaluateFilterDocument(
      parseFilterDsl(
        'min(EVENT -> payload("/value")) gt "alpha"',
        analyticsFilterRegistry,
      ),
      {
        pages: [],
        events: [
          event("number-first", "api_request", 10, "s-text", "u-text", {
            value: 500,
          }),
          event("text-min", "api_request", 20, "s-text", "u-text", {
            value: "beta",
          }),
          event("text-max", "api_request", 30, "s-text", "u-text", {
            value: "zeta",
          }),
        ],
        coverageRange: { startMs: 0, endExclusiveMs: 100 },
      },
      options,
    );

    expect(minimum.matchingScopeEntityIds).toEqual(new Set(["u-a"]));
    expect(distinct.matchingScopeEntityIds).toEqual(new Set(["u-a"]));
    expect(numericArithmetic.matchingScopeEntityIds).toEqual(new Set(["u-a"]));
    expect(stringMinimum.matchingScopeEntityIds).toEqual(new Set(["u-text"]));
  });

  it("narrows payload collections from equality and homogeneous set comparisons", () => {
    const dataset: FilterEvaluationDataset = {
      pages: [],
      events: [
        event("legacy", "value", 10, "s-a", "u-a", { value: "legacy" }),
        event("number-1", "value", 20, "s-a", "u-a", { value: 100 }),
        event("number-2", "value", 30, "s-a", "u-a", { value: 200 }),
      ],
      coverageRange: { startMs: 0, endExclusiveMs: 100 },
    };
    const evaluatePayload = (source: string) =>
      evaluateFilterDocument(
        parseFilterDsl(source, analyticsFilterRegistry),
        dataset,
        {
          scope: "visitor",
          candidateRange: { startMs: 0, endExclusiveMs: 100 },
          reportingTimeZone: "UTC",
          capturedAtMs: 80,
        },
      ).matchingScopeEntityIds;

    expect(evaluatePayload('first(EVENT -> payload("/value")) eq 100')).toEqual(
      new Set(["u-a"]),
    );
    expect(
      evaluatePayload('first(EVENT -> payload("/value")) eq "legacy"'),
    ).toEqual(new Set(["u-a"]));
    expect(
      evaluatePayload(
        'nth(EVENT { $.name eq "value" } -> payload("/value"), 2) eq 200',
      ),
    ).toEqual(new Set(["u-a"]));
    expect(
      evaluatePayload(
        'first(EVENT { $.name eq "value" } -> payload("/value")) eq 100',
      ),
    ).toEqual(new Set(["u-a"]));
    expect(
      evaluatePayload(
        'first(EVENT { $.name eq "value" } -> payload("/value")) in [100, 200]',
      ),
    ).toEqual(new Set(["u-a"]));
    expect(
      evaluatePayload(
        'EVENT { $.name eq "value" } -> payload("/value") exists',
      ),
    ).toEqual(new Set(["u-a"]));
    expect(evaluatePayload('min(EVENT -> payload("/value")) eq 100')).toEqual(
      new Set(["u-a"]),
    );
    expect(
      evaluatePayload('first(EVENT -> payload("/value")) in [100, 200]'),
    ).toEqual(new Set(["u-a"]));
    expect(evaluatePayload('last(EVENT -> payload("/value")) neq 99')).toEqual(
      new Set(["u-a"]),
    );
    expect(
      evaluatePayload('first(EVENT -> payload("/value")) notIn ["legacy"]'),
    ).toEqual(new Set());
    expect(
      evaluatePayload('countDistinct(EVENT -> payload("/value")) eq 3'),
    ).toEqual(new Set(["u-a"]));
  });

  it("keeps aggregate member comparisons anchored to the current query entity", () => {
    const dataset: FilterEvaluationDataset = {
      pages: [
        {
          ...page("first", 10, "s-a", "u-a", "/first"),
          fields: {
            "page.path": "/first",
            "referrer.domain": "google.com",
          },
        },
        {
          ...page("last", 20, "s-a", "u-a", "/last"),
          fields: {
            "page.path": "/last",
            "referrer.domain": "bing.com",
          },
        },
      ],
      events: [],
      coverageRange: { startMs: 0, endExclusiveMs: 100 },
    };
    const options = {
      scope: "visitor" as const,
      candidateRange: { startMs: 0, endExclusiveMs: 100 },
      reportingTimeZone: "UTC",
      capturedAtMs: 80,
    };

    for (const expression of [
      'first(PAGE).referrer.domain eq "google.com"',
      'last(PAGE).referrer.domain eq "bing.com"',
      'first(PAGE).path eq "/first"',
    ]) {
      expect(
        evaluateFilterDocument(
          parseFilterDsl(expression, analyticsFilterRegistry),
          dataset,
          options,
        ).matchingScopeEntityIds,
      ).toEqual(new Set(["u-a"]));
    }
  });

  it("returns no match for division by an empty aggregate", () => {
    const dataset: FilterEvaluationDataset = {
      pages: [page("candidate", 10, "s-a", "u-a")],
      events: [],
      coverageRange: { startMs: 0, endExclusiveMs: 100 },
    };
    const result = evaluateFilterDocument(
      parseFilterDsl(
        "div(count(EVENT), count(EVENT)) eq 0",
        analyticsFilterRegistry,
      ),
      dataset,
      {
        scope: "visitor",
        candidateRange: { startMs: 0, endExclusiveMs: 100 },
        reportingTimeZone: "UTC",
        capturedAtMs: 80,
      },
    );
    expect(result.matchingScopeEntityIds).toEqual(new Set());
  });

  it("resolves aggregate roots from their indexed anchors", () => {
    const dataset: FilterEvaluationDataset = {
      pages: [
        {
          kind: "page",
          id: "orphan-page",
          time: 10,
          visitId: "orphan-page",
          fields: { "page.path": "/orphan" },
        },
        page("session-page", 20, "session-a", "visitor-a"),
      ],
      events: [],
      coverageRange: { startMs: 0, endExclusiveMs: 100 },
    };
    const run = (source: string, scope: "event" | "session" | "visitor") =>
      evaluateFilterDocument(
        parseFilterDsl(source, analyticsFilterRegistry),
        dataset,
        {
          scope,
          candidateRange: { startMs: 0, endExclusiveMs: 100 },
          reportingTimeZone: "UTC",
          capturedAtMs: 80,
        },
      );

    expect(run("count(PAGE) eq 1", "event").matchingVisitIds).toEqual(
      new Set(["orphan-page", "session-page"]),
    );
    expect(
      run("count(PAGE) eq 1 AND count(VISITOR) eq 1", "event").matchingVisitIds,
    ).toEqual(new Set(["session-page"]));
    expect(
      run("count(VISITOR) eq 1 OR count(SESSION) eq 1", "visitor")
        .matchingScopeEntityIds,
    ).toEqual(new Set(["visitor-a"]));
    expect(
      run("SESSION { count(VISITOR) eq 1 } exists", "session")
        .matchingScopeEntityIds,
    ).toEqual(new Set(["session-a"]));
  });

  it("narrows boolean payloads without coercing other JSON scalar types", () => {
    const dataset: FilterEvaluationDataset = {
      pages: [],
      events: [
        event("bool", "value", 10, "s-a", "u-a", { value: false }),
        event("bool-true", "value", 15, "s-a", "u-a", { value: true }),
        event("number", "value", 20, "s-a", "u-a", { value: 0 }),
      ],
      coverageRange: { startMs: 0, endExclusiveMs: 100 },
    };
    const result = evaluateFilterDocument(
      parseFilterDsl(
        'first(EVENT -> payload("/value")) eq false',
        analyticsFilterRegistry,
      ),
      dataset,
      {
        scope: "visitor",
        candidateRange: { startMs: 0, endExclusiveMs: 100 },
        reportingTimeZone: "UTC",
        capturedAtMs: 80,
      },
    );
    expect(result.matchingScopeEntityIds).toEqual(new Set(["u-a"]));
    expect(
      evaluateFilterDocument(
        parseFilterDsl(
          'min(EVENT -> payload("/value")) eq false',
          analyticsFilterRegistry,
        ),
        dataset,
        {
          scope: "visitor",
          candidateRange: { startMs: 0, endExclusiveMs: 100 },
          reportingTimeZone: "UTC",
          capturedAtMs: 80,
        },
      ).matchingScopeEntityIds,
    ).toEqual(new Set(["u-a"]));
  });

  it("exposes sequence span only within its lexical predicate", () => {
    const dataset: FilterEvaluationDataset = {
      pages: [page("candidate", 10, "s-a", "u-a")],
      events: [
        event("signup", "signup", 20, "s-a", "u-a"),
        event("purchase", "purchase", 30, "s-a", "u-a"),
      ],
      coverageRange: { startMs: 0, endExclusiveMs: 100 },
    };
    const result = evaluateFilterDocument(
      parseFilterDsl(
        'sequence([EVENT { $.name eq "signup" }, EVENT { $.name eq "purchase" }]) { $span eq 10ms } exists',
        analyticsFilterRegistry,
      ),
      dataset,
      {
        scope: "visitor",
        candidateRange: { startMs: 0, endExclusiveMs: 100 },
        reportingTimeZone: "UTC",
        capturedAtMs: 80,
      },
    );
    expect(result.matchingScopeEntityIds).toEqual(new Set(["u-a"]));
  });

  it("computes sequence gaps from the matched ordered occurrences", () => {
    const dataset: FilterEvaluationDataset = {
      pages: [],
      events: [
        event("signup", "signup", 10, "s-a", "u-a"),
        event("project", "project_created", 20, "s-a", "u-a"),
        event("purchase", "purchase", 30, "s-a", "u-a"),
      ],
      coverageRange: { startMs: 0, endExclusiveMs: 100 },
    };
    const result = evaluateFilterDocument(
      parseFilterDsl(
        'sequence([EVENT { $.name eq "signup" }, EVENT { $.name eq "project_created" }, EVENT { $.name eq "purchase" }]) { $gap(1, 2) eq 10ms AND $gap(2, 3) eq 10ms AND $gap(1, 3) eq 20ms AND $span eq 20ms } exists',
        analyticsFilterRegistry,
      ),
      dataset,
      {
        scope: "visitor",
        candidateRange: { startMs: 0, endExclusiveMs: 100 },
        reportingTimeZone: "UTC",
        capturedAtMs: 80,
      },
    );
    expect(result.matchingScopeEntityIds).toEqual(new Set(["u-a"]));
  });

  it("requires every Sequence occurrence to have the same typed non-null payload", () => {
    const dataset: FilterEvaluationDataset = {
      pages: [],
      events: [
        event("same-view", "view", 10, "s-a", "u-a", { productId: "A" }),
        event("same-purchase", "purchase", 20, "s-a", "u-a", {
          productId: "A",
        }),
        event("different-view", "view", 10, "s-b", "u-b", { productId: "A" }),
        event("different-purchase", "purchase", 20, "s-b", "u-b", {
          productId: "B",
        }),
        event("missing-view", "view", 10, "s-c", "u-c"),
        event("missing-purchase", "purchase", 20, "s-c", "u-c"),
        event("null-view", "view", 10, "s-d", "u-d", { productId: null }),
        event("null-purchase", "purchase", 20, "s-d", "u-d", {
          productId: null,
        }),
        event("typed-view", "view", 10, "s-e", "u-e", { productId: 1 }),
        event("typed-purchase", "purchase", 20, "s-e", "u-e", {
          productId: "1",
        }),
      ],
      coverageRange: { startMs: 0, endExclusiveMs: 100 },
    };
    const result = evaluateFilterDocument(
      parseFilterDsl(
        'sequence([EVENT { $.name eq "view" }, EVENT { $.name eq "purchase" }]) { $same($.payload("/productId")) } exists',
        analyticsFilterRegistry,
      ),
      dataset,
      {
        scope: "visitor",
        candidateRange: { startMs: 0, endExclusiveMs: 100 },
        reportingTimeZone: "UTC",
        capturedAtMs: 80,
      },
    );
    expect(result.matchingScopeEntityIds).toEqual(new Set(["u-a"]));
  });

  it("uses exact first and nth occurrence timestamps for DateTime subtraction", () => {
    const day = 86_400_000;
    const dataset: FilterEvaluationDataset = {
      pages: [],
      events: [
        event("team-first", "first_team_event", 0, "s-a", "u-a"),
        event("signup", "signup", 10 * day, "s-a", "u-a"),
        event("team-later", "first_team_event", 20 * day, "s-a", "u-a"),
        event("insight-1", "insight_saved", 7 * day, "s-b", "u-b"),
        event("insight-2", "insight_saved", 8 * day, "s-b", "u-b"),
        event("insight-3", "insight_saved", 9 * day, "s-b", "u-b"),
        event("signup-b", "signup", 10 * day, "s-b", "u-b"),
        event("insight-later", "insight_saved", 20 * day, "s-b", "u-b"),
      ],
      coverageRange: { startMs: -day, endExclusiveMs: 30 * day },
    };
    const options = {
      scope: "visitor" as const,
      candidateRange: { startMs: -day, endExclusiveMs: 30 * day },
      reportingTimeZone: "UTC",
      capturedAtMs: 25 * day,
    };
    const first = evaluateFilterDocument(
      parseFilterDsl(
        'sub(time(first(EVENT { $.name eq "first_team_event" })), time(first(EVENT { $.name eq "signup" }))) between [0d, 30d]',
        analyticsFilterRegistry,
      ),
      dataset,
      options,
    );
    const nth = evaluateFilterDocument(
      parseFilterDsl(
        'sub(time(nth(EVENT { $.name eq "insight_saved" }, 3)), time(first(EVENT { $.name eq "signup" }))) between [0d, 30d]',
        analyticsFilterRegistry,
      ),
      dataset,
      options,
    );
    expect(first.matchingScopeEntityIds).toEqual(new Set());
    expect(nth.matchingScopeEntityIds).toEqual(new Set());
  });

  it("buckets activity timestamps without exposing bucket members", () => {
    const dataset: FilterEvaluationDataset = {
      pages: [],
      events: [
        event("at-a", "timestamp", 10, "s-a", "u-a"),
        event("at-b", "timestamp", 86_400_020, "s-a", "u-a"),
      ],
      coverageRange: { startMs: 0, endExclusiveMs: 100_000_000 },
    };
    const result = evaluateFilterDocument(
      parseFilterDsl(
        "countDistinct(bucket(EVENT, 1d)) eq 2",
        analyticsFilterRegistry,
      ),
      dataset,
      {
        scope: "visitor",
        candidateRange: { startMs: 0, endExclusiveMs: 100_000_000 },
        reportingTimeZone: "UTC",
        capturedAtMs: 80_000_000,
      },
    );
    expect(result.matchingScopeEntityIds).toEqual(new Set(["u-a"]));
  });

  it("evaluates the whole FilterDocument inside top-level time and projects to query time", () => {
    const dataset: FilterEvaluationDataset = {
      pages: [
        page("aug-page-a", 110, "s-a", "u-a"),
        page("sep-page-a", 220, "s-a", "u-a"),
        page("aug-page-b", 130, "s-b", "u-b"),
        page("sep-page-b", 230, "s-b", "u-b"),
      ],
      events: [
        event("aug-purchase-a", "purchase", 120, "s-a", "u-a"),
        event("sep-purchase-b", "purchase", 240, "s-b", "u-b"),
      ],
      coverageRange: { startMs: 0, endExclusiveMs: 300 },
    };
    const result = evaluateFilterDocument(
      parseFilterDsl(
        'time between ["1970-01-01T00:00:00.100Z", "1970-01-01T00:00:00.199Z"] AND event.name eq "purchase"',
        analyticsFilterRegistry,
      ),
      dataset,
      {
        scope: "visitor",
        candidateRange: { startMs: 200, endExclusiveMs: 300 },
        filterRange: { startMs: 100, endExclusiveMs: 200 },
        readRange: { startMs: 100, endExclusiveMs: 300 },
        reportingTimeZone: "UTC",
        capturedAtMs: 299,
      },
    );
    expect(result.matchingScopeEntityIds).toEqual(new Set(["u-a"]));
    expect(result.matchingVisitIds).toEqual(new Set(["sep-page-a"]));
    expect(result.matchingEventIds).toEqual(new Set());
  });

  it("bounds counts, positional reducers, and sequences by Filter time", () => {
    const dataset: FilterEvaluationDataset = {
      pages: [page("aug", 110, "s-a", "u-a"), page("sep", 220, "s-a", "u-a")],
      events: [
        event("aug-signup", "signup", 120, "s-a", "u-a"),
        event("aug-purchase-1", "purchase", 130, "s-a", "u-a"),
        event("aug-purchase-2", "purchase", 140, "s-a", "u-a"),
        event("aug-purchase-3", "purchase", 150, "s-a", "u-a"),
        event("sep-purchase", "purchase", 230, "s-a", "u-a"),
      ],
      coverageRange: { startMs: 0, endExclusiveMs: 300 },
    };
    const options = {
      scope: "visitor" as const,
      candidateRange: { startMs: 200, endExclusiveMs: 300 },
      filterRange: { startMs: 100, endExclusiveMs: 200 },
      readRange: { startMs: 100, endExclusiveMs: 300 },
      reportingTimeZone: "UTC",
      capturedAtMs: 299,
    };
    for (const source of [
      'time between ["1970-01-01T00:00:00.100Z", "1970-01-01T00:00:00.199Z"] AND count(EVENT { $.name eq "purchase" }) gte 3',
      'time between ["1970-01-01T00:00:00.100Z", "1970-01-01T00:00:00.199Z"] AND first(EVENT).name eq "signup"',
      'time between ["1970-01-01T00:00:00.100Z", "1970-01-01T00:00:00.199Z"] AND sequence([EVENT { $.name eq "signup" }, EVENT { $.name eq "purchase" }]) exists',
    ]) {
      expect(
        evaluateFilterDocument(
          parseFilterDsl(source, analyticsFilterRegistry),
          dataset,
          options,
        ).matchingScopeEntityIds,
      ).toEqual(new Set(["u-a"]));
    }
  });

  it("rejects Event-scope time and keeps fixed request-clock anchors available", () => {
    expect(() => evaluate("time between [@now-30d, @now]", "event")).toThrow(
      expect.objectContaining({ code: "invalid_time_scope" }),
    );
    expect(
      evaluate('@now eq "1970-01-01T00:00:00.080Z"', "visitor")
        .matchingScopeEntityIds,
    ).toEqual(new Set(["u-a", "u-b"]));
  });

  it("keeps legacy string operator behavior equal when Advanced forces the evaluator", () => {
    const dataset: FilterEvaluationDataset = {
      pages: [page("page", 10, "s-a", "u-a", "/docs")],
      events: [event("event", "purchase", 11, "s-a", "u-a")],
      coverageRange: { startMs: 0, endExclusiveMs: 100 },
    };
    const options = {
      scope: "visitor" as const,
      candidateRange: { startMs: 0, endExclusiveMs: 100 },
      reportingTimeZone: "UTC",
      capturedAtMs: 80,
    };
    const legacy = evaluateFilterDocument(
      parseFilterDsl('page.path startsWith "/Docs"', analyticsFilterRegistry),
      dataset,
      options,
    );
    const advanced = evaluateFilterDocument(
      parseFilterDsl(
        'page.path startsWith "/Docs" AND count(EVENT) gte 0',
        analyticsFilterRegistry,
      ),
      dataset,
      options,
    );
    expect(advanced.matchingScopeEntityIds).toEqual(
      legacy.matchingScopeEntityIds,
    );
  });

  it("keeps every Legacy operator stable when combined with an Advanced expression", () => {
    const dataset: FilterEvaluationDataset = {
      pages: [
        page(
          "matrix-page-a",
          10,
          "matrix-session",
          "matrix-visitor",
          "/Docs/start",
        ),
        page(
          "matrix-page-b",
          20,
          "matrix-session",
          "matrix-visitor",
          "/pricing",
        ),
      ].map((record, index) => ({
        ...record,
        fields: {
          ...record.fields,
          "page.durationMs": 5 + index,
          "page.title": index === 0 ? "" : "Pricing",
        },
      })),
      events: [
        event(
          "matrix-event",
          "purchase",
          15,
          "matrix-session",
          "matrix-visitor",
        ),
      ],
      coverageRange: { startMs: 0, endExclusiveMs: 100 },
    };
    const conditions = [
      'page.path eq "/Docs/start"',
      'page.path neq "/elsewhere"',
      'page.path in ["/Docs/start", "/pricing"]',
      'page.path notIn ["/elsewhere"]',
      'page.path contains "Docs"',
      'page.path startsWith "/Docs"',
      'page.path endsWith "start"',
      "page.durationMs gt 5",
      "page.durationMs gte 5",
      "page.durationMs lt 7",
      "page.durationMs lte 6",
      "page.durationMs between [5, 6]",
      "page.path exists",
      "page.path notExists",
      "page.path isNull",
      "page.path notNull",
      "page.title isEmpty",
      "page.title notEmpty",
    ];
    const options = {
      scope: "visitor" as const,
      candidateRange: { startMs: 0, endExclusiveMs: 100 },
      reportingTimeZone: "UTC",
      capturedAtMs: 80,
    };

    for (const condition of conditions) {
      const legacy = evaluateFilterDocument(
        parseFilterDsl(condition, analyticsFilterRegistry),
        dataset,
        options,
      );
      const advanced = evaluateFilterDocument(
        parseFilterDsl(
          `${condition} AND count(EVENT) gte 0`,
          analyticsFilterRegistry,
        ),
        dataset,
        options,
      );
      expect(advanced.matchingScopeEntityIds, condition).toEqual(
        legacy.matchingScopeEntityIds,
      );
    }
  });

  it("allows a Visitor relation to cross sessions but keeps Session relations local", () => {
    const dataset: FilterEvaluationDataset = {
      pages: [],
      events: [
        event("signup", "signup", 10, "session-a", "visitor-a"),
        event("purchase", "purchase", 20, "session-b", "visitor-a"),
      ],
      coverageRange: { startMs: 0, endExclusiveMs: 100 },
    };
    const visitorResult = evaluateFilterDocument(
      parseFilterDsl(
        'VISITOR { sequence([EVENT { $.name eq "signup" }, EVENT { $.name eq "purchase" }]) exists } exists',
        analyticsFilterRegistry,
      ),
      dataset,
      {
        scope: "visitor",
        candidateRange: { startMs: 0, endExclusiveMs: 100 },
        reportingTimeZone: "UTC",
        capturedAtMs: 80,
      },
    );
    const sessionResult = evaluateFilterDocument(
      parseFilterDsl(
        'SESSION { sequence([EVENT { $.name eq "signup" }, EVENT { $.name eq "purchase" }]) exists } exists',
        analyticsFilterRegistry,
      ),
      dataset,
      {
        scope: "session",
        candidateRange: { startMs: 0, endExclusiveMs: 100 },
        reportingTimeZone: "UTC",
        capturedAtMs: 80,
      },
    );
    const nestedSessionResult = evaluateFilterDocument(
      parseFilterDsl(
        'VISITOR { SESSION { EVENT { $.name eq "signup" } exists AND EVENT { $.name eq "purchase" } exists } exists } exists',
        analyticsFilterRegistry,
      ),
      dataset,
      {
        scope: "visitor",
        candidateRange: { startMs: 0, endExclusiveMs: 100 },
        reportingTimeZone: "UTC",
        capturedAtMs: 80,
      },
    );
    expect(visitorResult.matchingScopeEntityIds).toEqual(
      new Set(["visitor-a"]),
    );
    expect(sessionResult.matchingScopeEntityIds).toEqual(new Set());
    expect(nestedSessionResult.matchingScopeEntityIds).toEqual(new Set());
  });

  it("keeps the resolved relation anchor through nested Event selectors", () => {
    const dataset: FilterEvaluationDataset = {
      pages: [],
      events: [
        event("signup", "signup", 10, "session-a", "visitor-a"),
        event("purchase", "purchase", 20, "session-b", "visitor-a"),
      ],
      coverageRange: { startMs: 0, endExclusiveMs: 100 },
    };
    const document = parseFilterDsl(
      'EVENT { $.name eq "signup" AND sequence([EVENT { $.name eq "signup" }, EVENT { $.name eq "purchase" }]) exists } exists',
      analyticsFilterRegistry,
    );
    const result = evaluateFilterDocument(document, dataset, {
      scope: "visitor",
      candidateRange: { startMs: 0, endExclusiveMs: 100 },
      reportingTimeZone: "UTC",
      capturedAtMs: 80,
    });

    expect(result.matchingScopeEntityIds).toEqual(new Set(["visitor-a"]));
  });

  it("lifts bare descendant fields independently while selectors keep same-entity anchors", () => {
    const dataset: FilterEvaluationDataset = {
      pages: [
        {
          ...page("home", 10, "session-a", "visitor-a", "/home"),
          fields: { "page.path": "/home", "page.title": "Checkout" },
        },
        {
          ...page("pricing", 20, "session-a", "visitor-a", "/pricing"),
          fields: { "page.path": "/pricing", "page.title": "Plans" },
        },
        page("other", 30, "session-b", "visitor-b", "/other"),
      ],
      events: [
        event("signup", "signup", 10, "session-a", "visitor-a"),
        event("purchase", "purchase", 30, "session-a", "visitor-a", {
          plan: "pro",
        }),
        event("cancel", "cancellation", 30, "session-b", "visitor-b"),
      ],
      coverageRange: { startMs: 0, endExclusiveMs: 100 },
    };
    const options = {
      scope: "session" as const,
      candidateRange: { startMs: 0, endExclusiveMs: 100 },
      reportingTimeZone: "UTC",
      capturedAtMs: 80,
    };
    const evaluateForSessions = (dsl: string) =>
      evaluateFilterDocument(
        parseFilterDsl(dsl, analyticsFilterRegistry),
        dataset,
        options,
      ).matchingScopeEntityIds;

    expect(
      evaluateForSessions(
        'SESSION { PAGE { $.path eq "/pricing" } exists AND EVENT { $.name eq "purchase" AND $.payload("/plan") eq "pro" } exists } exists',
      ),
    ).toEqual(new Set(["session-a"]));
    expect(
      evaluateForSessions(
        'SESSION { PAGE { $.path eq "/pricing" } exists AND PAGE { $.title eq "Checkout" } exists } exists',
      ),
    ).toEqual(new Set(["session-a"]));
    expect(
      evaluateForSessions(
        'SESSION { PAGE { $.path eq "/pricing" AND $.title eq "Checkout" } exists } exists',
      ),
    ).toEqual(new Set());
    expect(
      evaluateForSessions(
        'SESSION { NOT PAGE { $.path eq "/pricing" } exists } exists',
      ),
    ).toEqual(new Set(["session-b"]));
    expect(
      evaluateForSessions(
        'SESSION { PAGE { $.path neq "/pricing" } exists } exists',
      ),
    ).toEqual(new Set(["session-a", "session-b"]));
  });

  it("rejects root Relations when evaluated in Event Scope", () => {
    const document = parseFilterDsl(
      'sequence([EVENT { $.name eq "signup" }, EVENT { $.name eq "purchase" }]) exists',
      analyticsFilterRegistry,
    );

    expect(() =>
      evaluateFilterDocument(document, fixture, {
        scope: "event",
        candidateRange: { startMs: 0, endExclusiveMs: 100 },
        reportingTimeZone: "UTC",
        capturedAtMs: 80,
      }),
    ).toThrow(
      expect.objectContaining({
        code: "relation_requires_session_or_visitor_scope",
      }),
    );
  });

  it("rejects implicit Page/Event sibling reads inside activity selectors", () => {
    for (const source of [
      'EVENT { $.name eq "purchase" AND page.path eq "/pricing" } exists',
      'PAGE { $.path eq "/pricing" AND event.name eq "purchase" } exists',
    ]) {
      expect(() => evaluate(source, "visitor")).toThrow(
        expect.objectContaining({ code: "invalid_context_member" }),
      );
    }
  });

  it("evaluates the complete visitor Core and Relation DSL sample", () => {
    const day = 86_400_000;
    const visitorId = "visitor-sample";
    const pageRows = [
      page("first-page", 0, "session-1", visitorId, "/first"),
      ...Array.from({ length: 20 }, (_, index) =>
        page(
          `bucket-page-${index}`,
          (60 + index) * day,
          `session-${(index % 4) + 1}`,
          visitorId,
          `/bucket-${index}`,
        ),
      ),
      page("last-page", 90 * day, "session-4", visitorId, "/last"),
    ].map((record) => ({
      ...record,
      fields: {
        ...record.fields,
        "referrer.domain": "google.com",
        "geo.country": "US",
        "client.deviceType": "desktop",
      },
    }));
    const purchases = [
      ["purchase-1", 33, "session-1", 600, "product-a"],
      ["purchase-2", 40, "session-2", 600, "product-b"],
      ["purchase-3", 45, "session-3", 500, "product-c"],
      ["purchase-4", 50, "session-1", 100, "product-d"],
      ["purchase-5", 55, "session-2", 100, "product-e"],
    ] as const;
    const eventRows: FilterEvaluationEntity[] = [
      event("signup", "signup", 30 * day, "session-1", visitorId),
      event(
        "project-created",
        "project_created",
        31 * day,
        "session-1",
        visitorId,
      ),
      event(
        "first-team-event",
        "first_team_event",
        32 * day,
        "session-1",
        visitorId,
      ),
      event("invite-sent", "invite_sent", 32 * day, "session-1", visitorId),
      ...purchases.map(([id, atDay, sessionId, amount, productId]) =>
        event(id, "purchase", atDay * day, sessionId, visitorId, {
          currency: "USD",
          amount,
          productId,
        }),
      ),
      ...[35, 36, 37].map((atDay, index) =>
        event(
          `insight-saved-${index + 1}`,
          "insight_saved",
          atDay * day,
          "session-2",
          visitorId,
        ),
      ),
      ...[20, 21, 22, 27, 28, 29, 34, 35, 36].map((atDay, index) =>
        event(
          `shared-insight-${index + 1}`,
          "shared_insight",
          atDay * day,
          `session-${(index % 3) + 1}`,
          visitorId,
        ),
      ),
      event("refund", "refund", 56 * day, "session-3", visitorId, {
        amount: 100,
      }),
      event("api-request", "api_request", 77 * day, "session-3", visitorId, {
        latency: 300,
      }),
      event(
        "old-cancellation",
        "cancellation",
        29 * day,
        "session-1",
        visitorId,
      ),
      event("failed-1", "payment_failed", 70 * day, "session-4", visitorId),
      event("failed-2", "payment_failed", 71 * day, "session-4", visitorId),
    ].map((record) => ({
      ...record,
      fields: {
        ...record.fields,
        "geo.country": "US",
        "client.deviceType": "desktop",
      },
    }));
    const dataset: FilterEvaluationDataset = {
      pages: pageRows,
      events: eventRows,
      coverageRange: { startMs: 0, endExclusiveMs: 101 * day },
    };
    const dsl = `
      time gte @now-90d
      AND geo.country in ["US", "GB", "CA"]
      AND client.deviceType neq "bot"
      AND EVENT {
        $.name eq "purchase"
        AND $.payload("/currency") eq "USD"
        AND $.payload("/amount") gt 0
      } exists
      AND EVENT { $.name eq "fraud_flag" } notExists
      AND count(EVENT {
        $.name eq "purchase"
        AND $.payload("/currency") eq "USD"
        AND $.payload("/amount") gt 0
      }) gte 5
      AND countDistinct(EVENT {
        $.name eq "purchase"
      } -> payload("/productId")) gte 3
      AND countDistinct(bucket(PAGE, 1d)) gte 20
      AND sub(
        sum(EVENT { $.name eq "purchase" } -> payload("/amount")),
        sum(EVENT { $.name eq "refund" } -> payload("/amount"))
      ) gt 1000
      AND div(
        sum(EVENT { $.name eq "refund" } -> payload("/amount")),
        sum(EVENT { $.name eq "purchase" } -> payload("/amount"))
      ) lt 0.3
      AND avg(EVENT {
        $.name eq "api_request"
        AND $.payload("/latency") exists
      } -> payload("/latency")) lt 500
      AND first(PAGE).referrer.domain eq "google.com"
      AND last(PAGE).path eq "/last"
      AND first(EVENT { $.name eq "first_team_event" }).name eq "first_team_event"
      AND nth(EVENT { $.name eq "insight_saved" }, 3).name eq "insight_saved"
      AND count(SESSION) gte 4
      AND div(
        count(SESSION { EVENT { $.name eq "purchase" } exists }),
        count(SESSION)
      ) gt 0.5
      AND count(periods(
        EVENT { $.name eq "shared_insight" },
        1w
      ) { count($items) gte 3 }) gte 3
      AND sequence([
        EVENT { $.name eq "signup" },
        EVENT { $.name eq "project_created" },
        EVENT { $.name eq "invite_sent" },
        EVENT { $.name eq "purchase" }
      ]) { $span lte 14d } exists
      AND without(
        sequence([
          EVENT { $.name eq "signup" },
          EVENT { $.name eq "purchase" }
        ]),
        EVENT { $.name eq "cancellation" }
      ) { $span lte 7d } exists
      AND count(SESSION {
        count(EVENT { $.name eq "payment_failed" }) gte 2
        AND EVENT { $.name eq "purchase" } notExists
      }) lte 1
    `;
    const result = evaluateFilterDocument(
      parseFilterDsl(dsl, analyticsFilterRegistry),
      dataset,
      {
        scope: "visitor",
        candidateRange: { startMs: 0, endExclusiveMs: 101 * day },
        reportingTimeZone: "UTC",
        capturedAtMs: 100 * day,
      },
    );

    expect([...result.matchingScopeEntityIds]).toEqual([visitorId]);
  });

  it("distinguishes explicit JSON null from a missing payload path", () => {
    expect(
      evaluate('EVENT { $.payload("/explicitNull") isNull } exists', "session")
        .matchingScopeEntityIds,
    ).toEqual(new Set(["s-a"]));
    expect(
      evaluate(
        'EVENT { $.payload("/explicitNull") notExists } exists',
        "session",
      ).matchingScopeEntityIds,
    ).toEqual(new Set(["s-a", "s-b"]));
  });

  it("preserves explicit null through projections and first", () => {
    expect(
      evaluate('first(EVENT -> payload("/explicitNull")) isNull', "session")
        .matchingScopeEntityIds,
    ).toEqual(new Set(["s-a"]));
  });

  it("applies the registered string operators to event fields", () => {
    const cases = [
      [
        'event.name eq "purchase"',
        ["a-purchase-low", "a-purchase-high", "b-purchase"],
      ],
      [
        'event.name neq "purchase"',
        ["a-signup", "a-cancel-before", "b-signup"],
      ],
      [
        'event.name in ["signup", "purchase"]',
        [
          "a-signup",
          "a-purchase-low",
          "a-purchase-high",
          "b-signup",
          "b-purchase",
        ],
      ],
      [
        'event.name notIn ["purchase"]',
        ["a-signup", "a-cancel-before", "b-signup"],
      ],
      [
        'event.name contains "has"',
        ["a-purchase-low", "a-purchase-high", "b-purchase"],
      ],
      [
        'event.name startsWith "pur"',
        ["a-purchase-low", "a-purchase-high", "b-purchase"],
      ],
      [
        'event.name endsWith "ase"',
        ["a-purchase-low", "a-purchase-high", "b-purchase"],
      ],
    ] as const;

    for (const [source, expected] of cases) {
      expect(evaluate(source, "event").matchingEventIds).toEqual(
        new Set(expected),
      );
    }
  });

  it("compares dynamic payload scalars and decodes escaped JSON pointers", () => {
    const dataset: FilterEvaluationDataset = {
      pages: [],
      events: [
        event("one", "value", 10, "s-a", "u-a", {
          score: 1,
          empty: "",
          explicitNull: null,
          "a/b": { "~key": "escaped" },
        }),
        event("two", "value", 20, "s-b", "u-b", {
          score: 2,
          empty: "value",
        }),
        event("missing", "value", 30, "s-c", "u-c", {}),
      ],
      coverageRange: { startMs: 0, endExclusiveMs: 100 },
    };
    const evaluatePayload = (source: string) =>
      evaluateFilterDocument(
        parseFilterDsl(source, analyticsFilterRegistry),
        dataset,
        {
          scope: "event",
          candidateRange: { startMs: 0, endExclusiveMs: 100 },
          reportingTimeZone: "UTC",
          capturedAtMs: 80,
        },
      ).matchingEventIds;

    expect(evaluatePayload('event.payload("/score") between [1, 2]')).toEqual(
      new Set(["one", "two"]),
    );
    expect(evaluatePayload('event.payload("/score") gte 2')).toEqual(
      new Set(["two"]),
    );
    expect(
      evaluatePayload('event.payload("/a~1b/~0key") eq "escaped"'),
    ).toEqual(new Set(["one"]));
    expect(evaluatePayload('event.payload("/empty") isEmpty')).toEqual(
      new Set(["one"]),
    );
    expect(evaluatePayload('event.payload("/empty") notEmpty')).toEqual(
      new Set(["two"]),
    );
    expect(evaluatePayload('event.payload("/explicitNull") exists')).toEqual(
      new Set(["one"]),
    );
    expect(evaluatePayload('event.payload("/explicitNull") notExists')).toEqual(
      new Set(["two", "missing"]),
    );
    expect(evaluatePayload('event.payload("/score") notNull')).toEqual(
      new Set(["one", "two"]),
    );
  });

  it("derives session and visitor facts from mixed page and event activity", () => {
    const dataset: FilterEvaluationDataset = {
      pages: [
        {
          ...page("entry", 100, "s-a", "u-a", "/entry"),
          fields: { "page.path": "/entry", "page.durationMs": 40 },
        },
        {
          ...page("exit", 200, "s-a", "u-a", "/exit"),
          fields: { "page.path": "/exit", "page.durationMs": 60 },
        },
        page("bounce", 300, "s-b", "u-a", "/bounce"),
        page("orphan", 350, "", "", "/orphan"),
      ],
      events: [
        event("first", "signup", 150, "s-a", "u-a"),
        event("second", "purchase", 190, "s-a", "u-a"),
      ],
      coverageRange: { startMs: 0, endExclusiveMs: 500 },
    };
    const options = {
      candidateRange: { startMs: 0, endExclusiveMs: 500 },
      reportingTimeZone: "UTC",
      capturedAtMs: 400,
    } as const;
    const sessions = evaluateFilterDocument(
      parseFilterDsl(
        'SESSION { $.views eq 2 AND $.events eq 2 AND $.durationMs eq 100 AND $.entryPath eq "/entry" AND $.exitPath eq "/exit" AND $.bounce eq false } exists',
        analyticsFilterRegistry,
      ),
      dataset,
      { ...options, scope: "session" },
    );
    const visitors = evaluateFilterDocument(
      parseFilterDsl(
        "VISITOR { $.sessions eq 2 AND $.views eq 3 AND $.events eq 2 } exists",
        analyticsFilterRegistry,
      ),
      dataset,
      { ...options, scope: "visitor" },
    );
    const bounces = evaluateFilterDocument(
      parseFilterDsl(
        "SESSION { $.bounce eq true } exists",
        analyticsFilterRegistry,
      ),
      dataset,
      { ...options, scope: "session" },
    );

    expect(sessions.matchingScopeEntityIds).toEqual(new Set(["s-a"]));
    expect(visitors.matchingScopeEntityIds).toEqual(new Set(["u-a"]));
    expect(bounces.matchingScopeEntityIds).toEqual(new Set(["s-b"]));
  });

  it("uses provider-supplied Session and Visitor fact records when available", () => {
    const dataset: FilterEvaluationDataset = {
      pages: [page("page", 20, "session-a", "visitor-a")],
      events: [event("purchase", "purchase", 30, "session-a", "visitor-a")],
      sessions: [
        {
          kind: "session",
          id: "session-a",
          visitorId: "visitor-a",
          time: 20,
          fields: { "session.durationMs": 9_000 },
        },
      ],
      visitors: [
        {
          kind: "visitor",
          id: "visitor-a",
          time: 20,
          fields: { "visitor.sessions": 4 },
        },
      ],
      coverageRange: { startMs: 0, endExclusiveMs: 100 },
    };
    const common = {
      candidateRange: { startMs: 0, endExclusiveMs: 100 },
      reportingTimeZone: "UTC",
      capturedAtMs: 80,
    } as const;

    expect(
      evaluateFilterDocument(
        parseFilterDsl(
          "VISITOR { $.sessions eq 4 AND SESSION { $.durationMs eq 9000 } exists } exists",
          analyticsFilterRegistry,
        ),
        dataset,
        { ...common, scope: "visitor" },
      ).matchingScopeEntityIds,
    ).toEqual(new Set(["visitor-a"]));
    expect(
      evaluateFilterDocument(
        parseFilterDsl(
          "VISITOR { $.sessions eq 4 } exists AND SESSION { $.durationMs eq 9000 } exists",
          analyticsFilterRegistry,
        ),
        dataset,
        { ...common, scope: "session" },
      ).matchingScopeEntityIds,
    ).toEqual(new Set(["session-a"]));
  });

  it("evaluates the complete operator matrix over typed payload and event values", () => {
    const dataset: FilterEvaluationDataset = {
      pages: [],
      events: [
        event("matrix", "purchase", 10, "session-a", "visitor-a", {
          number: 5,
          text: "Alpha Beta",
          nullish: null,
          empty: "",
        }),
      ],
      coverageRange: { startMs: 0, endExclusiveMs: 100 },
    };
    const expressions = [
      'event.payload("/number") exists',
      'event.payload("/missing") notExists',
      'event.payload("/nullish") isNull',
      'event.payload("/number") notNull',
      'event.payload("/empty") isEmpty',
      'event.payload("/text") notEmpty',
      'event.payload("/number") eq 5',
      'event.payload("/number") neq 4',
      'event.payload("/number") in [3, 5]',
      'event.payload("/number") notIn [3, 4]',
      'event.payload("/number") between [1, 5]',
      'event.name contains "rch"',
      'event.name startsWith "pur"',
      'event.name endsWith "ase"',
      'event.payload("/number") gt 4',
      'event.payload("/number") gte 5',
      'event.payload("/number") lt 6',
      'event.payload("/number") lte 5',
    ];

    for (const source of expressions) {
      const result = evaluateFilterDocument(
        parseFilterDsl(source, analyticsFilterRegistry),
        dataset,
        {
          scope: "event",
          candidateRange: { startMs: 0, endExclusiveMs: 100 },
          reportingTimeZone: "UTC",
          capturedAtMs: 80,
        },
      );
      expect(result.matchingEventIds, source).toEqual(new Set(["matrix"]));
    }
  });

  it("distinguishes missing, null, empty, mismatched, and target-comparison values", () => {
    const dataset: FilterEvaluationDataset = {
      pages: [page("page", 10, "s-number", "u-number")],
      events: [
        event("number", "purchase", 10, "s-number", "u-number", {
          value: 2,
          empty: "",
          nullish: null,
          array: [],
          text: "Alpha",
          expected: "purchase",
        }),
        event("string", "purchase", 20, "s-string", "u-string", {
          value: "2",
          text: "Beta",
          expected: "signup",
        }),
        event("missing", "other", 30, "s-missing", "u-missing", {}),
        {
          ...event("region", "visit", 40, "s-region", "u-region"),
          fields: { "event.name": "visit", "geo.region": " California " },
        },
      ],
      coverageRange: { startMs: 0, endExclusiveMs: 100 },
    };
    const cases = [
      [
        'event.payload("/missing") notExists',
        ["number", "string", "missing", "region"],
      ],
      ['event.payload("/nullish") isNull', ["number"]],
      ['event.payload("/value") notNull', ["number", "string"]],
      ['event.payload("/empty") isEmpty', ["number"]],
      ['event.payload("/text") notEmpty', ["number", "string"]],
      ['event.payload("/array") exists', ["number"]],
      ['event.payload("/array") notExists', ["string", "missing", "region"]],
      ['event.payload("/array") isEmpty', ["number"]],
      ['event.payload("/value") eq 2', ["number"]],
      ['event.payload("/value") neq 2', ["string"]],
      ['event.payload("/value") in [1, 2]', ["number"]],
      ['event.payload("/value") notIn [1]', ["number", "string"]],
      ['event.payload("/value") contains "2"', ["string"]],
      ['event.payload("/text") startsWith "Al"', ["number"]],
      ['event.payload("/text") endsWith "ta"', ["string"]],
      ['event.payload("/value") gt 3', []],
      ['event.name eq "purchase"', ["number", "string"]],
    ] as const;

    for (const [source, expected] of cases) {
      const result = evaluateFilterDocument(
        parseFilterDsl(source, analyticsFilterRegistry),
        dataset,
        {
          scope: "event",
          candidateRange: { startMs: 0, endExclusiveMs: 100 },
          reportingTimeZone: "UTC",
          capturedAtMs: 80,
        },
      );
      expect(result.matchingEventIds, source).toEqual(new Set(expected));
    }

    const caseInsensitive = evaluateFilterDocument(
      parseFilterDsl('geo.region eq "california"', analyticsFilterRegistry),
      dataset,
      {
        scope: "event",
        candidateRange: { startMs: 0, endExclusiveMs: 100 },
        reportingTimeZone: "UTC",
        capturedAtMs: 80,
      },
    );
    expect(caseInsensitive.matchingEventIds).toEqual(new Set(["region"]));
  });

  it("evaluates sequence and bucket members and respects supplied aggregate facts", () => {
    const dataset: FilterEvaluationDataset = {
      pages: [
        page("page-a", 10, "session-a", "visitor-a"),
        page("page-b", 25, "session-a", "visitor-a"),
      ],
      events: [
        event("signup", "signup", 10, "session-a", "visitor-a"),
        event("purchase", "purchase", 30, "session-a", "visitor-a"),
      ],
      sessions: [
        {
          kind: "session",
          id: "session-a",
          sessionId: "session-a",
          visitorId: "visitor-a",
          time: 10,
          fields: { "session.durationMs": 999 },
        },
      ],
      visitors: [
        {
          kind: "visitor",
          id: "visitor-a",
          visitorId: "visitor-a",
          time: 10,
          fields: { "visitor.sessions": 7 },
        },
      ],
      coverageRange: { startMs: 0, endExclusiveMs: 100 },
    };
    const options = {
      candidateRange: { startMs: 0, endExclusiveMs: 100 },
      reportingTimeZone: "UTC",
      capturedAtMs: 80,
    } as const;
    const sequence = evaluateFilterDocument(
      parseFilterDsl(
        'VISITOR { sequence([EVENT { $.name eq "signup" }, EVENT { $.name eq "purchase" }]) { $span gte 20ms } exists } exists',
        analyticsFilterRegistry,
      ),
      dataset,
      { ...options, scope: "visitor" },
    );
    const bucket = evaluateFilterDocument(
      parseFilterDsl(
        "countDistinct(bucket(PAGE, 1d)) eq 1",
        analyticsFilterRegistry,
      ),
      dataset,
      { ...options, scope: "visitor" },
    );
    const session = evaluateFilterDocument(
      parseFilterDsl(
        "SESSION { $.durationMs eq 999 } exists",
        analyticsFilterRegistry,
      ),
      dataset,
      { ...options, scope: "session" },
    );
    const visitor = evaluateFilterDocument(
      parseFilterDsl(
        "VISITOR { $.sessions eq 7 } exists",
        analyticsFilterRegistry,
      ),
      dataset,
      { ...options, scope: "visitor" },
    );
    const nestedMember = evaluateFilterDocument(
      parseFilterDsl(
        "count(PAGE -> client.browser) eq 2",
        analyticsFilterRegistry,
      ),
      dataset,
      { ...options, scope: "visitor" },
    );

    expect(sequence.matchingScopeEntityIds).toEqual(new Set(["visitor-a"]));
    expect(bucket.matchingScopeEntityIds).toEqual(new Set(["visitor-a"]));
    expect(session.matchingScopeEntityIds).toEqual(new Set(["session-a"]));
    expect(visitor.matchingScopeEntityIds).toEqual(new Set(["visitor-a"]));
    expect(nestedMember.matchingScopeEntityIds).toEqual(new Set(["visitor-a"]));
  });

  it("uses evaluation-range fields inside selectors and candidate fields for legacy predicates", () => {
    const document = parseFilterDsl(
      'count(PAGE { $.path eq "/historical" }) gte 1',
      analyticsFilterRegistry,
    );
    const dataset: FilterEvaluationDataset = {
      pages: [
        {
          ...page("historical", 10, "session-a", "visitor-a"),
          fields: { "page.path": "/historical" },
          candidateFields: { "page.path": "/candidate" },
        },
        {
          ...page("candidate", 60, "session-a", "visitor-a"),
          fields: { "page.path": "/candidate" },
          candidateFields: { "page.path": "/candidate" },
        },
      ],
      events: [],
      coverageRange: { startMs: 0, endExclusiveMs: 100 },
    };
    const options = {
      scope: "session" as const,
      candidateRange: { startMs: 50, endExclusiveMs: 70 },
      readRange: { startMs: 0, endExclusiveMs: 40 },
      reportingTimeZone: "UTC",
      capturedAtMs: 80,
    };
    expect(
      evaluateFilterDocument(document, dataset, options).matchingScopeEntityIds,
    ).toEqual(new Set(["session-a"]));
    expect(
      evaluateFilterDocument(
        parseFilterDsl('page.path eq "/candidate"', analyticsFilterRegistry),
        dataset,
        options,
      ).matchingScopeEntityIds,
    ).toEqual(new Set(["session-a"]));
  });

  it("uses Filter Range aggregate fields when an explicit Filter time is present", () => {
    const range = {
      startMs: 0,
      endExclusiveMs: 40,
    };
    const candidateRange = {
      startMs: 50,
      endExclusiveMs: 80,
    };
    const dataset: FilterEvaluationDataset = {
      pages: [
        {
          ...page("visitor-filter-one", 10, "filter-session-a", "visitor-a"),
          fields: { "page.path": "/history", "visitor.sessions": 1 },
          candidateFields: {
            "page.path": "/candidate",
            "visitor.sessions": 2,
          },
        },
        {
          ...page("visitor-query-one", 60, "query-session-a", "visitor-a"),
          fields: { "page.path": "/candidate", "visitor.sessions": 1 },
          candidateFields: {
            "page.path": "/candidate",
            "visitor.sessions": 2,
          },
        },
        {
          ...page("visitor-query-two", 70, "query-session-b", "visitor-a"),
          fields: { "page.path": "/candidate", "visitor.sessions": 1 },
          candidateFields: {
            "page.path": "/candidate",
            "visitor.sessions": 2,
          },
        },
      ],
      events: [],
      coverageRange: { startMs: 0, endExclusiveMs: 100 },
    };
    const document = parseFilterDsl(
      'time between ["1970-01-01T00:00:00.000Z", "1970-01-01T00:00:00.040Z"] AND visitor.sessions gte 2',
      analyticsFilterRegistry,
    );

    expect(
      evaluateFilterDocument(document, dataset, {
        scope: "visitor",
        candidateRange,
        filterRange: range,
        readRange: { startMs: 0, endExclusiveMs: 80 },
        reportingTimeZone: "UTC",
        capturedAtMs: 80,
      }).matchingScopeEntityIds,
    ).toEqual(new Set());

    const twoFilterSessions: FilterEvaluationDataset = {
      ...dataset,
      pages: [
        {
          ...page("visitor-filter-one", 10, "filter-session-a", "visitor-a"),
          fields: { "page.path": "/history", "visitor.sessions": 2 },
          candidateFields: {
            "page.path": "/candidate",
            "visitor.sessions": 1,
          },
        },
        {
          ...page("visitor-filter-two", 20, "filter-session-b", "visitor-a"),
          fields: { "page.path": "/history", "visitor.sessions": 2 },
          candidateFields: {
            "page.path": "/candidate",
            "visitor.sessions": 1,
          },
        },
        {
          ...page("visitor-query-one", 60, "query-session-a", "visitor-a"),
          fields: { "page.path": "/candidate", "visitor.sessions": 2 },
          candidateFields: {
            "page.path": "/candidate",
            "visitor.sessions": 1,
          },
        },
      ],
    };

    expect(
      evaluateFilterDocument(document, twoFilterSessions, {
        scope: "visitor",
        candidateRange,
        filterRange: range,
        readRange: { startMs: 0, endExclusiveMs: 80 },
        reportingTimeZone: "UTC",
        capturedAtMs: 80,
      }).matchingScopeEntityIds,
    ).toEqual(new Set(["visitor-a"]));
  });

  it("keeps Query Range aggregate facts for legacy fields without explicit Filter time", () => {
    const result = evaluateFilterDocument(
      parseFilterDsl("visitor.sessions eq 2", analyticsFilterRegistry),
      {
        pages: [
          {
            ...page("query-one", 60, "session-a", "visitor-a"),
            fields: { "page.path": "/candidate", "visitor.sessions": 1 },
            candidateFields: {
              "page.path": "/candidate",
              "visitor.sessions": 2,
            },
          },
        ],
        events: [],
        coverageRange: { startMs: 0, endExclusiveMs: 100 },
      },
      {
        scope: "visitor",
        candidateRange: { startMs: 50, endExclusiveMs: 80 },
        reportingTimeZone: "UTC",
        capturedAtMs: 80,
      },
    );

    expect(result.matchingScopeEntityIds).toEqual(new Set(["visitor-a"]));
  });

  it("uses Filter Range facts for Session views and duration together", () => {
    const result = evaluateFilterDocument(
      parseFilterDsl(
        'time between ["1970-01-01T00:00:00.000Z", "1970-01-01T00:00:00.040Z"] AND session.views eq 2 AND session.durationMs eq 10',
        analyticsFilterRegistry,
      ),
      {
        pages: [
          {
            ...page("session-filter-one", 10, "session-a", "visitor-a"),
            fields: {
              "page.path": "/history",
              "session.views": 2,
              "session.durationMs": 10,
            },
            candidateFields: {
              "page.path": "/candidate",
              "session.views": 1,
              "session.durationMs": 5,
            },
          },
          {
            ...page("session-filter-two", 20, "session-a", "visitor-a"),
            fields: {
              "page.path": "/history",
              "session.views": 2,
              "session.durationMs": 10,
            },
            candidateFields: {
              "page.path": "/candidate",
              "session.views": 1,
              "session.durationMs": 5,
            },
          },
          {
            ...page("session-query-one", 60, "session-a", "visitor-a"),
            fields: {
              "page.path": "/candidate",
              "session.views": 2,
              "session.durationMs": 10,
            },
            candidateFields: {
              "page.path": "/candidate",
              "session.views": 1,
              "session.durationMs": 5,
            },
          },
        ],
        events: [],
        coverageRange: { startMs: 0, endExclusiveMs: 100 },
      },
      {
        scope: "session",
        candidateRange: { startMs: 50, endExclusiveMs: 80 },
        filterRange: { startMs: 0, endExclusiveMs: 40 },
        readRange: { startMs: 0, endExclusiveMs: 80 },
        reportingTimeZone: "UTC",
        capturedAtMs: 80,
      },
    );

    expect(result.matchingScopeEntityIds).toEqual(new Set(["session-a"]));
  });

  it("evaluates relative anchors from the fixed request clock and candidate range", () => {
    const result = evaluate(
      '(@now eq "1970-01-01T00:00:00.080Z" AND @now-10ms eq "1970-01-01T00:00:00.070Z") AND @range.start eq "1970-01-01T00:00:00.000Z" AND @range.end eq "1970-01-01T00:00:00.100Z"',
    );

    expect(result.matchingScopeEntityIds).toEqual(new Set(["u-a", "u-b"]));
  });

  it("orders activity collections chronologically before positional reducers", () => {
    const dataset: FilterEvaluationDataset = {
      // Deliberately use generator order rather than event time order.
      pages: [
        page("late-page", 30, "session-a", "visitor-a", "/late"),
        page("early-page", 10, "session-a", "visitor-a", "/early"),
        page("middle-page", 20, "session-a", "visitor-a", "/middle"),
      ],
      events: [
        event("late-event", "third", 30, "session-a", "visitor-a"),
        event("early-event", "first", 10, "session-a", "visitor-a"),
        event("middle-event", "second", 20, "session-a", "visitor-a"),
      ],
      coverageRange: { startMs: 0, endExclusiveMs: 100 },
    };
    const result = evaluateFilterDocument(
      parseFilterDsl(
        'first(PAGE).path eq "/early" AND last(PAGE).path eq "/late" AND nth(EVENT, 3).name eq "third"',
        analyticsFilterRegistry,
      ),
      dataset,
      {
        scope: "visitor",
        candidateRange: { startMs: 0, endExclusiveMs: 100 },
        reportingTimeZone: "UTC",
        capturedAtMs: 80,
      },
    );

    expect(result.matchingScopeEntityIds).toEqual(new Set(["visitor-a"]));
  });

  it("uses entity IDs to break ties between same-kind activities at one timestamp", () => {
    const dataset: FilterEvaluationDataset = {
      pages: [
        page("z-page", 10, "session-a", "visitor-a", "/z"),
        page("a-page", 10, "session-a", "visitor-a", "/a"),
      ],
      events: [],
      coverageRange: { startMs: 0, endExclusiveMs: 100 },
    };
    const result = evaluateFilterDocument(
      parseFilterDsl(
        'first(PAGE).path eq "/a" AND last(PAGE).path eq "/z"',
        analyticsFilterRegistry,
      ),
      dataset,
      {
        scope: "visitor",
        candidateRange: { startMs: 0, endExclusiveMs: 100 },
        reportingTimeZone: "UTC",
        capturedAtMs: 80,
      },
    );

    expect(result.matchingScopeEntityIds).toEqual(new Set(["visitor-a"]));
  });

  it("orders page and event activity together for adjacent sequences", () => {
    const result = evaluate(
      'VISITOR { SESSION { adjacent(sequence([EVENT { $.name eq "signup" }, EVENT { $.name eq "purchase" }])) exists } exists } exists',
    );
    // The Page at t=25 interrupts the signup-to-purchase activity sequence.
    expect(result.matchingScopeEntityIds).toEqual(new Set(["u-b"]));
  });

  it("orders same-millisecond Page before Event regardless of their ids", () => {
    const dataset: FilterEvaluationDataset = {
      pages: [page("z-page", 10, "session-a", "visitor-a", "/same")],
      events: [event("a-event", "purchase", 10, "session-a", "visitor-a")],
      coverageRange: { startMs: 0, endExclusiveMs: 100 },
    };
    const options = {
      scope: "visitor" as const,
      candidateRange: { startMs: 0, endExclusiveMs: 100 },
      reportingTimeZone: "UTC",
      capturedAtMs: 80,
    };
    const pageThenEvent = evaluateFilterDocument(
      parseFilterDsl(
        'VISITOR { SESSION { adjacent(sequence([PAGE { $.path eq "/same" }, EVENT { $.name eq "purchase" }])) exists } exists } exists',
        analyticsFilterRegistry,
      ),
      dataset,
      options,
    );
    const eventThenPage = evaluateFilterDocument(
      parseFilterDsl(
        'VISITOR { SESSION { sequence([EVENT { $.name eq "purchase" }, PAGE { $.path eq "/same" }]) exists } exists } exists',
        analyticsFilterRegistry,
      ),
      dataset,
      options,
    );
    expect(pageThenEvent.matchingScopeEntityIds).toEqual(
      new Set(["visitor-a"]),
    );
    expect(eventThenPage.matchingScopeEntityIds).toEqual(new Set());
  });

  it("uses empty-collection reducer and division-by-zero semantics", () => {
    const dataset: FilterEvaluationDataset = {
      pages: [page("candidate", 10, "session-a", "visitor-a")],
      events: [],
      coverageRange: { startMs: 0, endExclusiveMs: 100 },
    };
    const result = evaluateFilterDocument(
      parseFilterDsl(
        'count(EVENT) eq 0 AND sum(EVENT -> payload("/amount")) eq 0 AND avg(EVENT -> payload("/amount")) isNull AND min(EVENT -> payload("/amount")) isNull AND max(EVENT -> payload("/amount")) isNull AND first(EVENT) notExists AND last(PAGE) exists AND nth(EVENT, 2) notExists AND countDistinct(EVENT -> payload("/amount")) eq 0 AND div(count(EVENT), count(EVENT)) isNull',
        analyticsFilterRegistry,
      ),
      dataset,
      {
        scope: "visitor",
        candidateRange: { startMs: 0, endExclusiveMs: 100 },
        reportingTimeZone: "UTC",
        capturedAtMs: 80,
      },
    );
    expect(result.matchingScopeEntityIds).toEqual(new Set(["visitor-a"]));
  });

  it("evaluates reducers over non-empty projected event values", () => {
    const cases = [
      [
        'sum(EVENT { $.name eq "purchase" } -> payload("/amount")) eq 55',
        ["s-a"],
      ],
      [
        'avg(EVENT { $.name eq "purchase" } -> payload("/amount")) eq 27.5',
        ["s-a"],
      ],
      [
        'min(EVENT { $.name eq "purchase" } -> payload("/amount")) eq 5',
        ["s-a"],
      ],
      [
        'max(EVENT { $.name eq "purchase" } -> payload("/amount")) eq 50',
        ["s-a"],
      ],
      [
        'first(EVENT { $.name eq "purchase" } -> payload("/amount")) eq 5',
        ["s-a"],
      ],
      [
        'last(EVENT { $.name eq "purchase" } -> payload("/amount")) eq 50',
        ["s-a"],
      ],
      [
        'nth(EVENT { $.name eq "purchase" } -> payload("/amount"), 2) eq 50',
        ["s-a"],
      ],
      [
        'countDistinct(EVENT { $.name eq "purchase" } -> payload("/amount")) eq 2',
        ["s-a"],
      ],
    ] as const;

    for (const [source, expected] of cases) {
      expect(evaluate(source, "session").matchingScopeEntityIds).toEqual(
        new Set(expected),
      );
    }
  });

  it("evaluates arithmetic over reducer results", () => {
    const result = evaluate(
      "add(count(EVENT), count(EVENT)) eq 8 AND mul(count(EVENT), count(EVENT)) eq 16 AND div(count(EVENT), count(EVENT)) eq 1",
    );
    expect(result.matchingScopeEntityIds).toEqual(new Set(["u-a"]));
  });

  it("does not coerce dynamic payload strings into numbers", () => {
    const dataset: FilterEvaluationDataset = {
      pages: [],
      events: [
        event("number", "value", 10, "session-number", "visitor-number", {
          value: 7,
        }),
        event("string", "value", 11, "session-string", "visitor-string", {
          value: "7",
        }),
        event("null", "value", 12, "session-null", "visitor-null", {
          value: null,
        }),
        event("missing", "value", 13, "session-missing", "visitor-missing"),
      ],
      coverageRange: { startMs: 0, endExclusiveMs: 100 },
    };
    const result = evaluateFilterDocument(
      parseFilterDsl('event.payload("/value") eq 7', analyticsFilterRegistry),
      dataset,
      {
        scope: "event",
        candidateRange: { startMs: 0, endExclusiveMs: 100 },
        reportingTimeZone: "UTC",
        capturedAtMs: 80,
      },
    );
    expect(result.matchingEventIds).toEqual(new Set(["number"]));
  });

  it("uses half-open ranges for both candidates and evaluated activities", () => {
    const dataset: FilterEvaluationDataset = {
      pages: [page("candidate", 10, "session-a", "visitor-a")],
      events: [event("at-end", "purchase", 20, "session-a", "visitor-a")],
      coverageRange: { startMs: 0, endExclusiveMs: 100 },
    };
    const result = evaluateFilterDocument(
      parseFilterDsl("count(EVENT) eq 0", analyticsFilterRegistry),
      dataset,
      {
        scope: "visitor",
        candidateRange: { startMs: 0, endExclusiveMs: 20 },
        reportingTimeZone: "UTC",
        capturedAtMs: 80,
      },
    );
    expect(result.matchingScopeEntityIds).toEqual(new Set(["visitor-a"]));
    expect(result.matchingEventIds).toEqual(new Set());
  });

  it("uses reporting-timezone DST boundaries for calendar day buckets", () => {
    const assertBucketCount = (
      timestamps: readonly number[],
      expected: number,
    ) => {
      const start = Math.min(...timestamps) - 1;
      const end = Math.max(...timestamps) + 1;
      const dataset: FilterEvaluationDataset = {
        pages: timestamps.map((timestamp, index) =>
          page(`candidate-${index}`, timestamp, "session-a", "visitor-a"),
        ),
        events: [],
        coverageRange: { startMs: start, endExclusiveMs: end },
      };
      const result = evaluateFilterDocument(
        parseFilterDsl(
          `countDistinct(bucket(PAGE, 1d)) eq ${expected}`,
          analyticsFilterRegistry,
        ),
        dataset,
        {
          scope: "visitor",
          candidateRange: { startMs: start, endExclusiveMs: end },
          reportingTimeZone: "America/Los_Angeles",
          capturedAtMs: end - 1,
        },
      );
      expect(result.matchingScopeEntityIds).toEqual(new Set(["visitor-a"]));
    };

    // Activities either side of local midnight occupy two buckets, including
    // the shortened spring-forward and extended fall-back calendar days.
    assertBucketCount(
      [Date.parse("2026-03-08T07:59:00Z"), Date.parse("2026-03-08T08:01:00Z")],
      2,
    );
    assertBucketCount(
      [Date.parse("2026-11-01T05:59:00Z"), Date.parse("2026-11-01T06:01:00Z")],
      1,
    );
  });

  it("groups hourly, monthly, and yearly periods and exposes period items", () => {
    const january = Date.parse("2024-01-15T12:30:00Z");
    const february = Date.parse("2024-02-15T12:30:00Z");
    const dataset: FilterEvaluationDataset = {
      pages: [
        page("jan-a", january, "s-a", "u-a"),
        page("jan-b", january + 1, "s-a", "u-a"),
        page("feb", february, "s-a", "u-a"),
      ],
      events: [],
      coverageRange: { startMs: january - 1, endExclusiveMs: february + 1 },
    };
    const options = {
      scope: "visitor" as const,
      candidateRange: { startMs: january - 1, endExclusiveMs: february + 1 },
      reportingTimeZone: "UTC",
      capturedAtMs: february + 1,
    };
    const assertions = [
      ["countDistinct(bucket(PAGE, 1h)) eq 2", new Set(["u-a"])],
      ["count(periods(PAGE, 1mo)) eq 2", new Set(["u-a"])],
      [
        "count(periods(PAGE, 1mo) { count($items) gte 1 }) eq 2",
        new Set(["u-a"]),
      ],
      ["count(periods(PAGE, 1y)) eq 1", new Set(["u-a"])],
      ["countDistinct(bucket(PAGE, 1y)) eq 1", new Set(["u-a"])],
    ] as const;

    for (const [source, expected] of assertions) {
      expect(
        evaluateFilterDocument(
          parseFilterDsl(source, analyticsFilterRegistry),
          dataset,
          options,
        ).matchingScopeEntityIds,
      ).toEqual(expected);
    }
  });

  it("keeps 01:xx EDT and 01:xx EST in separate hourly periods on 2026-11-01 in America/New_York", () => {
    const edtPageMs = Date.parse("2026-11-01T05:30:00.000Z"); // 01:30 EDT
    const estPageMs = Date.parse("2026-11-01T06:30:00.000Z"); // 01:30 EST
    const dataset: FilterEvaluationDataset = {
      pages: [
        page("edt", edtPageMs, "session-a", "visitor-a"),
        page("est", estPageMs, "session-a", "visitor-a"),
      ],
      events: [],
      coverageRange: {
        startMs: Date.parse("2026-11-01T04:00:00.000Z"),
        endExclusiveMs: Date.parse("2026-11-02T05:00:00.000Z"),
      },
    };
    const result = evaluateFilterDocument(
      parseFilterDsl("count(periods(PAGE, 1h)) eq 2", analyticsFilterRegistry),
      dataset,
      {
        scope: "visitor",
        candidateRange: dataset.coverageRange,
        reportingTimeZone: "America/New_York",
        capturedAtMs: Date.parse("2026-11-02T05:00:00.000Z"),
      },
    );
    expect(result.matchingScopeEntityIds).toEqual(new Set(["visitor-a"]));
  });

  it("starts natural weeks on Monday in the reporting timezone", () => {
    const sunday = Date.parse("2026-03-08T20:00:00Z");
    const saturday = Date.parse("2026-03-14T20:00:00Z");
    const dataset: FilterEvaluationDataset = {
      pages: [
        page("sunday", sunday, "session-a", "visitor-a"),
        page("saturday", saturday, "session-a", "visitor-a"),
      ],
      events: [],
      coverageRange: { startMs: sunday - 1, endExclusiveMs: saturday + 1 },
    };
    const result = evaluateFilterDocument(
      parseFilterDsl("count(periods(PAGE, 1w)) eq 2", analyticsFilterRegistry),
      dataset,
      {
        scope: "visitor",
        candidateRange: { startMs: sunday - 1, endExclusiveMs: saturday + 1 },
        reportingTimeZone: "America/Los_Angeles",
        capturedAtMs: saturday + 1,
      },
    );
    expect(result.matchingScopeEntityIds).toEqual(new Set(["visitor-a"]));
  });

  it("uses a half-open elapsed window around its datetime anchor", () => {
    const dataset: FilterEvaluationDataset = {
      pages: [page("anchor", 20, "session-a", "visitor-a")],
      events: [
        event("start", "purchase", 10, "session-a", "visitor-a"),
        event("inside", "purchase", 20, "session-a", "visitor-a"),
        event("end", "purchase", 30, "session-a", "visitor-a"),
      ],
      coverageRange: { startMs: 0, endExclusiveMs: 100 },
    };
    const result = evaluateFilterDocument(
      parseFilterDsl(
        'SESSION { count(window(EVENT { $.name eq "purchase" }, first(PAGE), [-10ms, 10ms])) eq 2 } exists',
        analyticsFilterRegistry,
      ),
      dataset,
      {
        scope: "session",
        candidateRange: { startMs: 0, endExclusiveMs: 100 },
        reportingTimeZone: "UTC",
        capturedAtMs: 80,
      },
    );
    expect(result.matchingScopeEntityIds).toEqual(new Set(["session-a"]));

    const literalAnchor = evaluateFilterDocument(
      parseFilterDsl(
        'count(window(EVENT { $.name eq "purchase" }, @range.start, [0ms, 100ms])) eq 3',
        analyticsFilterRegistry,
      ),
      dataset,
      {
        scope: "session",
        candidateRange: { startMs: 0, endExclusiveMs: 100 },
        reportingTimeZone: "UTC",
        capturedAtMs: 80,
      },
    );
    expect(literalAnchor.matchingScopeEntityIds).toEqual(
      new Set(["session-a"]),
    );

    expect(
      evaluate(
        'count(window(EVENT, first(EVENT { $.name eq "missing" }), [0ms, 10ms])) eq 0',
        "visitor",
      ).matchingScopeEntityIds,
    ).toEqual(new Set(["u-a", "u-b"]));
    expect(
      evaluate(
        'sub(avg(EVENT -> payload("/missing")), count(EVENT)) isNull',
        "visitor",
      ).matchingScopeEntityIds,
    ).toEqual(new Set(["u-a", "u-b"]));
  });

  it("checks without only between sequence endpoints", () => {
    const result = evaluate(
      'VISITOR { SESSION { without(sequence([EVENT { $.name eq "signup" }, EVENT { $.name eq "purchase" }]), EVENT { $.name eq "cancellation" }) exists } exists } exists',
    );
    expect(result.matchingScopeEntityIds).toEqual(new Set(["u-a", "u-b"]));
  });

  it("excludes a behavior only when it occurs between sequence endpoints", () => {
    const dataset: FilterEvaluationDataset = {
      pages: [],
      events: [
        event("signup-a", "signup", 10, "s-a", "u-a"),
        event("cancel-a", "cancellation", 20, "s-a", "u-a"),
        event("purchase-a", "purchase", 30, "s-a", "u-a"),
        event("signup-b", "signup", 10, "s-b", "u-b"),
        event("purchase-b", "purchase", 30, "s-b", "u-b"),
      ],
      coverageRange: { startMs: 0, endExclusiveMs: 100 },
    };
    const result = evaluateFilterDocument(
      parseFilterDsl(
        'VISITOR { SESSION { without(sequence([EVENT { $.name eq "signup" }, EVENT { $.name eq "purchase" }]), EVENT { $.name eq "cancellation" }) exists } exists } exists',
        analyticsFilterRegistry,
      ),
      dataset,
      {
        scope: "visitor",
        candidateRange: { startMs: 0, endExclusiveMs: 100 },
        reportingTimeZone: "UTC",
        capturedAtMs: 80,
      },
    );
    expect(result.matchingScopeEntityIds).toEqual(new Set(["u-b"]));
  });

  it("rejects relation search work beyond the shared execution budget", () => {
    expect(() =>
      evaluateFilterDocument(
        parseFilterDsl(
          'sequence([EVENT { $.name eq "signup" }, EVENT { $.name eq "purchase" }]) exists',
          analyticsFilterRegistry,
        ),
        fixture,
        {
          scope: "visitor",
          candidateRange: { startMs: 0, endExclusiveMs: 100 },
          reportingTimeZone: "UTC",
          capturedAtMs: 80,
          maxSequenceWork: 1,
        },
      ),
    ).toThrow("filter_sequence_work_limit_exceeded");
  });

  it("rejects a read range outside the declared source coverage", () => {
    expect(() =>
      evaluateFilterDocument(
        parseFilterDsl("count(EVENT) gte 1", analyticsFilterRegistry),
        fixture,
        {
          scope: "visitor",
          candidateRange: { startMs: 10, endExclusiveMs: 20 },
          readRange: { startMs: -1, endExclusiveMs: 20 },
          reportingTimeZone: "UTC",
          capturedAtMs: 80,
        },
      ),
    ).toThrow("filter_evaluation_range_unavailable");
  });

  it("rejects Filter time reads outside retained history and short-circuits an empty domain", () => {
    const document = parseFilterDsl(
      "time gte @now-30d",
      analyticsFilterRegistry,
    );
    const base = {
      scope: "visitor" as const,
      candidateRange: { startMs: 0, endExclusiveMs: 100 },
      filterRange: { startMs: -20, endExclusiveMs: -10 },
      readRange: { startMs: -20, endExclusiveMs: -10 },
      reportingTimeZone: "UTC",
      capturedAtMs: 80,
    };

    expect(() => evaluateFilterDocument(document, fixture, base)).toThrow(
      "filter_evaluation_range_unavailable",
    );
    expect(
      evaluateFilterDocument(document, fixture, {
        ...base,
        filterRangeEmpty: true,
      }).matchingScopeEntityIds,
    ).toEqual(new Set());
  });

  it("counts read and candidate activities against the activity work limit", () => {
    expect(() =>
      evaluateFilterDocument(
        parseFilterDsl("count(EVENT) gte 1", analyticsFilterRegistry),
        fixture,
        {
          scope: "visitor",
          candidateRange: { startMs: 0, endExclusiveMs: 15 },
          filterRange: { startMs: 0, endExclusiveMs: 100 },
          readRange: { startMs: 0, endExclusiveMs: 100 },
          reportingTimeZone: "UTC",
          capturedAtMs: 80,
          maxActivities: 3,
        },
      ),
    ).toThrow("filter_activity_limit_exceeded");
  });

  it("rejects invalid ranges and activity volumes before evaluating", () => {
    const document = parseFilterDsl(
      "count(EVENT) gte 1",
      analyticsFilterRegistry,
    );
    expect(() =>
      evaluateFilterDocument(document, fixture, {
        scope: "visitor",
        candidateRange: { startMs: 10, endExclusiveMs: 10 },
        reportingTimeZone: "UTC",
        capturedAtMs: 80,
      }),
    ).toThrow("invalid_read_range");
    expect(() =>
      evaluateFilterDocument(document, fixture, {
        scope: "visitor",
        candidateRange: { startMs: 0, endExclusiveMs: 100 },
        reportingTimeZone: "UTC",
        capturedAtMs: 80,
        maxActivities: 1,
      }),
    ).toThrow("filter_activity_limit_exceeded");
  });

  it("matches an identityless Event only against its own tagged key and source", () => {
    const standalone = (
      id: string,
      key: string,
      source: string,
    ): FilterEvaluationEntity => ({
      kind: "event",
      id,
      time: 10,
      fields: { "event.key": key, "event.source": source },
    });
    const result = evaluateFilterDocument(
      parseFilterDsl(
        'EVENT { $.key eq "custom:score" AND $.source eq "server" } exists',
        analyticsFilterRegistry,
      ),
      {
        pages: [],
        events: [
          standalone("score-server", "custom:score", "server"),
          standalone("score-browser", "custom:score", "browser"),
          standalone("other-server", "custom:other", "server"),
        ],
        coverageRange: { startMs: 0, endExclusiveMs: 20 },
      },
      {
        scope: "event",
        candidateRange: { startMs: 0, endExclusiveMs: 20 },
        reportingTimeZone: "UTC",
        capturedAtMs: 19,
      },
    );
    expect(result.matchingEventIds).toEqual(new Set(["score-server"]));
    expect(result.matchingVisitIds).toEqual(new Set());
  });

  it("rejects malformed explicit time and budgets the union of disjoint read and output activities", () => {
    const document = parseFilterDsl(
      "count(EVENT) gte 1",
      analyticsFilterRegistry,
    );
    const options = {
      scope: "event" as const,
      candidateRange: { startMs: 25, endExclusiveMs: 28 },
      readRange: { startMs: 0, endExclusiveMs: 6 },
      reportingTimeZone: "UTC",
      capturedAtMs: 99,
    };
    expect(() =>
      evaluateFilterDocument(document, fixture, {
        ...options,
        filterRange: { startMs: 4, endExclusiveMs: 2 },
      }),
    ).toThrow("invalid_filter_range");
    // One historical record fits independently; adding two output candidates does not.
    expect(() =>
      evaluateFilterDocument(document, fixture, {
        ...options,
        maxActivities: 2,
      }),
    ).toThrow("filter_activity_limit_exceeded");
  });

  it("enforces the relation match-count limit", () => {
    expect(() =>
      evaluateFilterDocument(
        parseFilterDsl(
          'sequence([EVENT { $.name eq "signup" }, EVENT { $.name eq "purchase" }]) exists',
          analyticsFilterRegistry,
        ),
        fixture,
        {
          scope: "visitor",
          candidateRange: { startMs: 0, endExclusiveMs: 100 },
          reportingTimeZone: "UTC",
          capturedAtMs: 80,
          maxSequenceMatches: 1,
        },
      ),
    ).toThrow("filter_sequence_match_limit_exceeded");
  });

  it("evaluates '*' array wildcards, literal '*' object keys, and negated operators with D1/Demo parity", () => {
    const dataset: FilterEvaluationDataset = {
      pages: [page("v1", 10, "s1", "u1", "/shop")],
      coverageRange: { startMs: 0, endExclusiveMs: 100 },
      events: [
        event("e-ab", "purchase", 20, "s1", "u1", {
          "*": "literal-star",
          items: [
            { sku: "A", qty: 1, "*": "asterisk-key" },
            { sku: "B", qty: 4 },
          ],
          orders: [{ items: [{ sku: "C" }, { sku: "D" }] }],
        }),
        event("e-xy", "purchase", 30, "s1", "u1", {
          items: [
            { sku: "X", qty: 2 },
            { sku: "Y", qty: 5 },
          ],
        }),
        event("e-a-only", "purchase", 40, "s1", "u1", {
          items: [{ sku: "A", qty: 3 }],
        }),
        event("e-empty", "purchase", 50, "s1", "u1", {
          items: [],
        }),
      ],
    };
    const matchIds = (dsl: string) =>
      [
        ...evaluateFilterDocument(
          parseFilterDsl(dsl, analyticsFilterRegistry),
          dataset,
          {
            scope: "event",
            candidateRange: { startMs: 0, endExclusiveMs: 100 },
            reportingTimeZone: "UTC",
            capturedAtMs: 90,
          },
        ).matchingEventIds,
      ].sort();

    expect(matchIds('event.payload("/items/*/sku") exists')).toEqual([
      "e-a-only",
      "e-ab",
      "e-xy",
    ]);
    expect(matchIds('event.payload("/items/*/sku") notExists')).toEqual([
      "e-empty",
    ]);
    expect(matchIds('event.payload("/items/*/sku") eq "B"')).toEqual(["e-ab"]);
    expect(matchIds('event.payload("/items/*/qty") gte 4')).toEqual([
      "e-ab",
      "e-xy",
    ]);
    expect(matchIds('event.payload("/orders/*/items/*/sku") eq "D"')).toEqual([
      "e-ab",
    ]);
    expect(matchIds('event.payload("/*") eq "literal-star"')).toEqual(["e-ab"]);
    expect(matchIds('event.payload("/*") eq "A"')).toEqual([]);
    expect(matchIds('event.payload("/items/0/*") eq "asterisk-key"')).toEqual([
      "e-ab",
    ]);
    expect(matchIds('event.payload("/items/01/sku") exists')).toEqual([]);
    expect(matchIds('event.payload("/items/*/sku") neq "A"')).toEqual([
      "e-ab",
      "e-xy",
    ]);
    expect(matchIds('event.payload("/items/*/sku") notIn ["A", "B"]')).toEqual([
      "e-xy",
    ]);
    expect(matchIds('event.payload("/items/*/sku") notIn ["A"]')).toEqual([
      "e-ab",
      "e-xy",
    ]);
    expect(matchIds('NOT (event.payload("/items/*/sku") eq "A")')).toEqual([
      "e-empty",
      "e-xy",
    ]);
  });

  it("aligns JSON container and null leaf operator semantics with D1 while preserving ordinary fields", () => {
    const dataset: FilterEvaluationDataset = {
      pages: [page("v1", 10, "s1", "u1", "/shop")],
      coverageRange: { startMs: 0, endExclusiveMs: 100 },
      events: [
        event("e-arr-empty", "cart", 15, "s1", "u1", {
          items: [{ sku: [] }],
        }),
        event("e-arr-nonempty", "cart", 20, "s1", "u1", {
          items: [{ sku: [1] }],
        }),
        event("e-obj-empty", "cart", 25, "s1", "u1", {
          items: [{ sku: {} }],
        }),
        event("e-obj-nonempty", "cart", 30, "s1", "u1", {
          items: [{ sku: { q: 1 } }],
        }),
        event("e-null", "cart", 35, "s1", "u1", {
          items: [{ sku: null }],
        }),
        event("e-empty-str", "cart", 40, "s1", "u1", {
          items: [{ sku: "" }],
        }),
        event("e-str-a", "cart", 45, "s1", "u1", {
          items: [{ sku: "A" }],
        }),
        event("e-num", "cart", 50, "s1", "u1", {
          items: [{ sku: 1 }],
        }),
        event("e-missing", "cart", 55, "s1", "u1", {
          items: [{ other: 1 }],
        }),
      ],
    };
    const matchIds = (dsl: string) =>
      [
        ...evaluateFilterDocument(
          parseFilterDsl(dsl, analyticsFilterRegistry),
          dataset,
          {
            scope: "event",
            candidateRange: { startMs: 0, endExclusiveMs: 100 },
            reportingTimeZone: "UTC",
            capturedAtMs: 90,
          },
        ).matchingEventIds,
      ].sort();

    // Terminal [], {}, {q:1}, null all exist; only missing path satisfies notExists.
    expect(matchIds('event.payload("/items/*/sku") exists')).toEqual([
      "e-arr-empty",
      "e-arr-nonempty",
      "e-empty-str",
      "e-null",
      "e-num",
      "e-obj-empty",
      "e-obj-nonempty",
      "e-str-a",
    ]);
    expect(matchIds('event.payload("/items/*/sku") notExists')).toEqual([
      "e-missing",
    ]);
    // isEmpty matches "", [], {}; notEmpty matches all other present nodes (including null, scalars, non-empty containers).
    expect(matchIds('event.payload("/items/*/sku") isEmpty')).toEqual([
      "e-arr-empty",
      "e-empty-str",
      "e-obj-empty",
    ]);
    expect(matchIds('event.payload("/items/*/sku") notEmpty')).toEqual([
      "e-arr-nonempty",
      "e-null",
      "e-num",
      "e-obj-nonempty",
      "e-str-a",
    ]);
    // neq "A" matches only non-null scalars != "A" (including different scalar types like 1), excluding null and containers.
    expect(matchIds('event.payload("/items/*/sku") neq "A"')).toEqual([
      "e-empty-str",
      "e-num",
    ]);
    // Typed scalar membership: null participates in in/notIn; containers are excluded from both.
    expect(matchIds('event.payload("/items/*/sku") in [null, "A"]')).toEqual([
      "e-null",
      "e-str-a",
    ]);
    expect(matchIds('event.payload("/items/*/sku") notIn ["A"]')).toEqual([
      "e-empty-str",
      "e-null",
      "e-num",
    ]);
    expect(matchIds('event.payload("/items/*/sku") notIn [null, "A"]')).toEqual(
      ["e-empty-str", "e-num"],
    );
    // Ordinary collection emptiness semantics remain unchanged.
    const emptySelector = evaluateFilterDocument(
      parseFilterDsl(
        'EVENT { $.name eq "never" } exists',
        analyticsFilterRegistry,
      ),
      dataset,
      {
        scope: "session",
        candidateRange: { startMs: 0, endExclusiveMs: 100 },
        reportingTimeZone: "UTC",
        capturedAtMs: 90,
      },
    );
    expect(emptySelector.matchingScopeEntityIds).toEqual(new Set());
  });

  it("normalizes elapsed-duration operands in payload comparisons without treating raw payload objects as durations", () => {
    const dataset: FilterEvaluationDataset = {
      pages: [
        page("p-num", 10, "s-num", "u-num"),
        page("p-spoof", 20, "s-spoof", "u-spoof"),
      ],
      events: [
        event("e-num", "perf", 10, "s-num", "u-num", { n: 10 }),
        event("e-spoof", "perf", 20, "s-spoof", "u-spoof", {
          n: { kind: "duration-value", milliseconds: 10 },
        }),
      ],
      coverageRange: { startMs: 0, endExclusiveMs: 100 },
    };
    const matchSessions = (dsl: string) =>
      [
        ...evaluateFilterDocument(
          parseFilterDsl(dsl, analyticsFilterRegistry),
          dataset,
          {
            scope: "session",
            candidateRange: { startMs: 0, endExclusiveMs: 100 },
            reportingTimeZone: "UTC",
            capturedAtMs: 90,
          },
        ).matchingScopeEntityIds,
      ].sort();

    // Numeric payload n=10 matches elapsed-duration operands in gt/gte/eq/neq/between.
    // Raw payload object { kind: "duration-value", milliseconds: 10 } must NEVER be treated as a duration.
    expect(matchSessions('EVENT { $.payload("/n") gt 5ms } exists')).toEqual([
      "s-num",
    ]);
    expect(matchSessions('EVENT { $.payload("/n") gte 10ms } exists')).toEqual([
      "s-num",
    ]);
    expect(matchSessions('EVENT { $.payload("/n") lt 5ms } exists')).toEqual(
      [],
    );
    expect(matchSessions('EVENT { $.payload("/n") eq 10ms } exists')).toEqual([
      "s-num",
    ]);
    expect(matchSessions('EVENT { $.payload("/n") neq 5ms } exists')).toEqual([
      "s-num",
    ]);
    expect(
      matchSessions('EVENT { $.payload("/n") between [5ms, 15ms] } exists'),
    ).toEqual(["s-num"]);
    expect(
      matchSessions('EVENT { $.payload("/n") between [11ms, 15ms] } exists'),
    ).toEqual([]);
    // Both payloads still exist as JSON nodes.
    expect(matchSessions('EVENT { $.payload("/n") exists } exists')).toEqual([
      "s-num",
      "s-spoof",
    ]);
  });
});
