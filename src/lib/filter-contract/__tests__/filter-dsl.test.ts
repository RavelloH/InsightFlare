import { describe, expect, it } from "vitest";

import {
  analyticsFilterRegistry,
  analyzeFilterDocument,
  type CanonicalJsonPath,
  FILTER_DSL_EXAMPLES,
  FILTER_DSL_MAX_LENGTH,
  FILTER_DSL_OPERATOR_IDS,
  FILTER_DSL_SYNTAX,
  FILTER_DSL_VERSION,
  FilterDslParseError,
  type FilterFieldDefinition,
  type FilterFieldId,
  type FilterFieldRegistry,
  type FilterTargetExpression,
  FilterValidationError,
  formatFilterDsl,
  formatFilterTargetExpression,
  parseFilterDsl,
} from "@/lib/filter-contract";

function parseError(source: string): FilterDslParseError {
  try {
    parseFilterDsl(source, analyticsFilterRegistry);
  } catch (error) {
    if (error instanceof FilterDslParseError) return error;
    throw error;
  }
  throw new Error("Expected parseFilterDsl to fail.");
}

describe("filter DSL v1", () => {
  it("publishes self-consistent syntax help for API discovery", () => {
    expect(FILTER_DSL_VERSION).toBe(1);
    expect(FILTER_DSL_MAX_LENGTH).toBe(65_536);
    expect(FILTER_DSL_OPERATOR_IDS).toContain("startsWith");
    expect(FILTER_DSL_SYNTAX.condition).toBe(
      "<target-expression> <operator> <condition-value>",
    );
    for (const example of FILTER_DSL_EXAMPLES) {
      expect(parseFilterDsl(example, analyticsFilterRegistry).version).toBe(1);
    }
  });

  it("reports precise errors for malformed current-member and context syntax", () => {
    for (const [source, code] of [
      ["$.time exists", "invalid_member"],
      ["$.payload(1) exists", "expected_payload_path"],
      ['$.payload("/id" exists', "missing_payload_parenthesis"],
      ["$gap(foo, 2) exists", "invalid_sequence_gap"],
      ["$gap(1 2) exists", "invalid_sequence_gap"],
      ['$same($.name eq "x"', "invalid_context_intrinsic_arguments"],
      ["time(EVENT", "invalid_occurrence_time_arguments"],
    ] as const) {
      expect(parseError(source), source).toMatchObject({ code });
    }
  });

  it("exposes version 1 and round-trips the dashboard expression syntax", () => {
    const source =
      'page.path eq "/pricing" AND (referrer.domain eq "google.com" OR NOT client.deviceType in ["Mobile", "Tablet"])';
    const document = parseFilterDsl(source, analyticsFilterRegistry);

    expect(FILTER_DSL_VERSION).toBe(1);
    expect(document.version).toBe(1);
    expect(formatFilterDsl(document)).toBe(
      'page.path eq "/pricing" AND (referrer.domain eq "google.com" OR NOT client.deviceType in ["Mobile", "Tablet"])',
    );
    expect(
      parseFilterDsl(formatFilterDsl(document), analyticsFilterRegistry),
    ).toEqual(document);
  });

  it("keeps fields, entity collections, current members, and projections distinct", () => {
    const registeredField = parseFilterDsl(
      'page.path eq "/docs"',
      analyticsFilterRegistry,
    );
    expect(registeredField.root).toMatchObject({
      kind: "condition",
      target: { kind: "field", field: "page.path" },
    });

    expect(
      parseFilterDsl("PAGE exists", analyticsFilterRegistry).root,
    ).toMatchObject({
      kind: "condition",
      target: { kind: "entity-root", entity: "page" },
    });
    expect(
      parseFilterDsl("count(EVENT) gte 3", analyticsFilterRegistry).root,
    ).toMatchObject({
      kind: "condition",
      target: {
        kind: "reducer",
        input: { kind: "entity-root", entity: "event" },
      },
    });

    const selected = parseFilterDsl(
      'PAGE { $.path startsWith "/docs" } exists',
      analyticsFilterRegistry,
    );
    expect(selected.root).toMatchObject({
      kind: "condition",
      target: {
        kind: "selector",
        collection: { kind: "entity-root", entity: "page" },
        predicate: {
          kind: "condition",
          target: {
            kind: "member",
            object: { kind: "context-root", context: "current" },
            member: "path",
          },
        },
      },
    });

    expect(
      formatFilterDsl(
        parseFilterDsl(
          'sum(EVENT { $.name eq "purchase" } -> payload("/amount")) gt 1000',
          analyticsFilterRegistry,
        ),
      ),
    ).toBe('sum(EVENT { $.name eq "purchase" } -> payload("/amount")) gt 1000');
    expect(
      formatFilterDsl(
        parseFilterDsl('first(PAGE).path eq "/docs"', analyticsFilterRegistry),
      ),
    ).toBe('first(PAGE).path eq "/docs"');

    for (const source of [
      "page exists",
      "Page exists",
      'PAGE.path eq "/docs"',
      'PAGE { page.path eq "/docs" } exists',
      'PAGE { event.name eq "purchase" } exists',
      'sum(event.payload("/amount")) gt 1000',
      'EVENT { $.name eq "purchase" }.payload("/amount") exists',
    ]) {
      expect(
        () => parseFilterDsl(source, analyticsFilterRegistry),
        source,
      ).toThrow();
    }
  });

  it("parses collection projections without requiring whitespace around the arrow", () => {
    for (const source of [
      "PAGE -> path exists",
      "PAGE->path exists",
      "PAGE\n->\npath exists",
    ]) {
      expect(
        formatFilterDsl(parseFilterDsl(source, analyticsFilterRegistry)),
      ).toBe("PAGE -> path exists");
    }
  });

  it("rejects scalar comparisons against projected collections", () => {
    for (const source of [
      'PAGE -> path eq "/docs"',
      'PAGE -> path neq "/docs"',
      'PAGE -> path gt "/docs"',
      'PAGE -> path gte "/docs"',
    ]) {
      expect(
        () => parseFilterDsl(source, analyticsFilterRegistry),
        source,
      ).toThrow(expect.objectContaining({ code: "condition_type_mismatch" }));
    }
  });

  it("round-trips Core selectors, reducers, projections, and relative time", () => {
    const source =
      'count(EVENT { $.name eq "purchase" AND $.payload("/plan") eq "pro" }) gte 2 AND time gte @now-14d';
    const document = parseFilterDsl(source, analyticsFilterRegistry);
    analyzeFilterDocument(document, analyticsFilterRegistry);
    const formatted = formatFilterDsl(document);

    expect(document.version).toBe(1);
    expect(formatted).toContain(
      'count(EVENT { $.name eq "purchase" AND $.payload("/plan") eq "pro" }) gte 2',
    );
    expect(formatted).toContain("time gte @now-14d");
    expect(parseFilterDsl(formatted, analyticsFilterRegistry)).toEqual(
      document,
    );
  });

  it("round-trips duration and request-clock between ranges", () => {
    for (const source of [
      "time between [@now-30d, @now]",
      "countDistinct(bucket(PAGE, 1d)) gte 10",
    ]) {
      const document = parseFilterDsl(source, analyticsFilterRegistry);
      analyzeFilterDocument(document, analyticsFilterRegistry);
      const formatted = formatFilterDsl(document);
      expect(parseFilterDsl(formatted, analyticsFilterRegistry)).toEqual(
        document,
      );
    }
    expect(() =>
      parseFilterDsl("time in [@now, 7d]", analyticsFilterRegistry),
    ).toThrow();
  });

  it("round-trips windows, periods, and ordered Relation steps", () => {
    const source =
      'window(EVENT { $.name eq "refund" }, first(EVENT { $.name eq "purchase" }), [0d, 7d]) notExists AND sequence([EVENT { $.name eq "signup" }, EVENT { $.name eq "purchase" }]) { $span lte 30d } exists AND periods(EVENT, 1w) { count($items) gte 3 } exists';
    const document = parseFilterDsl(source, analyticsFilterRegistry);
    analyzeFilterDocument(document, analyticsFilterRegistry);
    const formatted = formatFilterDsl(document);

    expect(formatted).toContain("[0d, 7d]");
    expect(formatted).toContain(
      'sequence([EVENT { $.name eq "signup" }, EVENT { $.name eq "purchase" }])',
    );
    expect(formatted).toContain("$span lte 30d");
    expect(formatted).toContain("count($items) gte 3");
    expect(parseFilterDsl(formatted, analyticsFilterRegistry)).toEqual(
      document,
    );
  });

  it("round-trips contextual intrinsics and occurrence timestamps", () => {
    const sources = [
      "time(first(EVENT)) gte @now-14d",
      "time(last(PAGE)) between [@now-30d, @now]",
      'time(nth(EVENT { $.name eq "insight_saved" }, 3)) gte @now-30d',
      'sequence([EVENT { $.name eq "signup" }, EVENT { $.name eq "project_created" }, EVENT { $.name eq "purchase" }]) { $span lte 14d AND $gap(1, 2) lte 1d AND $gap(2, 3) lte 7d AND $same($.payload("/productId")) } exists',
      "periods(EVENT, 1w) { count($items) gte 3 } exists",
      'sequence([EVENT { $.name eq "signup" }, EVENT { $.name eq "purchase" }]) { $span lte 30d AND count(periods(EVENT, 1w) { count($items) gte 3 }) gte 1 } exists',
    ];
    for (const source of sources) {
      const document = parseFilterDsl(source, analyticsFilterRegistry);
      const formatted = formatFilterDsl(document);
      expect(parseFilterDsl(formatted, analyticsFilterRegistry)).toEqual(
        document,
      );
      expect(formatted).not.toMatch(/sequence\.span|period\.items/u);
    }
  });

  it("rejects unknown or out-of-scope context intrinsics and invalid time targets", () => {
    const invalid: readonly [string, string][] = [
      ["$foo eq 1", "unknown_context_intrinsic"],
      ["$x eq 1", "unknown_context_intrinsic"],
      ["$span lte 7d", "context_intrinsic_outside_sequence"],
      ["count($items) gte 1", "context_intrinsic_outside_period"],
      ['$same($.payload("/id"))', "context_intrinsic_outside_sequence"],
      ["time(EVENT) exists", "occurrence_time_type_mismatch"],
      ["time(PAGE) exists", "occurrence_time_type_mismatch"],
      ["time(SESSION) exists", "occurrence_time_type_mismatch"],
      ["time(VISITOR) exists", "occurrence_time_type_mismatch"],
      ["time(first(SESSION)) exists", "occurrence_time_type_mismatch"],
      ["time(first(VISITOR)) exists", "occurrence_time_type_mismatch"],
      ["EVENT { time gte @now-7d } exists", "invalid_time_scope"],
      ["NOT time gte @now-7d", "invalid_time_scope"],
      ["time gte @now-7d OR event.name exists", "invalid_time_scope"],
      [
        'sequence([EVENT, PAGE]) { $same($.payload("/id")) } exists',
        "same_value_entity_mismatch",
      ],
    ];
    for (const [source, code] of invalid)
      expect(
        () => parseFilterDsl(source, analyticsFilterRegistry),
        source,
      ).toThrow(expect.objectContaining({ code }));

    for (const source of [
      "sequence([EVENT, EVENT, EVENT]) { $gap(0, 1) lte 1d } exists",
      "sequence([EVENT, EVENT, EVENT]) { $gap(2, 2) lte 1d } exists",
      "sequence([EVENT, EVENT, EVENT]) { $gap(3, 1) lte 1d } exists",
      "sequence([EVENT, EVENT, EVENT]) { $gap(1, 4) lte 1d } exists",
      "sequence([EVENT, EVENT, EVENT]) { $gap(1, 1.5) lte 1d } exists",
      "sequence([EVENT, EVENT, EVENT]) { $gap(1, count(EVENT)) lte 1d } exists",
    ])
      expect(
        () => parseFilterDsl(source, analyticsFilterRegistry),
        source,
      ).toThrow(expect.objectContaining({ code: "invalid_sequence_gap" }));
  });

  it("supports every v1 operator spelling, typed values, precedence, and payload targets", () => {
    const numberRegistry: FilterFieldRegistry = new Map<
      string,
      FilterFieldDefinition
    >([
      [
        "metric.number",
        {
          id: "metric.number",
          valueKind: "number",
          operators: new Set([
            "eq",
            "neq",
            "in",
            "notIn",
            "gt",
            "gte",
            "lt",
            "lte",
            "between",
            "exists",
            "notExists",
            "isNull",
            "notNull",
          ]),
          audiences: new Set(["private-dashboard"]),
        },
      ],
      ["event.payload", analyticsFilterRegistry.get("event.payload")!],
    ]);
    const expressions = [
      "metric.number eq 1",
      "metric.number neq 1",
      "metric.number in [1, 2]",
      "metric.number notIn [1, 2]",
      "metric.number gt 1",
      "metric.number gte 1",
      "metric.number lt 2",
      "metric.number lte 2",
      "metric.number between [1, 2]",
      "metric.number exists",
      "metric.number notExists",
      "metric.number isNull",
      "metric.number notNull",
      'event.payload("/metadata/enabled") eq true',
      'event.payload("/metadata/value") isNull',
      'page.path contains "docs"',
      'page.path startsWith "/docs"',
      'page.path endsWith "guide"',
      "page.path isEmpty",
      "page.path notEmpty",
    ];

    for (const source of expressions) {
      const registry =
        source.startsWith("metric") || source.startsWith("event")
          ? numberRegistry
          : analyticsFilterRegistry;
      const document = parseFilterDsl(source, registry);
      expect(formatFilterDsl(document)).toBe(source);
    }

    const precedence = parseFilterDsl(
      'NOT page.path eq "private" AND page.path eq "docs" OR page.path eq "public"',
      analyticsFilterRegistry,
    );
    expect(precedence.root?.kind).toBe("or");
    expect(formatFilterDsl(precedence)).toBe(
      'NOT page.path eq "private" AND page.path eq "docs" OR page.path eq "public"',
    );
  });

  it("retains explicit boolean groups and empty documents", () => {
    const document = parseFilterDsl(
      'AND(page.path eq "/pricing")',
      analyticsFilterRegistry,
    );
    expect(formatFilterDsl(document)).toBe('AND(page.path eq "/pricing")');
    expect(
      formatFilterDsl(parseFilterDsl("   ", analyticsFilterRegistry)),
    ).toBe("");
  });

  it("reports syntax failures with stable codes and source offsets", () => {
    const cases: readonly [string, string, number, number][] = [
      ["page.path eq", "expected_value", "page.path eq".length, 0],
      [
        'page.path unexpected "value"',
        "unknown_operator",
        'page.path unexpected "value"'.indexOf("unexpected"),
        "unexpected".length,
      ],
      [
        "event.payload(1) eq 1",
        "expected_payload_path",
        "event.payload(1) eq 1".indexOf("1"),
        1,
      ],
      [
        'event.payload("/score" eq 1',
        "missing_payload_parenthesis",
        'event.payload("/score" eq 1'.indexOf("eq"),
        2,
      ],
      [
        'page.path eq ["value"',
        "missing_list_bracket",
        'page.path eq ["value"'.length,
        0,
      ],
      ["page.path eq @", "invalid_token", 13, 1],
      ['page.path eq "unterminated', "unterminated_string", 13, 13],
      [
        'page.path eq "/" AND (client.browser eq "Chrome"',
        "missing_closing_parenthesis",
        'page.path eq "/" AND (client.browser eq "Chrome"'.length,
        0,
      ],
    ];

    for (const [source, code, offset, length] of cases) {
      const error = parseError(source);
      expect(error.code).toBe(code);
      expect(error.offset).toBe(offset);
      expect(error.length).toBe(length);
      expect(error.source).toBe(source);
      expect(error.message).toContain(code);
    }
  });

  it("wraps unified registry validation with the offending source location", () => {
    const invalidBoolean = parseError("page.path eq false");
    expect(invalidBoolean.code).toBe("invalid_string");
    expect(invalidBoolean.offset).toBe("page.path eq ".length);
    expect(invalidBoolean.message).toContain("Expected a string");
    expect(invalidBoolean.cause).toBeInstanceOf(FilterValidationError);

    const invalidTarget = parseError(
      'event.payload("/metadata//value") exists',
    );
    expect(invalidTarget.code).toBe("invalid_json_path");
    expect(invalidTarget.offset).toBe(
      'event.payload("/metadata//value") exists'.indexOf('"/metadata'),
    );

    const unknownField = parseError('missing.field eq "value"');
    expect(unknownField.code).toBe("unknown_field");
    expect(unknownField.offset).toBe(0);
    expect(unknownField.cause).toBeInstanceOf(FilterValidationError);

    const disallowedOperator = parseError('session.entryPath contains "/docs"');
    expect(disallowedOperator.code).toBe("operator_not_allowed");
    expect(disallowedOperator.offset).toBe(
      'session.entryPath contains "/docs"'.indexOf("contains"),
    );

    const invalidNull = parseError("page.path eq null");
    expect(invalidNull.code).toBe("null_requires_unary_operator");
    expect(invalidNull.offset).toBe("page.path eq ".length);
  });

  it("exposes the expected token and original source for syntax errors", () => {
    const source = "page.path eq";
    const error = parseError(source);

    expect(error).toMatchObject({
      code: "expected_value",
      offset: source.length,
      length: 0,
      expected: "a JSON scalar value, with text in double quotes",
      source,
    });
    expect(error.message).toContain(
      "Expected a JSON string, number, boolean, or null value.",
    );
  });

  it("covers parser boundaries and preserves complete error details", () => {
    const cases: readonly [string, string, string][] = [
      [
        "page.path",
        "expected_identifier",
        "Expected a filter field or operator identifier.",
      ],
      [
        'AND(page.path eq "/pricing"',
        "missing_closing_parenthesis",
        "Missing closing parenthesis for boolean group.",
      ],
      [
        'page.path eq "value" "extra"',
        "unexpected_token",
        "Unexpected token after the filter expression.",
      ],
      [
        "page.path eq 1e999",
        "invalid_number",
        "JSON number is outside the supported finite range.",
      ],
      [
        'page.path eq ["one", "two"]',
        "invalid_scalar",
        "Scalar operators require one scalar value.",
      ],
      [
        'event.payload eq "value"',
        "invalid_target",
        "event.payload requires an event-payload target with a JSON pointer path.",
      ],
    ];

    for (const [source, code, message] of cases) {
      const error = parseError(source);
      expect(error.code).toBe(code);
      expect(error.message).toContain(message);
      expect(error.source).toBe(source);
      expect(error.message).toContain(`at offset ${error.offset}`);
    }
  });

  it("reports validation locations through negation, groups, lists, and ranges", () => {
    const numberRegistry: FilterFieldRegistry = new Map([
      [
        "metric.number",
        {
          id: "metric.number",
          valueKind: "number",
          operators: new Set(["in", "between"]),
          audiences: new Set(["private-dashboard"]),
        },
      ],
    ]);

    const negated = parseError("NOT page.path eq false");
    expect(negated.code).toBe("invalid_string");
    expect(negated.offset).toBe("NOT page.path eq ".length);

    const grouped = parseError('page.path eq "/ok" AND page.path eq false');
    expect(grouped.code).toBe("invalid_string");
    expect(grouped.offset).toBe('page.path eq "/ok" AND page.path eq '.length);

    const invalidList = (() => {
      try {
        parseFilterDsl('metric.number in ["not-a-number"]', numberRegistry);
      } catch (error) {
        if (error instanceof FilterDslParseError) return error;
        throw error;
      }
      throw new Error("Expected parseFilterDsl to fail.");
    })();
    expect(invalidList.code).toBe("invalid_number");
    expect(invalidList.offset).toBe(
      'metric.number in ["not-a-number"]'.indexOf('"not-a-number"'),
    );

    for (const [source, code, message] of [
      [
        "metric.number between [1]",
        "invalid_range",
        "Between requires exactly two values.",
      ],
      [
        "metric.number between [2, 1]",
        "reversed_range",
        "Between endpoints must be ordered from lower to upper.",
      ],
    ] as const) {
      const error = (() => {
        try {
          parseFilterDsl(source, numberRegistry);
        } catch (caught) {
          if (caught instanceof FilterDslParseError) return caught;
          throw caught;
        }
        throw new Error("Expected parseFilterDsl to fail.");
      })();
      expect(error.code).toBe(code);
      expect(error.message).toContain(message);
    }
  });

  it("covers alternate groups, JSON scalar ranges, and invalid literals", () => {
    const grouped = parseFilterDsl(
      'OR(page.path eq "/a" OR page.path eq "/b")',
      analyticsFilterRegistry,
    );
    expect(formatFilterDsl(grouped)).toBe(
      'OR(page.path eq "/a" OR page.path eq "/b")',
    );

    const nestedNot = parseFilterDsl(
      "NOT NOT page.path exists",
      analyticsFilterRegistry,
    );
    expect(formatFilterDsl(nestedNot)).toBe("NOT NOT page.path exists");

    const payload = parseFilterDsl(
      'event.payload("/metadata/value") eq "ready"',
      analyticsFilterRegistry,
    );
    expect(formatFilterDsl(payload)).toBe(
      'event.payload("/metadata/value") eq "ready"',
    );

    const mixedPayloadRange = parseError(
      'event.payload("/score") between [1, "2"]',
    );
    expect(mixedPayloadRange.code).toBe("invalid_range");
    expect(mixedPayloadRange.message).toContain(
      "JSON scalar ranges require two values of the same ordered type.",
    );

    const invalidLiteral = parseError('page.path eq "\\uZZZZ"');
    expect(invalidLiteral.code).toBe("invalid_string");
    expect(invalidLiteral.message).toContain("Invalid JSON string literal.");

    const constructed = new FilterDslParseError("Manual error", {
      code: "manual",
      offset: 0,
    });
    expect(constructed.length).toBe(1);
    expect(constructed.message).toContain("at offset 0 (end of input).");
  });

  it("keeps safe source locations for nested validator paths", () => {
    const parseWithValidationPath = (source: string, path: string) => {
      const registry: FilterFieldRegistry = new Map([
        [
          "test.field",
          {
            id: "test.field",
            valueKind: "string",
            operators: new Set(["eq"]),
            audiences: new Set(["private-dashboard"]),
            canonicalize: () => {
              throw new FilterValidationError(
                "synthetic_validation",
                path,
                "Synthetic validation failure.",
              );
            },
          },
        ],
      ]);

      try {
        parseFilterDsl(source, registry);
      } catch (error) {
        if (error instanceof FilterDslParseError) return error;
        throw error;
      }
      throw new Error("Expected parseFilterDsl to fail.");
    };

    const condition = 'test.field eq "value"';
    const group = `AND(${condition})`;
    const cases: readonly [string, string][] = [
      [condition, "not.root"],
      [condition, "root.children"],
      [condition, "root.children[0]"],
      [group, "root.children[99]"],
      [group, "root.target.field"],
      [group, "root.target.path"],
      [group, "root.target"],
      [group, "root.operator"],
      [group, "root.value[0]"],
      [group, "root.children[0].value[99]"],
      [group, "root.field"],
      [group, "root.path"],
      [group, "root.kind"],
      [group, "root.unknown"],
    ];

    for (const [source, path] of cases) {
      const error = parseWithValidationPath(source, path);
      expect(error).toMatchObject({
        code: "synthetic_validation",
        source,
        cause: expect.any(FilterValidationError),
      });
      expect(error.message).toContain("Synthetic validation failure.");
      expect(error.offset).toBeGreaterThanOrEqual(0);
      expect(error.offset).toBeLessThanOrEqual(source.length);
    }
  });

  it("reports malformed function arguments at their syntax boundary", () => {
    const cases: readonly [string, string][] = [
      ["sequence(EVENT)", "expected_sequence_steps"],
      ['sequence([EVENT { $.name eq "signup" }] exists', "invalid_sequence"],
      ["window(PAGE, @now [0d, 1d]) exists", "expected_duration_range"],
      ["window(PAGE, @now, 1d) exists", "expected_duration_range"],
      ["window(PAGE, @now, [0d 1d]) exists", "expected_argument_separator"],
      ["window(PAGE, @now, [0d, 1d] exists", "invalid_window"],
      ['window(PAGE, @now, ["0d", 1d]) exists', "expected_duration"],
      ["bucket(PAGE 1d) exists", "expected_argument_separator"],
      ['bucket(PAGE, "1d") exists', "expected_duration"],
      ["bucket(PAGE, 1d exists", "missing_closing_parenthesis"],
      ["first(PAGE, EVENT) exists", "unexpected_argument"],
      ["add(PAGE) exists", "missing_argument"],
      [
        'adjacent(sequence([EVENT { $.name eq "signup" }, PAGE]), PAGE) exists',
        "unexpected_argument",
      ],
      [
        'without(sequence([EVENT { $.name eq "signup" }, PAGE])) exists',
        "missing_argument",
      ],
      ["unknownFunction(PAGE) exists", "unknown_function"],
    ];

    for (const [source, code] of cases) {
      expect(parseError(source).code, source).toBe(code);
    }
  });

  it("covers selector, projected payload, nth, and temporal syntax boundaries", () => {
    const cases: readonly [string, string][] = [
      ['"not a target" eq "value"', "expected_identifier"],
      ['EVENT { $.name eq "purchase"', "missing_selector_brace"],
      ["EVENT { $.name exists } -> payload(1) exists", "expected_payload_path"],
      [
        'EVENT { $.name eq "purchase" } -> payload("/kind" eq "sale"',
        "missing_payload_parenthesis",
      ],
      ["nth(EVENT, 0) exists", "invalid_index"],
      ["nth(EVENT, 1 exists", "missing_closing_parenthesis"],
      ["count(EVENT exists", "missing_closing_parenthesis"],
      ["window(PAGE @now [0d, 1d]) exists", "expected_argument_separator"],
      ["window(PAGE, @now 1d) exists", "expected_duration_range"],
      ["periods(PAGE, 1d exists", "missing_closing_parenthesis"],
    ];

    for (const [source, code] of cases) {
      expect(parseError(source).code, source).toBe(code);
    }

    const projectedPayload = parseFilterDsl(
      'EVENT { $.name eq "purchase" } -> payload("/kind") exists',
      analyticsFilterRegistry,
    );
    expect(formatFilterDsl(projectedPayload)).toContain(
      '-> payload("/kind") exists',
    );

    const timeField = parseFilterDsl(
      "time gte @now-1d",
      analyticsFilterRegistry,
    );
    expect(formatFilterDsl(timeField)).toBe("time gte @now-1d");
  });

  it("formats every target expression shape, including optional members and offsets", () => {
    const duration = { kind: "duration", amount: 2, unit: "d" } as const;
    const targets: readonly [FilterTargetExpression, string][] = [
      [{ kind: "field", field: "page.path" as FilterFieldId }, "page.path"],
      [
        {
          kind: "event-payload",
          path: "/plan" as CanonicalJsonPath,
        },
        'event.payload("/plan")',
      ],
      [{ kind: "entity-root", entity: "visitor" }, "VISITOR"],
      [{ kind: "context-root", context: "current" }, ""],
      [{ kind: "context-root", context: "sequence" }, "sequence"],
      [
        {
          kind: "member",
          object: { kind: "context-root", context: "current" },
          member: "time",
        },
        "time",
      ],
      [
        {
          kind: "selector",
          collection: { kind: "entity-root", entity: "page" },
          predicate: {
            kind: "condition",
            target: { kind: "field", field: "page.path" as FilterFieldId },
            operator: "exists",
          },
        },
        "PAGE { $.path exists }",
      ],
      [
        {
          kind: "selector",
          collection: { kind: "entity-root", entity: "page" },
          predicate: {
            kind: "condition",
            target: { kind: "field", field: "geo.country" as FilterFieldId },
            operator: "eq",
            value: "US",
          },
        },
        'PAGE { $.geo.country eq "US" }',
      ],
      [
        {
          kind: "selector",
          collection: { kind: "entity-root", entity: "event" },
          predicate: {
            kind: "condition",
            target: {
              kind: "event-payload",
              path: "/amount" as CanonicalJsonPath,
            },
            operator: "exists",
          },
        },
        'EVENT { $.payload("/amount") exists }',
      ],
      [
        {
          kind: "projection",
          collection: { kind: "entity-root", entity: "page" },
          member: "path",
        },
        "PAGE -> path",
      ],
      [
        {
          kind: "reducer",
          reducer: "count",
          input: { kind: "entity-root", entity: "event" },
        },
        "count(EVENT)",
      ],
      [
        {
          kind: "reducer",
          reducer: "nth",
          input: { kind: "entity-root", entity: "event" },
          index: 2,
        },
        "nth(EVENT, 2)",
      ],
      [
        {
          kind: "arithmetic",
          operator: "add",
          left: {
            kind: "reducer",
            reducer: "count",
            input: { kind: "entity-root", entity: "event" },
          },
          right: {
            kind: "reducer",
            reducer: "count",
            input: { kind: "entity-root", entity: "page" },
          },
        },
        "add(count(EVENT), count(PAGE))",
      ],
      [
        {
          kind: "member",
          object: { kind: "context-root", context: "current" },
          member: "geo.country",
        },
        "$.geo.country",
      ],
      [
        {
          kind: "current-payload",
          path: "/productId" as CanonicalJsonPath,
        },
        '$.payload("/productId")',
      ],
      [
        { kind: "context-intrinsic", context: "sequence", intrinsic: "span" },
        "$span",
      ],
      [
        { kind: "context-intrinsic", context: "period", intrinsic: "items" },
        "$items",
      ],
      [
        {
          kind: "member",
          object: { kind: "context-root", context: "sequence" },
          member: "span",
        },
        "$span",
      ],
      [
        {
          kind: "member",
          object: { kind: "context-root", context: "period" },
          member: "items",
        },
        "$items",
      ],
      [
        {
          kind: "context-intrinsic",
          context: "sequence",
          intrinsic: "gap",
          from: 1,
          to: 3,
        },
        "$gap(1, 3)",
      ],
      [
        {
          kind: "context-intrinsic",
          context: "sequence",
          intrinsic: "same",
          input: {
            kind: "member",
            object: { kind: "context-root", context: "current" },
            member: "name",
          },
        },
        "$same($.name)",
      ],
      [duration, "2d"],
      [{ kind: "time-anchor", anchor: "now" }, "@now"],
      [
        { kind: "time-anchor", anchor: "range.start", offset: duration },
        "@range.start+2d",
      ],
      [
        {
          kind: "time-anchor",
          anchor: "range.end",
          offset: { kind: "duration", amount: -2, unit: "d" },
        },
        "@range.end-2d",
      ],
      [
        {
          kind: "bucket",
          input: { kind: "entity-root", entity: "page" },
          interval: duration,
        },
        "bucket(PAGE, 2d)",
      ],
      [
        {
          kind: "window",
          collection: { kind: "entity-root", entity: "event" },
          anchor: { kind: "time-anchor", anchor: "now" },
          startOffset: duration,
          endOffset: { kind: "duration", amount: 5, unit: "d" },
        },
        "window(EVENT, @now, [2d, 5d])",
      ],
      [
        {
          kind: "periods",
          collection: { kind: "entity-root", entity: "page" },
          interval: duration,
        },
        "periods(PAGE, 2d)",
      ],
      [
        { kind: "sequence", steps: [{ kind: "entity-root", entity: "event" }] },
        "sequence([EVENT])",
      ],
      [
        { kind: "adjacent", sequence: { kind: "sequence", steps: [] } },
        "adjacent(sequence([]))",
      ],
      [
        {
          kind: "without",
          sequence: { kind: "sequence", steps: [] },
          excluded: { kind: "entity-root", entity: "page" },
        },
        "without(sequence([]), PAGE)",
      ],
    ];

    for (const [target, formatted] of targets) {
      expect(formatFilterTargetExpression(target)).toBe(formatted);
    }
  });

  it("parses duration targets and leaves registered non-entity fields intact", () => {
    expect(
      parseFilterDsl("1d eq 2d", analyticsFilterRegistry).root,
    ).toMatchObject({
      kind: "condition",
      target: { kind: "duration", amount: 1, unit: "d" },
      value: { kind: "duration", amount: 2, unit: "d" },
    });

    expect(
      parseFilterDsl('utm.source eq "newsletter"', analyticsFilterRegistry)
        .root,
    ).toMatchObject({
      kind: "condition",
      target: { kind: "field", field: "utm.source" },
    });
  });

  it("rethrows unexpected registry errors without converting them to DSL errors", () => {
    const registry: FilterFieldRegistry = new Map([
      [
        "test.field",
        {
          id: "test.field",
          valueKind: "string",
          operators: new Set(["eq"]),
          audiences: new Set(["private-dashboard"]),
          canonicalize: () => {
            throw new Error("unexpected registry failure");
          },
        },
      ],
    ]);

    expect(() => parseFilterDsl('test.field eq "value"', registry)).toThrow(
      "unexpected registry failure",
    );
  });
});
