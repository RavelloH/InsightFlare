import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import {
  analyticsFilterRegistry,
  EMPTY_FILTER_DOCUMENT,
  type FilterDocument,
} from "@/lib/edge/analytics/contract";
import {
  decodeComparisonDimensionCursor,
  queryComparisonDimensionPageFromD1,
  queryComparisonSessionPathPageFromD1,
} from "@/lib/edge/analytics/providers/d1/internal/comparison-dimensions";
import type { QueryWindow } from "@/lib/edge/analytics/providers/d1/internal/core";
import type { Env } from "@/lib/edge/types";
import { parseFilterDsl } from "@/lib/filter-contract";

const referenceWindow: QueryWindow = {
  startMs: 1_000,
  endExclusiveMs: 50_000,
  nowMs: 100_000,
  timeZone: "UTC",
};

const currentWindow: QueryWindow = {
  startMs: 50_000,
  endExclusiveMs: 100_000,
  nowMs: 100_000,
  timeZone: "UTC",
};

const UNSATISFIABLE_FILTER = parseFilterDsl(
  "session.durationMs gt 1000",
  analyticsFilterRegistry,
);

describe("session path comparison pagination and filter SQL", () => {
  let db: DatabaseSync;
  let env: Env;
  let sent: string[];

  beforeEach(() => {
    db = new DatabaseSync(":memory:");
    db.exec(readFileSync("docs/schema.sql", "utf8"));
    db.exec(`
      INSERT INTO users(id,email,username,system_role)
        VALUES ('owner','owner@example.test','owner','user');
      INSERT INTO teams(id,name,slug,owner_user_id)
        VALUES ('team','Team','team','owner');
      INSERT INTO sites(id,team_id,name,domain)
        VALUES ('site','team','Website','example.test');
      INSERT INTO site_identities(site_pk,site_id) VALUES (1,'site');
    `);

    const insert = db.prepare(`
      INSERT INTO visits(
        site_pk, site_id, visit_id, visitor_id, session_id, status,
        started_at, last_activity_at, pathname, hostname, country
      )
      VALUES (1, 'site', ?, ?, ?, 'complete', ?, ?, ?, 'example.test', ?)
    `);

    // Each session has a distinct entry page (first visit) and exit page (last visit).
    const visits: [string, string, string, number, string, string][] = [
      // Reference window (1_000 .. 50_000)
      // /growing: 1 ref -> 3 cur (+2.0)
      ["r-grow-1a", "v1", "rs-grow-1", 2_000, "/growing-entry", "US"],
      ["r-grow-1b", "v1", "rs-grow-1", 2_500, "/growing-exit", "US"],
      // /steady: 2 ref -> 2 cur (0.0)
      ["r-std-1a", "v2", "rs-std-1", 3_000, "/steady-entry", "US"],
      ["r-std-1b", "v2", "rs-std-1", 3_500, "/steady-exit", "US"],
      ["r-std-2a", "v3", "rs-std-2", 4_000, "/steady-entry", "CA"],
      ["r-std-2b", "v3", "rs-std-2", 4_500, "/steady-exit", "CA"],
      // /shrinking: 2 ref -> 1 cur (-0.5)
      ["r-shr-1a", "v4", "rs-shr-1", 5_000, "/shrinking-entry", "US"],
      ["r-shr-1b", "v4", "rs-shr-1", 5_500, "/shrinking-exit", "US"],
      ["r-shr-2a", "v5", "rs-shr-2", 6_000, "/shrinking-entry", "GB"],
      ["r-shr-2b", "v5", "rs-shr-2", 6_500, "/shrinking-exit", "GB"],
      // /gone: 1 ref -> 0 cur (-1.0)
      ["r-gone-1a", "v6", "rs-gone-1", 7_000, "/gone-entry", "US"],
      ["r-gone-1b", "v6", "rs-gone-1", 7_500, "/gone-exit", "US"],

      // Current window (50_000 .. 100_000)
      // /growing: 3 sessions
      ["c-grow-1a", "v1", "cs-grow-1", 52_000, "/growing-entry", "US"],
      ["c-grow-1b", "v1", "cs-grow-1", 52_500, "/growing-exit", "US"],
      ["c-grow-2a", "v2", "cs-grow-2", 53_000, "/growing-entry", "US"],
      ["c-grow-2b", "v2", "cs-grow-2", 53_500, "/growing-exit", "US"],
      ["c-grow-3a", "v3", "cs-grow-3", 54_000, "/growing-entry", "CA"],
      ["c-grow-3b", "v3", "cs-grow-3", 54_500, "/growing-exit", "CA"],
      // /steady: 2 sessions
      ["c-std-1a", "v4", "cs-std-1", 55_000, "/steady-entry", "US"],
      ["c-std-1b", "v4", "cs-std-1", 55_500, "/steady-exit", "US"],
      ["c-std-2a", "v5", "cs-std-2", 56_000, "/steady-entry", "GB"],
      ["c-std-2b", "v5", "cs-std-2", 56_500, "/steady-exit", "GB"],
      // /shrinking: 1 session
      ["c-shr-1a", "v6", "cs-shr-1", 57_000, "/shrinking-entry", "US"],
      ["c-shr-1b", "v6", "cs-shr-1", 57_500, "/shrinking-exit", "US"],
      // Newly appearing pages: 0 ref -> 1 cur (relative: null, change_class: 1)
      ["c-new-a1", "v7", "cs-new-a", 60_000, "/new-a-entry", "US"],
      ["c-new-a2", "v7", "cs-new-a", 60_500, "/new-a-exit", "US"],
      ["c-new-b1", "v8", "cs-new-b", 61_000, "/new-b-entry", "CA"],
      ["c-new-b2", "v8", "cs-new-b", 61_500, "/new-b-exit", "CA"],
      ["c-new-c1", "v9", "cs-new-c", 62_000, "/new-c-entry", "US"],
      ["c-new-c2", "v9", "cs-new-c", 62_500, "/new-c-exit", "US"],
      // Visits with empty session_id or blank pathname should always be excluded
      ["c-bad-1", "v10", "", 63_000, "/no-session", "US"],
      ["c-bad-2", "v11", "cs-blank", 64_000, "   ", "US"],
    ];

    for (const [visit, visitor, session, at, path, country] of visits) {
      insert.run(visit, visitor, session, at, at, path, country);
    }

    sent = [];
    const d1 = createSqliteD1Database(db);
    env = {
      MAIN_SECRET: "test-secret",
      DB: {
        prepare(sql: string) {
          sent.push(sql);
          return d1.prepare(sql);
        },
      },
    } as unknown as Env;
  });

  afterEach(() => db.close());

  async function collectAllPages(
    kind: "entry" | "exit",
    direction: "asc" | "desc",
    limit: number,
    currentFilters: FilterDocument = EMPTY_FILTER_DOCUMENT,
    referenceFilters: FilterDocument = EMPTY_FILTER_DOCUMENT,
  ) {
    const options = {
      metric: "views" as const,
      sortBy: "change" as const,
      direction,
    };
    const items: Awaited<
      ReturnType<typeof queryComparisonSessionPathPageFromD1>
    >["items"][number][] = [];
    let cursorText: string | null = null;
    let pages = 0;

    while (pages < 20) {
      pages += 1;
      const cursor = cursorText
        ? await decodeComparisonDimensionCursor(
            env,
            "site",
            currentWindow,
            currentFilters,
            referenceWindow,
            referenceFilters,
            `session.${kind}`,
            undefined,
            cursorText,
            "private-dashboard",
            options.metric,
            options.sortBy,
            options.direction,
          )
        : null;
      const page = await queryComparisonSessionPathPageFromD1(
        env,
        "site",
        currentWindow,
        currentFilters,
        referenceWindow,
        referenceFilters,
        limit,
        kind,
        options,
        cursor,
        "private-dashboard",
      );
      items.push(...page.items);
      if (!page.pagination.hasMore) {
        expect(page.pagination.nextCursor).toBeNull();
        break;
      }
      expect(page.pagination.nextCursor).not.toBeNull();
      cursorText = page.pagination.nextCursor;
    }

    return { items, pages };
  }

  it.each([
    ["entry", "desc"],
    ["entry", "asc"],
    ["exit", "desc"],
    ["exit", "asc"],
  ] as const)(
    "paginates %s comparison sorted by change (%s) without dropping newly appearing pages",
    async (kind, direction) => {
      const suffix = `-${kind}`;
      const expectedKeys =
        direction === "desc"
          ? [
              `/new-a${suffix}`,
              `/new-b${suffix}`,
              `/new-c${suffix}`,
              `/growing${suffix}`,
              `/steady${suffix}`,
              `/shrinking${suffix}`,
              `/gone${suffix}`,
            ]
          : [
              `/gone${suffix}`,
              `/shrinking${suffix}`,
              `/steady${suffix}`,
              `/growing${suffix}`,
              `/new-a${suffix}`,
              `/new-b${suffix}`,
              `/new-c${suffix}`,
            ];

      const singlePage = await collectAllPages(kind, direction, 20);
      expect(singlePage.pages).toBe(1);
      expect(singlePage.items.map((item) => item.key)).toEqual(expectedKeys);

      const multiPage = await collectAllPages(kind, direction, 2);
      expect(multiPage.pages).toBe(4);
      expect(multiPage.items.map((item) => item.key)).toEqual(expectedKeys);

      for (const newKey of [
        `/new-a${suffix}`,
        `/new-b${suffix}`,
        `/new-c${suffix}`,
      ]) {
        const row = multiPage.items.find((item) => item.key === newKey);
        expect(row).toBeDefined();
        expect(row?.views).toBe(1);
        expect(row?.reference.views).toBe(0);
        expect(row?.change.views).toEqual({ absolute: 1, relative: null });
      }
    },
  );

  it.each(["entry", "exit"] as const)(
    "executes unprepared country filters without duplicate WHERE syntax errors for %s",
    async (kind) => {
      const usFilter = parseFilterDsl(
        'geo.country eq "US"',
        analyticsFilterRegistry,
      );
      const suffix = `-${kind}`;
      const result = await collectAllPages(kind, "desc", 2, usFilter, usFilter);

      expect(result.items.map((item) => item.key)).toEqual([
        `/new-a${suffix}`,
        `/new-c${suffix}`,
        `/growing${suffix}`,
        `/shrinking${suffix}`,
        `/steady${suffix}`,
        `/gone${suffix}`,
      ]);
      expect(
        result.items.find((item) => item.key === `/growing${suffix}`),
      ).toMatchObject({
        views: 2,
        reference: { views: 1 },
      });
      expect(
        result.items.find((item) => item.key === `/new-b${suffix}`),
      ).toBeUndefined();
    },
  );

  it("preserves OR filter precedence and supports asymmetric and unsatisfiable filters", async () => {
    const orFilter = parseFilterDsl(
      'geo.country eq "US" OR geo.country eq "CA"',
      analyticsFilterRegistry,
    );
    const orPage = await queryComparisonSessionPathPageFromD1(
      env,
      "site",
      currentWindow,
      orFilter,
      referenceWindow,
      EMPTY_FILTER_DOCUMENT,
      20,
      "entry",
      { metric: "views", sortBy: "current", direction: "desc" },
      null,
      "private-dashboard",
    );
    // Blank session_id and blank pathname rows must still be excluded despite OR.
    expect(orPage.items.map((item) => item.key)).not.toContain("/no-session");
    expect(orPage.items.map((item) => item.key)).not.toContain("");
    // Current has only US+CA (1 session on /steady-entry), reference is unfiltered (2 sessions).
    expect(
      orPage.items.find((item) => item.key === "/steady-entry"),
    ).toMatchObject({
      views: 1,
      reference: { views: 2 },
    });

    sent = [];
    const unsatisfiableCurrent = await queryComparisonSessionPathPageFromD1(
      env,
      "site",
      currentWindow,
      UNSATISFIABLE_FILTER,
      referenceWindow,
      EMPTY_FILTER_DOCUMENT,
      20,
      "exit",
      { metric: "views", sortBy: "reference", direction: "desc" },
      null,
      "private-dashboard",
    );
    expect(sent[0]).toContain(
      ")) AND session_id != '' AND TRIM(COALESCE(pathname, '')) != ''",
    );
    expect(unsatisfiableCurrent.items.every((item) => item.views === 0)).toBe(
      true,
    );
    expect(unsatisfiableCurrent.items.map((item) => item.key)).toEqual([
      "/shrinking-exit",
      "/steady-exit",
      "/gone-exit",
      "/growing-exit",
    ]);

    const unsatisfiableBoth = await queryComparisonSessionPathPageFromD1(
      env,
      "site",
      currentWindow,
      UNSATISFIABLE_FILTER,
      referenceWindow,
      UNSATISFIABLE_FILTER,
      20,
      "entry",
      { metric: "views", sortBy: "change", direction: "desc" },
      null,
      "private-dashboard",
    );
    expect(unsatisfiableBoth.items).toEqual([]);
  });

  it("aligns CTE and filter bindings for unprepared filters in queryComparisonDimensionPageFromD1", async () => {
    const usFilter = parseFilterDsl(
      'geo.country eq "US"',
      analyticsFilterRegistry,
    );
    const page = await queryComparisonDimensionPageFromD1(
      env,
      "site",
      currentWindow,
      usFilter,
      referenceWindow,
      usFilter,
      20,
      "pathname",
      { metric: "views", sortBy: "current", direction: "desc" },
      null,
      "private-dashboard",
    );
    expect(
      page.items.find((item) => item.key === "/growing-entry"),
    ).toMatchObject({
      views: 2,
      reference: { views: 1 },
    });
    expect(page.items.find((item) => item.key === "/gone-entry")).toMatchObject(
      {
        views: 0,
        reference: { views: 1 },
      },
    );
    expect(
      page.items.find((item) => item.key === "/new-b-entry"),
    ).toBeUndefined();
  });
});
