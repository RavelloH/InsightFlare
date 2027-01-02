// @vitest-environment node
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import {
  assertD1StatementBudget,
  countExpandedD1Selects,
  D1_MAX_EXPANDED_SELECTS,
} from "@/lib/db";
import {
  compileExactJsonPointerPredicate,
  jsonPointerSegments,
} from "@/lib/edge/analytics/providers/d1/internal/filter-json-pointer";
import { compileJsonPointerValue } from "@/lib/edge/analytics/providers/d1/internal/filter-json-pointer-value";
import { expandCustomEventData } from "@/lib/edge/ingest/custom-event-json";
import { analyticsFilterRegistry, parseFilterDsl } from "@/lib/filter-contract";

type SqliteRecord = Record<string, unknown>;

function databaseWithExpandedPayloads(): DatabaseSync {
  const database = new DatabaseSync(":memory:");
  database.exec(`
    CREATE TABLE events(event_pk INTEGER PRIMARY KEY, site_pk INTEGER,
      properties_json TEXT NOT NULL DEFAULT '{}');
  `);
  const addEvent = database.prepare("INSERT INTO events VALUES (?, ?, ?)");
  const payloads = [
    [
      101,
      1,
      {
        "0": "literal-zero",
        "*": "literal-star",
        items: [
          { sku: "A", "0": "numeric-key", "*": "asterisk-key" },
          { sku: "B" },
        ],
        orders: [{ items: [{ sku: "C" }, { sku: "D" }] }],
        nested: { "a/b": 7, "~tag": 8 },
        nil: null,
        empty: [],
        enabled: false,
        search: "abc%_\\Suffix",
      },
    ],
    [
      201,
      2,
      {
        items: [{ sku: "X" }, { sku: "Y" }],
        nil: 2,
        search: "ABC%_\\suffix",
      },
    ],
  ] as const;
  for (const [eventPk, sitePk, payload] of payloads) {
    // Accepted ingest payloads only; stored as the M3 properties_json object.
    const expanded = expandCustomEventData(payload);
    if (!expanded.ok) throw new Error(expanded.error);
    addEvent.run(eventPk, sitePk, JSON.stringify(payload));
  }
  return database;
}

function matchedEventPks(database: DatabaseSync, expression: string): number[] {
  const doc = parseFilterDsl(expression, analyticsFilterRegistry);
  if (!doc.root || doc.root.kind !== "condition") {
    throw new TypeError("Pointer test requires one Filter Condition.");
  }
  const compiled = compileExactJsonPointerPredicate(doc.root, "e");
  const rows = database
    .prepare(
      `SELECT e.event_pk FROM events e WHERE ${compiled.sql} ORDER BY e.event_pk`,
    )
    .all(...compiled.bindings) as SqliteRecord[];
  return rows.map((row) => Number(row.event_pk));
}

describe("P2 exact event JSON Pointer in SQLite", () => {
  it("decodes RFC 6901 tokens, marks '*' array wildcards, and only accepts canonical array subscripts", () => {
    expect(jsonPointerSegments("/")).toEqual([]);
    expect(jsonPointerSegments("/items/0/a~1b/~0tag/01/*")).toEqual([
      { member: "items", arrayIndex: null },
      { member: "0", arrayIndex: 0 },
      { member: "a/b", arrayIndex: null },
      { member: "~tag", arrayIndex: null },
      { member: "01", arrayIndex: null },
      { member: "*", arrayIndex: null, arrayWildcard: true },
    ]);
    expect(() => jsonPointerSegments("/bad~2escape")).toThrow();
    expect(() => jsonPointerSegments("not-a-pointer")).toThrow();
  });

  it("distinguishes array wildcards, distinct array positions, escaped object keys, and literal '*'", () => {
    const db = databaseWithExpandedPayloads();
    try {
      expect(
        matchedEventPks(db, 'event.payload("/items/0/sku") eq "A"'),
      ).toEqual([101]);
      expect(
        matchedEventPks(db, 'event.payload("/items/1/sku") eq "B"'),
      ).toEqual([101]);
      expect(
        matchedEventPks(db, 'event.payload("/items/0/sku") eq "X"'),
      ).toEqual([201]);
      expect(
        matchedEventPks(db, 'event.payload("/items/01/sku") exists'),
      ).toEqual([]);
      expect(
        matchedEventPks(db, 'event.payload("/items/*/sku") exists'),
      ).toEqual([101, 201]);
      expect(
        matchedEventPks(db, 'event.payload("/items/*/sku") eq "B"'),
      ).toEqual([101]);
      expect(
        matchedEventPks(db, 'event.payload("/items/*/sku") eq "Y"'),
      ).toEqual([201]);
      expect(
        matchedEventPks(db, 'event.payload("/orders/*/items/*/sku") eq "D"'),
      ).toEqual([101]);
      expect(
        matchedEventPks(db, 'event.payload("/items/0/0") eq "numeric-key"'),
      ).toEqual([101]);
      expect(
        matchedEventPks(db, 'event.payload("/items/0/*") eq "asterisk-key"'),
      ).toEqual([101]);
      expect(
        matchedEventPks(db, 'event.payload("/0") eq "literal-zero"'),
      ).toEqual([101]);
      expect(
        matchedEventPks(db, 'event.payload("/*") eq "literal-star"'),
      ).toEqual([101]);
      expect(
        matchedEventPks(db, 'event.payload("/*") eq "literal-zero"'),
      ).toEqual([]);
      expect(matchedEventPks(db, 'event.payload("/nested/a~1b") eq 7')).toEqual(
        [101],
      );
      expect(
        matchedEventPks(db, 'event.payload("/nested/~0tag") eq 8'),
      ).toEqual([101]);
      expect(
        matchedEventPks(db, 'event.payload("/orders/0/items/1/sku") eq "D"'),
      ).toEqual([101]);
    } finally {
      db.close();
    }
  });

  it("handles empty arrays, missing paths, and negated operators across wildcard paths", () => {
    const db = databaseWithExpandedPayloads();
    try {
      db.prepare("INSERT INTO events VALUES (?, ?, ?)").run(
        301,
        1,
        JSON.stringify({ items: [{ sku: "A" }] }),
      );
      db.prepare("INSERT INTO events VALUES (?, ?, ?)").run(
        401,
        1,
        JSON.stringify({ items: [] }),
      );
      // Empty arrays and missing paths return zero matches for positive predicates and match notExists.
      expect(
        matchedEventPks(db, 'event.payload("/empty/*/sku") exists'),
      ).toEqual([]);
      expect(
        matchedEventPks(db, 'event.payload("/empty/*/sku") eq "A"'),
      ).toEqual([]);
      expect(
        matchedEventPks(db, 'event.payload("/empty/*/sku") notExists'),
      ).toEqual([101, 201, 301, 401]);
      expect(
        matchedEventPks(db, 'event.payload("/items/*/sku") notExists'),
      ).toEqual([401]);
      expect(
        matchedEventPks(db, 'event.payload("/missing/*/sku") exists'),
      ).toEqual([]);
      expect(
        matchedEventPks(db, 'event.payload("/missing/*/sku") notExists'),
      ).toEqual([101, 201, 301, 401]);
      // Negated operators follow existential parity with Demo mode:
      // 101 has [A, B], 201 has [X, Y], 301 has [A], 401 has [].
      expect(
        matchedEventPks(db, 'event.payload("/items/*/sku") neq "A"'),
      ).toEqual([101, 201]);
      expect(
        matchedEventPks(db, 'event.payload("/items/*/sku") notIn ["A", "B"]'),
      ).toEqual([201]);
      expect(
        matchedEventPks(db, 'event.payload("/items/*/sku") notIn ["A"]'),
      ).toEqual([101, 201]);

      // Verify compiled wildcard filter and value projection statements stay within #425 SQL budgets.
      for (const expression of [
        'event.payload("/items/*/sku") eq "B"',
        'event.payload("/orders/*/items/*/sku") eq "D"',
        'event.payload("/items/*/sku") notIn ["A", "B"]',
        'event.payload("/items/*/sku") notExists',
      ]) {
        const doc = parseFilterDsl(expression, analyticsFilterRegistry);
        if (!doc.root || doc.root.kind !== "condition") {
          throw new TypeError("Expected filter condition.");
        }
        const compiled = compileExactJsonPointerPredicate(doc.root, "e");
        const sql = `SELECT e.event_pk FROM events e WHERE ${compiled.sql}`;
        expect(() =>
          assertD1StatementBudget({ sql, bindings: [...compiled.bindings] }),
        ).not.toThrow();
        expect(countExpandedD1Selects(sql)).toBeLessThanOrEqual(
          D1_MAX_EXPANDED_SELECTS,
        );
      }

      const valueRef = compileJsonPointerValue("e", "/orders/*/items/*/sku");
      const valueSql = `SELECT ${valueRef.sql} AS v FROM events e`;
      expect(() =>
        assertD1StatementBudget({
          sql: valueSql,
          bindings: [...valueRef.bindings],
        }),
      ).not.toThrow();
      expect(countExpandedD1Selects(valueSql)).toBeLessThanOrEqual(
        D1_MAX_EXPANDED_SELECTS,
      );
    } finally {
      db.close();
    }
  });

  it("keeps JSON null, Missing, false, empty container and site identities distinct", () => {
    const db = databaseWithExpandedPayloads();
    try {
      expect(matchedEventPks(db, 'event.payload("/nil") isNull')).toEqual([
        101,
      ]);
      expect(matchedEventPks(db, 'event.payload("/nil") notNull')).toEqual([
        201,
      ]);
      expect(matchedEventPks(db, 'event.payload("/nil") notExists')).toEqual(
        [],
      );
      expect(
        matchedEventPks(db, 'event.payload("/missing") notExists'),
      ).toEqual([101, 201]);
      expect(matchedEventPks(db, 'event.payload("/missing") isNull')).toEqual(
        [],
      );
      expect(matchedEventPks(db, 'event.payload("/empty") exists')).toEqual([
        101,
      ]);
      expect(matchedEventPks(db, 'event.payload("/empty") isEmpty')).toEqual([
        101,
      ]);
      expect(matchedEventPks(db, 'event.payload("/enabled") eq false')).toEqual(
        [101],
      );
      expect(matchedEventPks(db, 'event.payload("/enabled") eq true')).toEqual(
        [],
      );
    } finally {
      db.close();
    }
  });

  it("matches literal string text case-sensitively, including LIKE metacharacters", () => {
    const db = databaseWithExpandedPayloads();
    const match = (operator: string, needle: string) =>
      matchedEventPks(
        db,
        `event.payload("/search") ${operator} ${JSON.stringify(needle)}`,
      );
    try {
      expect(match("contains", "abc")).toEqual([101]);
      expect(match("contains", "ABC")).toEqual([201]);
      expect(match("startsWith", "ABC")).toEqual([201]);
      expect(match("startsWith", "abc")).toEqual([101]);
      expect(match("endsWith", "Suffix")).toEqual([101]);
      expect(match("endsWith", "suffix")).toEqual([201]);
      expect(match("contains", "%_")).toEqual([101, 201]);
      expect(match("contains", "a_c")).toEqual([]);
      expect(match("startsWith", "ab%_")).toEqual([]);
      expect(match("endsWith", "\\Suffix")).toEqual([101]);
      expect(match("contains", "\\")).toEqual([101, 201]);
      expect(match("contains", "")).toEqual([101, 201]);
      expect(match("endsWith", "")).toEqual([101, 201]);
    } finally {
      db.close();
    }
  });

  it("compiles mixed JSON scalar IN/NOT IN with typed null and no Missing matches", () => {
    const db = databaseWithExpandedPayloads();
    try {
      expect(
        matchedEventPks(db, 'event.payload("/items/0/sku") in ["A", 1]'),
      ).toEqual([101]);
      expect(
        matchedEventPks(db, 'event.payload("/items/0/sku") notIn ["A", 1]'),
      ).toEqual([201]);
      const many = [
        "A",
        ...Array.from({ length: 30 }, (_, index) => `SKU-${index}`),
        2,
        3,
        null,
      ];
      expect(
        matchedEventPks(
          db,
          `event.payload("/items/0/sku") in ${JSON.stringify(many)}`,
        ),
      ).toEqual([101]);
      expect(
        matchedEventPks(
          db,
          `event.payload("/items/0/sku") notIn ${JSON.stringify(many)}`,
        ),
      ).toEqual([201]);
      expect(
        matchedEventPks(db, 'event.payload("/nil") in [null, "A"]'),
      ).toEqual([101]);
      expect(
        matchedEventPks(db, 'event.payload("/nil") notIn [null, "A"]'),
      ).toEqual([201]);
      expect(matchedEventPks(db, 'event.payload("/nil") in [null, 2]')).toEqual(
        [101, 201],
      );
      expect(
        matchedEventPks(db, 'event.payload("/enabled") in [false, "false", 0]'),
      ).toEqual([101]);
      expect(
        matchedEventPks(
          db,
          'event.payload("/enabled") notIn [true, "false", 0]',
        ),
      ).toEqual([101]);
      expect(
        matchedEventPks(
          db,
          'event.payload("/items/0/sku") in [1, false, null]',
        ),
      ).toEqual([]);
      expect(
        matchedEventPks(
          db,
          'event.payload("/items/0/sku") notIn [1, false, null]',
        ),
      ).toEqual([101, 201]);
      expect(
        matchedEventPks(db, 'event.payload("/empty") notIn ["A", 1]'),
      ).toEqual([]);
      expect(
        matchedEventPks(db, 'event.payload("/missing") notIn ["A", 1]'),
      ).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("uses typed scalar, membership, BETWEEN, and string matching comparisons", () => {
    const db = databaseWithExpandedPayloads();
    try {
      expect(
        matchedEventPks(db, 'event.payload("/nested/a~1b") between [5, 8]'),
      ).toEqual([101]);
      expect(
        matchedEventPks(db, 'event.payload("/nested/a~1b") in [7, 8]'),
      ).toEqual([101]);
      expect(
        matchedEventPks(db, 'event.payload("/nested/a~1b") notIn [7, 8]'),
      ).toEqual([]);
      expect(
        matchedEventPks(db, 'event.payload("/items/0/sku") startsWith "A"'),
      ).toEqual([101]);
      expect(
        matchedEventPks(db, 'event.payload("/items/0/sku") endsWith "X"'),
      ).toEqual([201]);
    } finally {
      db.close();
    }
  });

  it("reads plain member paths exactly in documents SQLite's own lookup would miss", () => {
    const documents = [
      '{"plan":"pro","user":{"id":1}}',
      // The lookup sees only the first of two members with one name.
      '{"plan":"free","plan":"pro"}',
      '{"user":{"id":2},"user":{"id":1}}',
      '{"user":{"id":2,"id":1}}',
      // The same name, spelled with an escape.
      '{"pl\\u0061n":"pro"}',
      '{"plan":"free","\\u0070lan":"pro"}',
      // The same name elsewhere, or as a value, is no second match.
      '{"id":9,"user":{"id":1},"item":{"id":2,"plan":"pro"}}',
      '{"type":"plan","plan" : "pro","note":"a \\"plan\\" b\\n"}',
      '{"user":[{"id":1}],"plan":["pro"]}',
      '{"user":"{\\"id\\":1}","plan":null}',
    ];
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(
        "CREATE TABLE events(event_pk INTEGER PRIMARY KEY, properties_json TEXT NOT NULL)",
      );
      const insert = db.prepare("INSERT INTO events VALUES (?, ?)");
      documents.forEach((json, index) => insert.run(index + 1, json));

      const match = (expression: string) => matchedEventPks(db, expression);
      expect(match('event.payload("/plan") eq "pro"')).toEqual([1, 2, 5, 6, 8]);
      expect(match('event.payload("/plan") neq "pro"')).toEqual([2, 6]);
      expect(match('event.payload("/plan") in ["pro", "x"]')).toEqual([
        1, 2, 5, 6, 8,
      ]);
      expect(match('event.payload("/plan") endsWith "ree"')).toEqual([2, 6]);
      expect(match('event.payload("/plan") endsWith ""')).toEqual([
        1, 2, 5, 6, 8,
      ]);
      expect(match('event.payload("/plan") isNull')).toEqual([10]);
      expect(match('event.payload("/plan") notExists')).toEqual([3, 4, 7]);
      expect(match('event.payload("/user/id") eq 1')).toEqual([1, 3, 4, 7]);
      expect(match('event.payload("/user/id") gt 1')).toEqual([3, 4]);
      expect(match('event.payload("/user/id") notExists')).toEqual([
        2, 5, 6, 8, 9, 10,
      ]);

      const read = (path: string) => {
        const value = compileJsonPointerValue("e", path);
        return db
          .prepare(
            `SELECT ${value.sql} AS value FROM events e ORDER BY event_pk`,
          )
          .all(...value.bindings)
          .map((row) => row.value);
      };
      const text = (value: string) => JSON.stringify({ t: 1, v: value });
      expect(read("/plan")).toEqual([
        text("pro"),
        text("free"),
        null,
        null,
        text("pro"),
        text("free"),
        null,
        text("pro"),
        '{"t":5,"v":null}',
        '{"t":0,"v":null}',
      ]);
      expect(read("/user/id").map((value) => value !== null)).toEqual([
        true,
        false,
        true,
        true,
        false,
        false,
        true,
        false,
        false,
        false,
      ]);
    } finally {
      db.close();
    }
  });

  it("treats a row without an event as missing, also when negated", () => {
    const db = databaseWithExpandedPayloads();
    try {
      const matches = (expression: string) => {
        const { root } = parseFilterDsl(expression, analyticsFilterRegistry);
        if (root?.kind !== "condition") throw new TypeError("One condition.");
        const { sql, bindings } = compileExactJsonPointerPredicate(root, "e");
        return db
          .prepare(
            `SELECT ${sql} AS found, NOT ${sql} AS negated FROM (SELECT NULL AS event_pk) e`,
          )
          .get(...bindings, ...bindings);
      };
      expect(matches('event.payload("/search") eq "x"')).toEqual({
        found: 0,
        negated: 1,
      });
      expect(matches('event.payload("/search") notExists')).toEqual({
        found: 1,
        negated: 0,
      });
    } finally {
      db.close();
    }
  });
});
