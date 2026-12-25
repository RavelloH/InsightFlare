import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import { compileFilterDocument } from "@/lib/edge/analytics/providers/d1/internal/filter-compiler";
import { sqlTrimExpression } from "@/lib/edge/analytics/providers/d1/internal/filter-sql-scalar-compare";
import {
  analyticsFilterRegistry,
  normalizeFilterDocument,
} from "@/lib/filter-contract";

function document(root: unknown) {
  return normalizeFilterDocument({ version: 1, root }, analyticsFilterRegistry);
}

describe("filter SQL compiler", () => {
  it("runs mixed-type Event Payload sets through the direct SQL compiler", () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(`
        CREATE TABLE events(event_pk INTEGER PRIMARY KEY, site_pk INTEGER,
          properties_json TEXT NOT NULL);
        INSERT INTO events VALUES
          (1,1,'{"sku":"A"}'),
          (2,1,'{"sku":1}'),
          (3,1,'{"sku":false}'),
          (4,1,'{"sku":null}'),
          (5,1,'{}');
      `);
      const matched = (
        operator: "eq" | "neq" | "in" | "notIn",
        values:
          | readonly (string | number | boolean | null)[]
          | string
          | number
          | boolean
          | null,
      ) => {
        const compiled = compileFilterDocument(
          document({
            kind: "condition",
            target: { kind: "event-payload", path: "/sku" },
            operator,
            value: values,
          }),
          { eventAlias: "e" },
        );
        return db
          .prepare(
            `SELECT e.event_pk FROM events e ${compiled.clause} ORDER BY e.event_pk`,
          )
          .all(...compiled.bindings)
          .map((row) => Number((row as { event_pk: number }).event_pk));
      };
      expect(matched("eq", "A")).toEqual([1]);
      expect(matched("neq", "A")).toEqual([2, 3]);
      expect(matched("neq", 1)).toEqual([1, 3]);
      expect(matched("neq", false)).toEqual([1, 2]);
      expect(matched("neq", true)).toEqual([1, 2, 3]);
      expect(matched("neq", 0)).toEqual([1, 2, 3]);
      expect(matched("neq", "A")).toEqual(
        matched("notIn", ["A"]).filter((x) => x !== 4),
      );
      expect(matched("neq", 1)).toEqual(
        matched("notIn", [1]).filter((x) => x !== 4),
      );
      expect(matched("in", ["A", 1])).toEqual([1, 2]);
      expect(matched("notIn", ["A", 1])).toEqual([3, 4]);
      expect(matched("in", [null, "A"])).toEqual([1, 4]);
      expect(matched("notIn", [null, "A"])).toEqual([2, 3]);
      expect(matched("in", [false, 0])).toEqual([3]);
      expect(matched("notIn", [false, 0])).toEqual([1, 2, 4]);
      expect(
        matched("in", [
          "A",
          ...Array.from({ length: 30 }, (_, i) => `S${i}`),
          null,
        ]),
      ).toEqual([1, 4]);
    } finally {
      db.close();
    }
  });

  it("compiles numeric and boolean observation fields without text coercion", () => {
    const numeric = compileFilterDocument(
      document({
        kind: "condition",
        target: { kind: "field", field: "performance.lcpMs" },
        operator: "gte",
        value: 2500,
      }),
      { alias: "vs" },
    );
    expect(numeric.clause).toContain("vs.perf_lcp_ms >= ?");
    expect(numeric.clause).not.toContain("TRIM(COALESCE");
    expect(numeric.bindings).toEqual([2500]);

    const boolean = compileFilterDocument(
      document({
        kind: "condition",
        target: { kind: "field", field: "geo.isEU" },
        operator: "eq",
        value: true,
      }),
      { alias: "vs" },
    );
    expect(boolean.clause).toContain("vs.is_eu = ?");
    expect(boolean.bindings).toEqual([1]);
  });

  it("preserves nullable numeric presence predicates", () => {
    const result = compileFilterDocument(
      document({
        kind: "and",
        children: [
          {
            kind: "condition",
            target: { kind: "field", field: "performance.lcpMs" },
            operator: "isNull",
          },
          {
            kind: "condition",
            target: { kind: "field", field: "performance.cls" },
            operator: "notNull",
          },
        ],
      }),
      { alias: "vs" },
    );
    expect(result.clause).toContain("vs.perf_lcp_ms IS NULL");
    expect(result.clause).toContain("vs.perf_cls IS NOT NULL");
  });

  it("compiles traffic channel filters from the shared attribution expression", () => {
    const result = compileFilterDocument(
      document({
        kind: "condition",
        target: { kind: "field", field: "traffic.channel" },
        operator: "eq",
        value: "organic_search",
      }),
      { alias: "vs" },
    );

    expect(result.clause).toContain("vs.referrer_host");
    expect(result.clause).toContain("vs.utm_medium");
    expect(result.clause).toContain("= ?");
    expect(result.bindings).toEqual(["organic_search"]);
  });

  it("matches strict root-or-subdomain predicates with generic JSON-bound OR sets", () => {
    const database = new DatabaseSync(":memory:");
    try {
      database.exec(`
        CREATE TABLE visits (id TEXT PRIMARY KEY, referrer_host TEXT);
      `);
      const insert = database.prepare(
        "INSERT INTO visits (id, referrer_host) VALUES (?, ?)",
      );
      for (const [id, referrerHost] of [
        ["root", "google.com"],
        ["subdomain", "www.google.com"],
        ["regional-subdomain", "www.google.com.hk"],
        ["other-root", "bing.com"],
        ["other-subdomain", "cn.bing.com"],
        ["case-and-space", "  WWW.Google.Com  "],
        ["false-prefix", "evilgoogle.com"],
        ["false-suffix", "evil.google.com.evil"],
        ["literal-percent", "sub.literal%domain.test"],
        ["literal-underscore", "sub.literal_domain.test"],
        ["literal-backslash", "sub.literal\\domain.test"],
        ["direct", "__direct__"],
        ["empty", ""],
        ["null", null],
      ] as const) {
        insert.run(id, referrerHost);
      }

      const roots = [
        "google.com",
        "google.com.hk",
        "bing.com",
        "literal%domain.test",
        "literal_domain.test",
        "literal\\domain.test",
      ];
      const normalized = "LOWER(TRIM(COALESCE(referrer_host, '')))";
      const baselineClause = roots
        .map(() => `(${normalized} = ? OR ${normalized} LIKE ? ESCAPE '\\')`)
        .join(" OR ");
      const baselineBindings = roots.flatMap((root) => [
        root,
        `%.${root.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_")}`,
      ]);
      const escapedRoot = `REPLACE(REPLACE(REPLACE(roots.value, '\\', '\\\\'), '%', '\\%'), '_', '\\_')`;
      const optimizedClause = `(
        ${normalized} IN (SELECT value FROM json_each(?))
        OR EXISTS (
          SELECT 1
          FROM json_each(?) AS roots
          WHERE ${normalized} LIKE '%' || ${escapedRoot} ESCAPE '\\'
        )
      )`;

      const queryIds = (clause: string, bindings: readonly string[]) =>
        database
          .prepare(`SELECT id FROM visits WHERE ${clause} ORDER BY id`)
          .all(...bindings)
          .map((row) => (row as { id: string }).id);
      const baseline = queryIds(baselineClause, baselineBindings);
      const optimized = queryIds(optimizedClause, [
        JSON.stringify(roots),
        JSON.stringify(roots.map((root) => `.${root}`)),
      ]);
      const compiled = compileFilterDocument(
        document({
          kind: "or",
          children: roots.flatMap((root) => [
            {
              kind: "condition",
              target: { kind: "field", field: "referrer.domain" },
              operator: "eq",
              value: root,
            },
            {
              kind: "condition",
              target: { kind: "field", field: "referrer.domain" },
              operator: "endsWith",
              value: `.${root}`,
            },
          ]),
        }),
      );
      const compiledIds = database
        .prepare(
          `SELECT id FROM visits AS visit_source ${compiled.clause} ORDER BY id`,
        )
        .all(...compiled.bindings)
        .map((row) => (row as { id: string }).id);

      expect(optimized).toEqual(baseline);
      expect(compiledIds).toEqual(baseline);
      expect(compiled.clause).toContain("json_each(?)");
      expect(compiled.bindings).toHaveLength(7);
      expect(
        new Set([
          ...compiled.bindings.flatMap((binding) =>
            typeof binding === "string" && binding.startsWith("[")
              ? JSON.parse(binding)
              : [binding],
          ),
        ]),
      ).toEqual(new Set([...roots, ...roots.map((root) => `.${root}`)]));
      expect(optimized).toEqual([
        "case-and-space",
        "literal-backslash",
        "literal-percent",
        "literal-underscore",
        "other-root",
        "other-subdomain",
        "regional-subdomain",
        "root",
        "subdomain",
      ]);
      expect(
        database
          .prepare(
            `EXPLAIN QUERY PLAN SELECT id FROM visits WHERE ${optimizedClause}`,
          )
          .all(JSON.stringify(roots), JSON.stringify(roots))
          .map((row) => (row as { detail: string }).detail)
          .join("\n"),
      ).toContain("SCAN roots VIRTUAL TABLE");
    } finally {
      database.close();
    }
  });

  it("preserves SQLite results when finite-set logic is normalized", () => {
    const database = new DatabaseSync(":memory:");
    try {
      database.exec("CREATE TABLE visits (id TEXT PRIMARY KEY, pathname TEXT)");
      const insert = database.prepare(
        "INSERT INTO visits (id, pathname) VALUES (?, ?)",
      );
      for (const [id, pathname] of [
        ["docs", "/docs"],
        ["pricing", "/pricing"],
        ["guide", "/guide"],
        ["home", "/home"],
        ["internal", "/internal"],
        ["preview", "/preview"],
        ["other", "/other"],
      ]) {
        insert.run(id, pathname);
      }
      const raw = {
        version: 1,
        root: {
          kind: "and",
          children: [
            {
              kind: "or",
              children: [
                {
                  kind: "condition",
                  target: { kind: "field", field: "page.path" },
                  operator: "eq",
                  value: "/docs",
                },
                {
                  kind: "condition",
                  target: { kind: "field", field: "page.path" },
                  operator: "in",
                  value: ["/pricing", "/guide"],
                },
              ],
            },
            {
              kind: "condition",
              target: { kind: "field", field: "page.path" },
              operator: "notIn",
              value: ["/internal"],
            },
            {
              kind: "condition",
              target: { kind: "field", field: "page.path" },
              operator: "notIn",
              value: ["/preview"],
            },
          ],
        },
      } as const;
      const normalized = document(raw.root);
      const compiled = compileFilterDocument(normalized);
      const ids = (sql: string, bindings: readonly string[]) =>
        database
          .prepare(sql)
          .all(...bindings)
          .map((row) => (row as { id: string }).id);
      const baseline = ids(
        `SELECT id FROM visits WHERE
          (TRIM(COALESCE(pathname, '')) = ? OR TRIM(COALESCE(pathname, '')) IN (?, ?))
          AND TRIM(COALESCE(pathname, '')) NOT IN (?)
          AND TRIM(COALESCE(pathname, '')) NOT IN (?)
          ORDER BY id`,
        ["/docs", "/pricing", "/guide", "/internal", "/preview"],
      );
      const optimized = ids(
        `SELECT id FROM visits AS visit_source ${compiled.clause} ORDER BY id`,
        compiled.bindings as readonly string[],
      );

      expect(optimized).toEqual(baseline);
      expect(optimized).toEqual(["docs", "guide", "pricing"]);
      expect(compiled.bindings).toHaveLength(5);
      expect(compiled.clause).toContain(" IN (?");
      expect(compiled.clause).toContain("NOT IN (?, ?)");
    } finally {
      database.close();
    }
  });

  it("lowers compatible OR leaves by typed AST shape rather than field identity", () => {
    const result = compileFilterDocument(
      document({
        kind: "or",
        children: [
          {
            kind: "condition",
            target: { kind: "field", field: "page.path" },
            operator: "eq",
            value: "/docs",
          },
          {
            kind: "condition",
            target: { kind: "field", field: "page.path" },
            operator: "eq",
            value: "/pricing",
          },
          {
            kind: "condition",
            target: { kind: "field", field: "page.title" },
            operator: "contains",
            value: "Pricing",
          },
          {
            kind: "condition",
            target: { kind: "field", field: "page.title" },
            operator: "contains",
            value: "Compare",
          },
        ],
      }),
      { alias: "vs" },
    );

    expect(result.clause).toContain(
      `${sqlTrimExpression("vs.pathname")} IN (?, ?)`,
    );
    expect(result.clause).toContain("FROM json_each(?) AS filter_or_like_0");
    expect(result.bindings).toHaveLength(3);
  });

  it("lowers startsWith OR leaves with literal JSON set matching", () => {
    const result = compileFilterDocument(
      document({
        kind: "or",
        children: [
          {
            kind: "condition",
            target: { kind: "field", field: "page.path" },
            operator: "startsWith",
            value: "/docs",
          },
          {
            kind: "condition",
            target: { kind: "field", field: "page.path" },
            operator: "startsWith",
            value: "/guide",
          },
        ],
      }),
    );

    expect(result.clause).toContain("SUBSTR(");
    expect(result.clause).toContain(
      `LENGTH(${sqlTrimExpression("filter_or_like_0.value")})`,
    );
    expect(result.clause).not.toContain("LIKE");
    expect(result.bindings).toHaveLength(1);
  });

  it("compares short text lists inline with the result of the JSON form", () => {
    const leaf = (operator: "contains" | "startsWith", value: string) => ({
      kind: "condition" as const,
      target: { kind: "field" as const, field: "page.path" },
      operator,
      value,
    });
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(
        "CREATE TABLE visit_source(pathname TEXT); INSERT INTO visit_source VALUES ('/docs/a'), (' /Guide'), ('/x/docs'), ('/other'), (''), (NULL)",
      );
      for (const operator of ["contains", "startsWith"] as const)
        for (const negated of [false, true]) {
          const or = {
            kind: "or" as const,
            children: ["/docs", "/guide "].map((value) =>
              leaf(operator, value),
            ),
          };
          const filter = document(negated ? { kind: "not", child: or } : or);
          const rows = (inlineTextLists: boolean) => {
            const { clause, bindings } = compileFilterDocument(filter, {
              inlineTextLists,
            });
            expect(clause.includes("json_each")).toBe(!inlineTextLists);
            expect(bindings).toHaveLength(inlineTextLists ? 2 : 1);
            return db
              .prepare(
                `SELECT rowid AS id FROM visit_source ${clause} ORDER BY rowid`,
              )
              .all(...bindings);
          };
          expect(rows(true)).toEqual(rows(false));
          // A row without the column matches the negated list only.
          expect(rows(true).some((row) => row.id === 6)).toBe(negated);
        }
    } finally {
      db.close();
    }
  });

  it("falls back per leaf when an OR group contains non-vector conditions", () => {
    const result = compileFilterDocument(
      document({
        kind: "or",
        children: [
          {
            kind: "not",
            child: {
              kind: "condition",
              target: { kind: "field", field: "page.path" },
              operator: "eq",
              value: "/private",
            },
          },
          {
            kind: "condition",
            target: { kind: "field", field: "session.entryPath" },
            operator: "eq",
            value: "/landing",
          },
          {
            kind: "condition",
            target: { kind: "field", field: "session.entryPath" },
            operator: "eq",
            value: "/home",
          },
        ],
      }),
    );

    expect(result.clause).toContain("NOT (");
    expect(result.clause).toContain("ROW_NUMBER() OVER");
    expect(result.clause).not.toContain("json_each(?)");
  });

  it("compiles nested visit predicates with case-aware literal string matching", () => {
    const result = compileFilterDocument(
      document({
        kind: "and",
        children: [
          {
            kind: "condition",
            target: { kind: "field", field: "geo.country" },
            operator: "eq",
            value: "US",
          },
          {
            kind: "not",
            child: {
              kind: "condition",
              target: { kind: "field", field: "page.title" },
              operator: "contains",
              value: "100%_ready\\go",
            },
          },
        ],
      }),
      { alias: "vs" },
    );

    expect(result.clause).toContain("WHERE (");
    expect(result.clause).toContain(
      `LOWER(${sqlTrimExpression("vs.country")}) = ?`,
    );
    expect(result.clause).toContain(
      `INSTR(${sqlTrimExpression("vs.title")}, ?) > 0`,
    );
    expect(result.clause).not.toContain("LIKE");
    expect(result.clause).toContain("NOT (");
    expect(result.bindings).toEqual(["100%_ready\\go", "us"]);
  });

  it("executes string operators with registry case rules and literal wildcards", () => {
    const database = new DatabaseSync(":memory:");
    try {
      database.exec("CREATE TABLE visits (id TEXT, pathname TEXT)");
      const insert = database.prepare(
        "INSERT INTO visits (id, pathname) VALUES (?, ?)",
      );
      insert.run("upper", "/Docs/100%_ready\\go");
      insert.run("lower", "/docs/100%_ready\\go");
      insert.run("wildcard-only", "/Docs/100Xready\\go");

      const prefix = compileFilterDocument(
        document({
          kind: "condition",
          target: { kind: "field", field: "page.path" },
          operator: "startsWith",
          value: "/Docs",
        }),
        { alias: "vs" },
      );
      const literalContains = compileFilterDocument(
        document({
          kind: "condition",
          target: { kind: "field", field: "page.path" },
          operator: "contains",
          value: "%_ready",
        }),
        { alias: "vs" },
      );
      const prefixed = database
        .prepare(`SELECT id FROM visits vs ${prefix.clause}`)
        .all(...prefix.bindings) as Array<{ id: string }>;
      const containing = database
        .prepare(`SELECT id FROM visits vs ${literalContains.clause}`)
        .all(...literalContains.bindings) as Array<{ id: string }>;

      expect(prefixed.map((row) => row.id)).toEqual(["upper", "wildcard-only"]);
      expect(containing.map((row) => row.id)).toEqual(["upper", "lower"]);
    } finally {
      database.close();
    }
  });

  it("compresses large sets into one json_each binding", () => {
    const values = Array.from({ length: 8 }, (_, index) => `/path-${index}`);
    const result = compileFilterDocument(
      document({
        kind: "condition",
        target: { kind: "field", field: "page.path" },
        operator: "in",
        value: values,
      }),
      { alias: "vs" },
    );

    expect(result.clause).toContain(
      `${sqlTrimExpression("vs.pathname")} IN (SELECT value FROM json_each(?))`,
    );
    expect(result.clause).not.toContain("pathname IN (?,");
    expect(result.bindings).toEqual([JSON.stringify(values)]);
  });

  it("keeps payload set type checks while compressing string sets", () => {
    const values = Array.from({ length: 8 }, (_, index) => `value-${index}`);
    const result = compileFilterDocument(
      document({
        kind: "condition",
        target: { kind: "event-payload", path: "/plan" },
        operator: "in",
        value: values,
      }),
      { alias: "es", eventAlias: "es" },
    );

    expect(result.clause).toContain("json_each(?)");
    expect(result.bindings).toEqual([
      JSON.stringify([{ member: "plan", arrayIndex: null }]),
      1,
      JSON.stringify(values),
    ]);
  });

  it("keeps small direct sets scalar-bound", () => {
    const result = compileFilterDocument(
      document({
        kind: "condition",
        target: { kind: "field", field: "page.path" },
        operator: "in",
        value: ["/docs", "/pricing"],
      }),
    );

    expect(result.clause).toContain(" IN (?, ?)");
    expect(result.clause).not.toContain("json_each(?)");
    expect(result.bindings).toEqual(["/docs", "/pricing"]);
  });

  it("keeps small payload NOT IN sets typed and accepts mixed payload sets", () => {
    const result = compileFilterDocument(
      document({
        kind: "condition",
        target: { kind: "event-payload", path: "/plan" },
        operator: "notIn",
        value: ["free", "trial"],
      }),
      { alias: "es", eventAlias: "es" },
    );
    expect(result.clause).toContain("value_type IN (0, 1, 2, 3) AND NOT");
    expect(result.clause).toContain(
      "resolved.value_type = 1 AND resolved.value IN (?, ?)",
    );
    expect(result.bindings).toEqual([
      JSON.stringify([{ member: "plan", arrayIndex: null }]),
      1,
      "free",
      "trial",
    ]);

    const mixed = compileFilterDocument(
      document({
        kind: "condition",
        target: { kind: "event-payload", path: "/score" },
        operator: "in",
        value: ["free", 1],
      }),
    );
    expect(mixed.clause).toContain(
      "resolved.value_type = 1 AND resolved.value IN (?)",
    );
    expect(mixed.clause).toContain(
      "resolved.value_type = 2 AND resolved.value IN (?)",
    );
    expect(mixed.bindings).toEqual([
      JSON.stringify([{ member: "score", arrayIndex: null }]),
      1,
      "free",
      1,
    ]);

    expect(() =>
      compileFilterDocument(
        document({
          kind: "condition",
          target: { kind: "event-payload", path: "/score" },
          operator: "contains",
          value: 42,
        }),
      ),
    ).toThrow("requires a string");
  });

  it("binds true JSON payload values as booleans", () => {
    const result = compileFilterDocument(
      document({
        kind: "condition",
        target: { kind: "event-payload", path: "/enabled" },
        operator: "eq",
        value: true,
      }),
      { alias: "es", eventAlias: "es" },
    );
    expect(result.bindings).toEqual([
      JSON.stringify([{ member: "enabled", arrayIndex: null }]),
      1,
      1,
    ]);
  });

  it("compiles null payload sets and typed payload ranges", () => {
    const nullSet = compileFilterDocument(
      document({
        kind: "condition",
        target: { kind: "event-payload", path: "/nullable" },
        operator: "in",
        value: [null],
      }),
      { alias: "es", eventAlias: "es" },
    );
    expect(nullSet.clause).toContain("value_type = 0");
    expect(nullSet.bindings).toEqual([
      JSON.stringify([{ member: "nullable", arrayIndex: null }]),
      1,
    ]);

    const range = compileFilterDocument(
      document({
        kind: "condition",
        target: { kind: "event-payload", path: "/score" },
        operator: "between",
        value: [10, 20],
      }),
      { alias: "es", eventAlias: "es" },
    );
    expect(range.clause).toContain("BETWEEN");
    expect(range.bindings).toEqual([
      JSON.stringify([{ member: "score", arrayIndex: null }]),
      1,
      10,
      20,
    ]);
  });

  it("keeps payload missing, JSON null, empty, false, and zero distinct", () => {
    const result = compileFilterDocument(
      document({
        kind: "and",
        children: [
          {
            kind: "condition",
            target: { kind: "event-payload", path: "/missing" },
            operator: "notExists",
          },
          {
            kind: "condition",
            target: { kind: "event-payload", path: "/null" },
            operator: "isNull",
          },
          {
            kind: "condition",
            target: { kind: "event-payload", path: "/empty" },
            operator: "isEmpty",
          },
          {
            kind: "condition",
            target: { kind: "event-payload", path: "/paid" },
            operator: "eq",
            value: false,
          },
          {
            kind: "condition",
            target: { kind: "event-payload", path: "/score" },
            operator: "eq",
            value: 0,
          },
        ],
      }),
      { alias: "es", eventAlias: "es" },
    );

    expect(result.clause).toContain("NOT EXISTS");
    expect(result.clause).toContain("value_type = 0");
    expect(result.clause).toContain("resolved.value = ''");
    expect(result.clause).toContain(
      "resolved.value_type = 3 AND resolved.value = ?",
    );
    expect(result.clause).toContain(
      "resolved.value_type = 2 AND resolved.value = ?",
    );
    expect(result.bindings).toEqual([
      JSON.stringify([{ member: "empty", arrayIndex: null }]),
      1,
      JSON.stringify([{ member: "missing", arrayIndex: null }]),
      1,
      JSON.stringify([{ member: "null", arrayIndex: null }]),
      1,
      JSON.stringify([{ member: "paid", arrayIndex: null }]),
      1,
      0,
      JSON.stringify([{ member: "score", arrayIndex: null }]),
      1,
      0,
    ]);
  });

  it("uses the stable session-boundary strategy and rejects dynamic aliases", () => {
    const entry = compileFilterDocument(
      document({
        kind: "condition",
        target: { kind: "field", field: "session.entryPath" },
        operator: "eq",
        value: "/pricing",
      }),
      { alias: "visit_source" },
    );
    expect(entry.clause).toContain("ROW_NUMBER() OVER");
    expect(entry.clause).toContain(
      "ORDER BY edge.started_at ASC, edge.visit_id ASC",
    );
    expect(entry.bindings).toEqual(["/pricing"]);
    expect(() =>
      compileFilterDocument(
        document({
          kind: "condition",
          target: { kind: "field", field: "page.path" },
          operator: "eq",
          value: "/",
        }),
        {
          alias: "vs; drop table visits",
        },
      ),
    ).toThrow(/internal SQL identifier/);
  });

  it("compiles the direct referrer sentinel as an empty stored referrer", () => {
    const result = compileFilterDocument(
      document({
        kind: "condition",
        target: { kind: "field", field: "referrer.domain" },
        operator: "eq",
        value: "__direct__",
      }),
      { alias: "vs" },
    );
    expect(result.clause).toContain(
      `LOWER(${sqlTrimExpression("vs.referrer_host")}) = ''`,
    );
    expect(result.bindings).toEqual([]);
  });

  it("keeps the direct referrer sentinel in generic OR lowering", () => {
    const result = compileFilterDocument(
      document({
        kind: "or",
        children: [
          {
            kind: "condition",
            target: { kind: "field", field: "referrer.domain" },
            operator: "eq",
            value: "__direct__",
          },
          {
            kind: "condition",
            target: { kind: "field", field: "referrer.domain" },
            operator: "eq",
            value: "google.com",
          },
        ],
      }),
    );

    expect(result.clause).toContain("IN (?, ?)");
    expect(result.bindings).toEqual(["", "google.com"]);
  });
});
