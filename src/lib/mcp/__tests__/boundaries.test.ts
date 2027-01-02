// @vitest-environment node
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

import { parseApiV1FilterDsl } from "@/lib/api-v1/analytics/overview";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import {
  analyticsPageSnapshot,
  wrapAnalyticsPage,
} from "@/lib/edge/analytics/application/page-snapshot";
import type { AnalyticsDomainError } from "@/lib/edge/analytics/contract";
import {
  analyticsFilterFieldsForPrincipal,
  assertAnalyticsFilterAccess,
} from "@/lib/edge/analytics/contract/filter-access";
import type { QueryLimitExceeded } from "@/lib/edge/analytics/contract/query-limit";
import type { Env } from "@/lib/edge/types";
import {
  analyticsFilterRegistry,
  assertFilterAudience,
} from "@/lib/filter-contract";
import { toolsFor } from "@/lib/mcp/analytics";
import { runAnnotation } from "@/lib/mcp/annotation-resource";
import {
  describeMcpError,
  mcpErrorCode,
  throwMcpAnalyticsError,
} from "@/lib/mcp/errors";
import { extra, resourceOperationScope, runExtra } from "@/lib/mcp/operations";
import {
  projectComparisonBreakdown,
  projectQueryResult,
} from "@/lib/mcp/query-result";
import { runSavedFilter } from "@/lib/mcp/saved-filter-resource";
import {
  encodePageCursor,
  InvalidCursorError,
  paginationBinding,
} from "@/lib/pagination";
import { previewResourceUpdate } from "@/lib/resources/mutation/preview";

const secrets = { MAIN_SECRET: "test-secret" };
const now = 1_797_250_000_000;
const databases = new Set<DatabaseSync>();
afterEach(() => {
  for (const database of databases) database.close();
  databases.clear();
});
function fixture() {
  const db = new DatabaseSync(":memory:");
  databases.add(db);
  db.exec(readFileSync("docs/schema.sql", "utf8"));
  db.exec(`
    INSERT INTO users(id,email,username,name) VALUES('u','u@example.org','u','U'),('v','v@example.org','v','V');
    INSERT INTO teams(id,name,slug,owner_user_id) VALUES('t','Team','team','u');
    INSERT INTO sites(id,team_id,name,domain) VALUES('s','t','Site','site.example.org');
    INSERT INTO oauth_clients(id,name,redirects,registration,expires_at) VALUES('client','Client','[]','manual',unixepoch()+3600);
    INSERT INTO oauth_grants(id,client_id,user_id,resource,redirect_uri,scope,access_mode,expires_at) VALUES('g','client','u','https://example.org/mcp','https://client.example.org/cb','analytics:read analysis:read analysis:write system:read','all',unixepoch()+3600);
  `);
  return { db, env: { DB: createSqliteD1Database(db), ...secrets } as Env };
}
describe("MCP boundary errors", () => {
  it("filters standalone event records before pagination and projects only authorized links", async () => {
    const { db, env } = fixture();
    db.exec(`
      INSERT OR IGNORE INTO site_identities(site_id) VALUES('s');
      INSERT INTO event_names (id, site_pk, name)
        SELECT 200, site_pk, 'news_error' FROM site_identities WHERE site_id='s';
      INSERT INTO event_names (id, site_pk, name)
        SELECT 201, site_pk, 'page_loaded' FROM site_identities WHERE site_id='s';
    `);
    const add = db.prepare(`
      INSERT INTO events(site_pk,event_id,event_name_id,occurred_at,received_at,source,session_id,visitor_id,user_id,properties_json,node_count,payload_bytes)
      SELECT site_pk,?,?,?,?,'browser','session-a','visitor-a','must-not-expose','{"status":404}',2,14
      FROM site_identities WHERE site_id='s'
    `);
    add.run("error-a", 200, now - 300, now - 300);
    add.run("error-b", 200, now - 200, now - 200);
    add.run("later", 201, now - 100, now - 100);
    const subject = { type: "site", id: "s" };
    const request = {
      subject,
      type: "event",
      includeRelated: true,
      timeRange: {
        kind: "absolute",
        from: new Date(now - 1000).toISOString(),
        to: new Date(now).toISOString(),
      },
      filter: { type: "dsl", expression: 'event.name eq "news_error"' },
      page: { limit: 1 },
    };
    const run = (args: unknown) =>
      runExtra(
        "search_records",
        args,
        env,
        "t",
        async () => {},
        new AbortController().signal,
        now,
        "g",
        ["analytics_detail:read", "journey:read"],
        "u",
        undefined,
        async () => parseApiV1FilterDsl('event.name eq "news_error"'),
      );
    const first = await run(request);
    expect(first).toMatchObject({
      data: [
        {
          eventId: "error-b",
          eventKey: "custom:news_error",
          sessionId: "session-a",
          visitorId: "visitor-a",
          visitId: null,
        },
      ],
      pagination: { hasMore: true },
    });
    expect(JSON.stringify(first)).not.toContain("must-not-expose");
    expect(JSON.stringify(first)).not.toContain("status");
    if (!("pagination" in first) || !first.pagination?.nextCursor)
      throw Error("expected second page");
    const next = await run({
      ...request,
      page: { limit: 1, cursor: first.pagination.nextCursor },
    });
    expect(next).toMatchObject({
      data: [{ eventId: "error-a" }],
      pagination: { hasMore: false },
    });
    await expect(
      run({
        ...request,
        eventKey: "custom:page_loaded",
        page: { limit: 1, cursor: first.pagination.nextCursor },
      }),
    ).rejects.toThrow();
  });

  it("projects the selected comparison breakdown metrics without changing row order or the provider page", () => {
    const row = {
      key: "US",
      label: "United States",
      current: { views: 10, sessions: 6, visitors: 5 },
      reference: { views: 8, sessions: 3, visitors: 2 },
      change: {
        views: { absolute: 2, relative: 0.25 },
        sessions: { absolute: 3, relative: 1 },
        visitors: { absolute: 3, relative: 1.5 },
      },
    };
    const data = {
      items: [row, { ...row, key: "CN", label: "China" }],
      complete: true,
      pagination: {
        limit: 2,
        returned: 2,
        hasMore: true,
        nextCursor: "opaque",
      },
    };
    const projected = projectComparisonBreakdown(data, ["sessions"]);
    expect(projected.items).toEqual(
      data.items.map(({ key, label }) => ({
        key,
        label,
        current: { sessions: 6 },
        reference: { sessions: 3 },
        change: { sessions: { absolute: 3, relative: 1 } },
      })),
    );
    expect(projected.pagination).toEqual(data.pagination);
    expect(projected.complete).toBe(true);
    expect(row.current.views).toBe(10);
  });
  it("preserves public errors and hides arbitrary private messages", () => {
    const parsed = z.string().safeParse(42);
    expect(parsed.success).toBe(false);
    if (!parsed.success)
      expect(mcpErrorCode(parsed.error)).toBe("invalid_params");
    expect(mcpErrorCode(new InvalidCursorError("internal detail"))).toBe(
      "invalid_cursor",
    );
    expect(mcpErrorCode(new Error("missing_id"))).toBe("invalid_input");
    expect(mcpErrorCode(new Error("conflict"))).toBe("conflict");
    expect(mcpErrorCode(new Error("SELECT secret FROM users"))).toBe(
      "unavailable",
    );
    expect(mcpErrorCode({ message: "invalid_range" })).toBe("unavailable");
  });
  it("returns bounded field diagnostics without custom messages or input values", () => {
    const parsed = z
      .object({
        name: z.string().refine(() => false, "PRIVATE_SQL_SECRET"),
        count: z.number(),
      })
      .safeParse({ name: "secret-value", count: "secret-count" });
    if (parsed.success) throw Error("expected invalid input");
    const result = describeMcpError(parsed.error, "save_resource");
    expect(result).toMatchObject({
      code: "invalid_params",
      issues: [
        { path: ["name"], reason: "custom" },
        { path: ["count"], reason: "invalid_type" },
      ],
    });
    expect(
      describeMcpError(parsed.error, "query", {
        type: "traffic",
        view: "breakdown",
      }).help,
    ).toEqual({
      topic: "query",
      item: "traffic.breakdown",
      detail: "schema",
    });
    expect(
      describeMcpError(parsed.error, "query", { type: "secret-value" }).help,
    ).not.toHaveProperty("item");
    expect(
      describeMcpError(Error("budget_exceeded"), "query_batch"),
    ).toMatchObject({
      code: "budget_exceeded",
      recovery: expect.any(String),
      help: { topic: "query_batch", detail: "full" },
    });
    expect(
      describeMcpError(Error("invalid_filter"), "query", { type: "explore" }),
    ).toMatchObject({
      recovery: expect.stringContaining("mode=validate"),
      help: { topic: "query", item: "explore" },
    });
    const missing = z
      .object({ params: z.object({ dimension: z.enum(["country"]) }) })
      .safeParse({ params: {} });
    if (missing.success) throw Error("expected invalid input");
    expect(
      describeMcpError(missing.error, "query", {
        type: "traffic",
        view: "breakdown",
        params: {},
      }),
    ).toMatchObject({
      issues: [{ path: ["params", "dimension"], reason: "required" }],
      help: { topic: "query", item: "traffic.breakdown", detail: "schema" },
    });
    expect(JSON.stringify(result)).not.toContain("secret");
    expect(JSON.stringify(result)).not.toContain("PRIVATE_SQL");
    expect(describeMcpError(Error("denied"), "get_resource")).toEqual(
      describeMcpError(Error("private site does not exist"), "get_resource"),
    );
  });
  it.each<[AnalyticsDomainError, string]>([
    [{ kind: "request-cancelled" }, "request_cancelled"],
    [{ kind: "deadline-exceeded" }, "deadline_exceeded"],
    [{ kind: "query-cost-exceeded", cost: 100 }, "query_too_expensive"],
    [{ kind: "invalid-cursor", cursorKind: "events" }, "invalid_cursor"],
    [
      { kind: "range-not-supported", reason: "too-many-buckets" },
      "too_many_buckets",
    ],
    [
      { kind: "dimension-not-supported", dimension: "x" },
      "dimension_not_supported",
    ],
    [
      { kind: "internal", operation: "overview", overloaded: true },
      "temporarily_unavailable",
    ],
    [{ kind: "data-unavailable", retryable: true }, "temporarily_unavailable"],
    [{ kind: "internal", operation: "overview" }, "unavailable"],
    [{ kind: "capability-denied", capability: "private" }, "unavailable"],
    [{ kind: "not-found", resource: "site" }, "unavailable"],
    [{ kind: "not-found", resource: "funnel" }, "unavailable"],
    [{ kind: "not-found", resource: "visitor" }, "record_not_found"],
    [{ kind: "not-found", resource: "session" }, "record_not_found"],
    [{ kind: "not-found", resource: "event" }, "record_not_found"],
  ])("maps domain error %j without leaking private details", (error, code) => {
    expect(() => throwMcpAnalyticsError(error)).toThrow(code);
  });

  it("says which limit a query went over and what to narrow", () => {
    const describeLimit = (exceeded?: QueryLimitExceeded) => {
      try {
        throwMcpAnalyticsError({
          kind: "query-cost-exceeded",
          cost: 10_000,
          ...(exceeded ? { exceeded } : {}),
        });
      } catch (error) {
        return describeMcpError(error, "query");
      }
    };
    expect(
      describeLimit({
        resource: "events",
        limit: 50_000,
        actual: 81_234,
        fitsFromMs: Date.UTC(2026, 11, 8, 3),
      }),
    ).toMatchObject({
      code: "query_too_expensive",
      retryable: false,
      message: "The query has 81,234 events to read; the limit is 50,000.",
      recovery: expect.stringMatching(
        /shorter time range.*eventTargets.*From 2026-12-08T03:00:00.000Z on, the same query fits\.$/,
      ),
    });
    expect(
      describeLimit({
        resource: "visits",
        limit: 20_000,
        actual: 40_000,
        atLeast: true,
        beyondRange: true,
        reference: true,
      }),
    ).toMatchObject({
      message:
        "The comparison period has at least 40,000 visits to read; the limit is 20,000.",
      recovery: expect.stringContaining("time gte @range.start AND"),
    });
    expect(describeLimit()).toMatchObject({
      code: "query_too_expensive",
      message: "Reduce the time range, dimensions or query count.",
    });
  });
});
describe("MCP page snapshots", () => {
  const range = { kind: "preset", preset: "last_7_days" } as const;
  const identity = ["site", "s", "events"];
  it("rejects signed but malformed snapshots and future captures", async () => {
    const binding = await paginationBinding([
      "mcp-page-snapshot-v1",
      range,
      ...identity,
    ]);
    for (const payload of [
      null,
      [],
      { capturedAtMs: now, cursor: "" },
      { capturedAtMs: now + 1, cursor: "native" },
      { capturedAtMs: -1, cursor: "native" },
      { capturedAtMs: now, cursor: "native", extra: 1 },
    ]) {
      const token = await encodePageCursor(secrets, binding, payload);
      await expect(
        analyticsPageSnapshot(secrets, range, now, token, identity),
      ).rejects.toBeInstanceOf(InvalidCursorError);
    }
  });
  it("freezes the capture time and preserves non-page and absolute responses", async () => {
    const initial = await analyticsPageSnapshot(
      secrets,
      range,
      now,
      undefined,
      identity,
    );
    const page = await wrapAnalyticsPage(
      { items: [1], pagination: { nextCursor: "provider" } },
      initial,
    );
    const resumed = await analyticsPageSnapshot(
      secrets,
      range,
      now + 3600000,
      page.pagination.nextCursor,
      identity,
    );
    expect(resumed).toMatchObject({ capturedAtMs: now, cursor: "provider" });
    await expect(
      analyticsPageSnapshot(secrets, range, now, page.pagination.nextCursor, [
        "other",
      ]),
    ).rejects.toBeInstanceOf(InvalidCursorError);
    for (const value of [
      null,
      42,
      {},
      { pagination: null },
      { pagination: { nextCursor: null } },
    ])
      expect(await wrapAnalyticsPage(value, initial)).toEqual(value);
    const absolute = await analyticsPageSnapshot(
      secrets,
      {
        kind: "absolute",
        from: "2026-12-01T00:00:00Z",
        to: "2026-12-02T00:00:00Z",
      },
      now,
      "native",
      identity,
    );
    expect(absolute.cursor).toBe("native");
    expect(await absolute.wrapCursor("another")).toBe("another");
    expect(await initial.wrapCursor(null)).toBeNull();
    const absoluteRange = {
      kind: "absolute",
      from: "2026-12-01T00:00:00Z",
      to: "2026-12-02T00:00:00Z",
    } as const;
    const bound = await analyticsPageSnapshot(
      secrets,
      absoluteRange,
      now,
      undefined,
      ["key-one"],
      "test-external-v2",
      true,
    );
    const token = await bound.wrapCursor("native");
    expect(token).not.toBe("native");
    expect(
      await analyticsPageSnapshot(
        secrets,
        absoluteRange,
        now + 5000,
        token,
        ["key-one"],
        "test-external-v2",
        true,
      ),
    ).toMatchObject({ capturedAtMs: now, cursor: "native" });
    await expect(
      analyticsPageSnapshot(
        secrets,
        absoluteRange,
        now + 5000,
        token,
        ["key-two"],
        "test-external-v2",
        true,
      ),
    ).rejects.toBeInstanceOf(InvalidCursorError);
    await expect(
      analyticsPageSnapshot(
        secrets,
        absoluteRange,
        now + 5000,
        "native",
        ["key-one"],
        "test-external-v2",
        true,
      ),
    ).rejects.toBeInstanceOf(InvalidCursorError);
  });
});
describe("MCP resource validation", () => {
  const scope = ["analysis:read", "analysis:write"];
  const subject = { type: "site", id: "s" } as const;
  const context = {
    siteId: "s",
    teamId: "t",
    actorUserId: "u",
    grantId: "g",
    canManage: true,
  };
  it("rejects writes without management permission and invalid creation envelopes", async () => {
    const { env } = fixture();
    const filter = {
      action: "create",
      data: { name: "Filter", filterDsl: 'geo.country eq "JP"' },
    } as const;
    const annotation = {
      action: "create",
      data: { title: "Release", occurredAt: now },
    } as const;
    for (const [runner, input] of [
      [runSavedFilter, filter],
      [runAnnotation, annotation],
    ] as const) {
      await expect(
        runner(env, "save_resource", input, { ...context, canManage: false }),
      ).rejects.toThrow("denied");
      await expect(
        runner(env, "save_resource", { ...input, id: "existing" }, context),
      ).rejects.toThrow("invalid_input");
      await expect(
        runner(env, "save_resource", input, context),
      ).rejects.toThrow("invalid_input");
      await expect(runner(env, "get_resource", {}, context)).rejects.toThrow(
        "invalid_input",
      );
      await expect(
        runner(env, "get_resource", { id: "missing" }, context),
      ).rejects.toThrow("unavailable");
    }
    await expect(
      runSavedFilter(
        env,
        "save_resource",
        {
          ...filter,
          data: { name: "Invalid", filterDsl: "???" },
          dryRun: true,
        },
        context,
      ),
    ).rejects.toThrow("invalid_filter");
    const run = (name: Parameters<typeof runExtra>[0], args: unknown) =>
      runExtra(
        name,
        args,
        env,
        "t",
        async () => {},
        new AbortController().signal,
        now,
        "g",
        scope,
        "u",
      );
    await expect(
      run("search_records", {
        subject,
        type: "event",
        timeRange: {
          kind: "preset",
          preset: "today",
          timeZone: "Mars/Olympus",
        },
      }),
    ).rejects.toThrow("invalid_time_zone");
    await expect(
      run("search_records", {
        subject,
        type: "event",
        timeRange: { kind: "preset", preset: "last_30_days" },
      }),
    ).rejects.toThrow("invalid_range");
    const recordRange = { kind: "preset", preset: "today" };
    await expect(
      run("search_records", {
        subject,
        type: "event",
        timeRange: recordRange,
        eventKey: "unqualified",
      }),
    ).rejects.toThrow();
    await expect(
      run("search_records", {
        subject,
        type: "session",
        timeRange: recordRange,
        eventKey: "custom:news_error",
      }),
    ).rejects.toThrow("invalid_input");
    await expect(
      runExtra(
        "get_record",
        {
          subject,
          type: "event",
          id: "missing",
          timeRange: recordRange,
          includeRelated: true,
        },
        env,
        "t",
        async () => {},
        new AbortController().signal,
        now,
        "g",
        ["analytics_detail:read"],
      ),
    ).rejects.toThrow("denied");
    await expect(
      run("get_resource", {
        subject: { type: "personal" },
        type: "goal",
        id: "goal",
      }),
    ).rejects.toThrow("unsupported_subject");
    for (const [type, data] of [
      ["goal", { name: "Goal", filterDsl: 'geo.country eq "JP"' }],
      [
        "funnel",
        {
          name: "Funnel",
          progressionScope: "session",
          steps: [
            { id: "first", filterDsl: 'page.path eq "/"' },
            { id: "second", filterDsl: 'page.path eq "/done"' },
          ],
        },
      ],
    ] as const) {
      await expect(
        run("save_resource", {
          subject,
          type,
          action: "create",
          id: "existing",
          data,
        }),
      ).rejects.toThrow("invalid_input");
      await expect(
        run("save_resource", {
          subject,
          type,
          action: "create",
          dryRun: false,
          data,
        }),
      ).rejects.toThrow("invalid_input");
    }
  });
  it("paginates system task runs deterministically and validates signed keysets", async () => {
    const { db, env } = fixture();
    const insert = db.prepare(
      "INSERT INTO scheduled_task_runs(id,invocation_id,task_key,task_name,trigger_type,status,started_at_ms,expires_at) VALUES(?,?,'cleanup','Cleanup','cron','failed',?,unixepoch()+60)",
    );
    insert.run("a", "i-a", 2);
    insert.run("b", "i-b", 2);
    insert.run("c", "i-c", 1);
    db.prepare(
      "UPDATE scheduled_task_runs SET error_name = ?, error_message = ? WHERE id = ?",
    ).run("TimeoutError", "private diagnostic text", "a");
    const detail = await runExtra(
      "get_system_detail",
      { type: "task_run", id: "a" },
      env,
      "t",
      async () => {},
      new AbortController().signal,
      now,
      "g",
      ["system:read"],
      "u",
    );
    expect(detail).toMatchObject({ data: { reason_category: "timeout" } });
    expect(JSON.stringify(detail)).not.toContain("private diagnostic text");

    const query = {
      type: "task_runs",
      taskKey: "cleanup",
      status: "failed",
      limit: 1,
    };
    const call = (cursor?: string) =>
      runExtra(
        "query_system",
        { ...query, ...(cursor ? { cursor } : {}) },
        env,
        "t",
        async () => {},
        new AbortController().signal,
        now,
        "g",
        ["system:read"],
        "u",
      );
    const first = await call();
    expect(first).toMatchObject({
      data: [{ id: "a" }],
      pagination: { hasMore: true, nextCursor: expect.any(String) },
    });
    if (!("pagination" in first) || !first.pagination?.nextCursor)
      throw Error("missing cursor");
    const second = await call(first.pagination.nextCursor);
    expect(second).toMatchObject({
      data: [{ id: "b" }],
      pagination: { hasMore: true, nextCursor: expect.any(String) },
    });
    if (!("pagination" in second) || !second.pagination?.nextCursor)
      throw Error("missing cursor");
    expect(await call(second.pagination.nextCursor)).toMatchObject({
      data: [{ id: "c" }],
      pagination: { hasMore: false, nextCursor: null },
    });
    const binding = await paginationBinding([
      "mcp-system-runs-v1",
      "g",
      "cleanup",
      "failed",
    ]);
    for (const key of [
      null,
      { id: 4, startedAt: 1 },
      { id: "a", startedAt: 0.5 },
    ]) {
      await expect(
        call(await encodePageCursor(env, binding, key)),
      ).rejects.toBeInstanceOf(InvalidCursorError);
    }
  });
});

describe("resource concurrency checks", () => {
  const context = {
    siteId: "s",
    teamId: "t",
    actorUserId: "u",
    grantId: "g",
    canManage: true,
  };
  it("rejects ignored conditional mutations and preserves definitions", async () => {
    const { db, env } = fixture();
    const filter = await runSavedFilter(
      env,
      "save_resource",
      {
        action: "create",
        idempotencyKey: "filter-race",
        data: { name: "Filter", filterDsl: 'geo.country eq "JP"' },
      },
      context,
    );
    const annotation = await runAnnotation(
      env,
      "save_resource",
      {
        action: "create",
        idempotencyKey: "annotation-race",
        data: { title: "Annotation", occurredAt: now },
      },
      context,
    );
    if (
      !("data" in filter) ||
      !filter.data ||
      !("version" in filter) ||
      !filter.version ||
      !("data" in annotation) ||
      !annotation.data ||
      !("version" in annotation) ||
      !annotation.version
    )
      throw Error("missing resource");
    const f = filter.data.id;
    const a = annotation.data.id;
    const filterVersion = filter.version;
    const annotationVersion = annotation.version;
    db.exec(`
      CREATE TRIGGER ignore_filter_update BEFORE UPDATE ON saved_filters BEGIN SELECT RAISE(IGNORE); END;
      CREATE TRIGGER ignore_filter_delete BEFORE DELETE ON saved_filters BEGIN SELECT RAISE(IGNORE); END;
      CREATE TRIGGER ignore_annotation_update BEFORE UPDATE ON annotations BEGIN SELECT RAISE(IGNORE); END;
      CREATE TRIGGER ignore_annotation_delete BEFORE DELETE ON annotations BEGIN SELECT RAISE(IGNORE); END;
    `);
    await expect(
      runSavedFilter(
        env,
        "save_resource",
        {
          id: f,
          action: "update",
          expectedVersion: filterVersion,
          data: { name: "Changed" },
        },
        context,
      ),
    ).rejects.toThrow("conflict");
    await expect(
      runSavedFilter(
        env,
        "delete_resource",
        { id: f, confirmId: f, expectedVersion: filterVersion },
        context,
      ),
    ).rejects.toThrow("conflict");
    await expect(
      runAnnotation(
        env,
        "save_resource",
        {
          id: a,
          action: "update",
          expectedVersion: annotationVersion,
          data: { title: "Changed" },
        },
        context,
      ),
    ).rejects.toThrow("conflict");
    await expect(
      runAnnotation(
        env,
        "delete_resource",
        { id: a, confirmId: a, expectedVersion: annotationVersion },
        context,
      ),
    ).rejects.toThrow("conflict");
    await expect(
      runAnnotation(
        env,
        "save_resource",
        {
          id: a,
          action: "update",
          expectedVersion: annotationVersion,
          data: { title: "Dry run" },
          dryRun: true,
        },
        context,
      ),
    ).resolves.toMatchObject({
      valid: true,
      executed: false,
      version: annotationVersion,
      preview: {
        action: "update",
        type: "annotation",
        changes: [{ field: "title", before: "Annotation", after: "Dry run" }],
        versionReserved: false,
      },
    });
    expect(
      await runSavedFilter(env, "get_resource", { id: f }, context),
    ).toMatchObject({ version: filterVersion, data: { name: "Filter" } });
    expect(
      await runAnnotation(env, "get_resource", { id: a }, context),
    ).toMatchObject({
      version: annotationVersion,
      data: { title: "Annotation" },
    });
    db.exec(
      "DROP TRIGGER ignore_filter_update; DROP TRIGGER ignore_annotation_update; CREATE TRIGGER disappear_filter AFTER UPDATE ON saved_filters BEGIN DELETE FROM saved_filters WHERE id=NEW.id; END; DROP TRIGGER ignore_filter_delete;",
    );
    await expect(
      runSavedFilter(
        env,
        "save_resource",
        {
          id: f,
          action: "update",
          expectedVersion: filterVersion,
          data: { name: "Disappeared" },
        },
        context,
      ),
    ).rejects.toThrow("conflict");
  });
});

describe("shared analytics filter access", () => {
  const base = { kind: "oauth", scopes: ["analytics:read"] } as const;
  const elevated = {
    kind: "oauth",
    scopes: ["analytics:read", "event_schema:read", "analytics_detail:read"],
  } as const;
  const key = { kind: "apiKey", scopes: ["analytics:read"] } as const;
  it("allows ordinary page filters but does not expose private identifiers or URL fields to user grants", () => {
    for (const expression of [
      'page.path eq "/"',
      'page.title eq "Home"',
      'event.name eq "signup"',
      'geo.country eq "JP"',
    ]) {
      expect(() =>
        assertAnalyticsFilterAccess(parseApiV1FilterDsl(expression), base),
      ).not.toThrow();
    }
    for (const expression of [
      'user.id eq "secret"',
      'user.name eq "secret"',
      'page.query eq "token=secret"',
      'page.hash eq "secret"',
    ]) {
      const doc = parseApiV1FilterDsl(expression);
      expect(() => assertAnalyticsFilterAccess(doc, base)).toThrow();
      expect(() => assertAnalyticsFilterAccess(doc, elevated)).toThrow();
      expect(() => assertAnalyticsFilterAccess(doc, key)).not.toThrow();
    }
    const payload = parseApiV1FilterDsl('event.payload("/plan") eq "pro"');
    for (const scopes of [
      base.scopes,
      ["analytics:read", "event_schema:read"],
      ["analytics:read", "analytics_detail:read"],
    ]) {
      expect(() =>
        assertAnalyticsFilterAccess(payload, { kind: "oauth", scopes }),
      ).toThrow();
    }
    expect(() => assertAnalyticsFilterAccess(payload, elevated)).not.toThrow();
    expect(analyticsFilterFieldsForPrincipal(base).has("page.path")).toBe(true);
    expect(analyticsFilterFieldsForPrincipal(base).has("event.payload")).toBe(
      false,
    );
  });
  it.each([
    'event.key eq "custom:signup"',
    'event.source eq "browser"',
    'EVENT { $.key eq "custom:signup" } exists',
    'EVENT { NOT ($.source eq "browser") OR $.name eq "purchase" } exists',
    'SESSION { count(EVENT { $.key eq "custom:signup" }) gte 1 } exists',
    'window(EVENT, @range.start, [0d, 1d]) { $.source eq "browser" } exists',
    'first(window(EVENT, @range.start, [0d, 1d])).source eq "browser"',
    "sequence([EVENT, EVENT]) { $same($.key) } exists",
  ])(
    "requires explicit field access for Event identity in %s",
    (expression) => {
      const doc = parseApiV1FilterDsl(expression);
      const exploreFields = new Set([
        ...analyticsFilterFieldsForPrincipal(base),
        "event.key",
        "event.source",
      ]);

      expect(() => assertAnalyticsFilterAccess(doc, base)).toThrow(
        /not allowed/,
      );
      expect(() => assertAnalyticsFilterAccess(doc, elevated)).toThrow(
        /not allowed/,
      );
      expect(() => assertAnalyticsFilterAccess(doc, key)).not.toThrow();
      expect(() =>
        assertFilterAudience(
          doc,
          analyticsFilterRegistry,
          "api-v1",
          exploreFields,
        ),
      ).not.toThrow();
      expect(() =>
        assertFilterAudience(doc, analyticsFilterRegistry, "public-share"),
      ).toThrow(/not allowed/);
    },
  );

  it.each([
    'EVENT { $.payload("/plan") eq "pro" } exists',
    'window(EVENT, @range.start, [0d, 1d]) { $.payload("/plan") eq "pro" } exists',
    'sequence([EVENT, EVENT]) { $same($.payload("/plan")) } exists',
  ])(
    "requires payload access for Event current payload in %s",
    (expression) => {
      const doc = parseApiV1FilterDsl(expression);
      for (const scopes of [
        base.scopes,
        ["analytics:read", "event_schema:read"],
        ["analytics:read", "analytics_detail:read"],
      ]) {
        const principal = { kind: "oauth", scopes } as const;
        const exploreFields = new Set([
          ...analyticsFilterFieldsForPrincipal(principal),
          "event.key",
          "event.source",
        ]);
        expect(() => assertAnalyticsFilterAccess(doc, principal)).toThrow(
          /not allowed/,
        );
        expect(() =>
          assertFilterAudience(
            doc,
            analyticsFilterRegistry,
            "api-v1",
            exploreFields,
          ),
        ).toThrow(/not allowed/);
      }
      expect(() => assertAnalyticsFilterAccess(doc, elevated)).not.toThrow();
      expect(() => assertAnalyticsFilterAccess(doc, key)).not.toThrow();
      expect(() =>
        assertFilterAudience(doc, analyticsFilterRegistry, "public-share"),
      ).toThrow(/not allowed/);
    },
  );

  it.each([
    'EVENT { $.name eq "signup" } exists',
    'PAGE { $.path eq "/" } exists',
    'SESSION { count(PAGE { $.path eq "/" }) gte 1 } exists',
  ])("preserves legacy selectors in %s", (expression) => {
    expect(() =>
      assertAnalyticsFilterAccess(parseApiV1FilterDsl(expression), base),
    ).not.toThrow();
  });

  it("validates saved filter writes against the same field policy", async () => {
    const { env } = fixture();
    const context = {
      siteId: "s",
      teamId: "t",
      actorUserId: "u",
      grantId: "g",
      canManage: true,
      scopes: base.scopes,
    };
    const create = (filterDsl: string) =>
      runSavedFilter(
        env,
        "save_resource",
        { action: "create", dryRun: true, data: { name: "Test", filterDsl } },
        context,
      );
    await expect(create('page.path eq "/"')).resolves.toMatchObject({
      valid: true,
      executed: false,
      preview: {
        action: "create",
        type: "saved_filter",
        versionReserved: false,
        validation: "configuration_only",
        changes: expect.arrayContaining([
          { field: "name", before: null, after: "Test" },
          { field: "visibility", before: null, after: "private" },
          { field: "scopePreference", before: null, after: "auto" },
          { field: "filterDsl", before: null, after: 'page.path eq "/"' },
        ]),
      },
    });
    await expect(create('user.id eq "secret"')).rejects.toThrow(
      "invalid_filter",
    );
    await expect(create('event.payload("/plan") eq "pro"')).rejects.toThrow(
      "invalid_filter",
    );
  });
});

describe("bounded resource previews", () => {
  it("reports exact changes and explicitly truncates large values", () => {
    const long = "x".repeat(3000);
    const result = previewResourceUpdate(
      "funnel",
      { name: "Old", description: "unchanged", steps: [] },
      {
        name: "New",
        description: "unchanged",
        steps: [{ id: "step", filterDsl: long }],
      },
      "revision",
    );
    expect(result).toMatchObject({
      valid: true,
      executed: false,
      version: "revision",
      preview: {
        action: "update",
        versionReserved: false,
        changes: [
          { field: "name", before: "Old", after: "New" },
          {
            field: "steps",
            before: [],
            after: {
              truncated: true,
              jsonLength: expect.any(Number),
              jsonPrefix: expect.any(String),
            },
          },
        ],
      },
    });
    expect(JSON.stringify(result)).not.toContain(long);
  });
});

describe("MCP result field projection", () => {
  it.each([null, 1, "text", []])(
    "rejects non-object result selection on %j",
    (value) => {
      expect(() => projectQueryResult(value, ["items"])).toThrow(
        "invalid_input",
      );
      expect(projectQueryResult(value, undefined)).toEqual(value);
    },
  );

  it("keeps pagination even for empty or nested page projections", () => {
    const pagination = { hasMore: true, nextCursor: "cursor" };
    expect(projectQueryResult({ items: [1], pagination }, [])).toEqual({
      pagination,
    });
    expect(
      projectQueryResult(
        { field: "country", data: { items: [1], pagination } },
        ["field"],
      ),
    ).toEqual({ field: "country", data: { pagination } });
    expect(
      projectQueryResult(
        { field: "country", data: { items: [1], pagination } },
        ["data"],
      ),
    ).toEqual({ data: { items: [1], pagination } });
    expect(() => projectQueryResult({ value: 1 }, ["constructor"])).toThrow(
      "invalid_input",
    );
  });
});

describe("MCP site resource operations", () => {
  const subject = { type: "site", id: "s" } as const;
  const allScopes = ["analysis:read", "analysis:write", "journey:read"];
  function harness(scopes: readonly string[] = allScopes) {
    const { db, env } = fixture();
    const run = async (
      name: Parameters<typeof runExtra>[0],
      args: unknown,
      at = Date.now(),
    ) =>
      (await runExtra(
        name,
        args,
        env,
        "t",
        async () => {},
        new AbortController().signal,
        at,
        "g",
        scopes,
        "u",
      )) as Record<string, any>;
    return { db, env, run };
  }

  it("walks a goal through preview, create, update and delete", async () => {
    const { env, run } = harness();
    const data = { name: " Japan ", filterDsl: 'geo.country eq "JP"' };
    const create = { subject, type: "goal", action: "create", data };
    expect(await run("save_resource", create)).toMatchObject({
      executed: false,
    });
    await expect(
      run("save_resource", { ...create, id: "existing" }),
    ).rejects.toThrow("invalid_input");
    await expect(
      run("save_resource", { ...create, dryRun: false }),
    ).rejects.toThrow("invalid_input");
    const created = await run("save_resource", {
      ...create,
      dryRun: false,
      idempotencyKey: "goal-create-1",
    });
    const id = created.data.id as string;
    expect(created.data.name).toBe("Japan");
    await expect(
      run("get_resource", { subject, type: "goal", id: "missing" }),
    ).rejects.toThrow("unavailable");
    expect(await run("get_resource", { subject, type: "goal", id })).toEqual({
      data: created.data,
      version: created.version,
    });
    const readWithKey = toolsFor(
      env,
      {
        kind: "apiKey",
        keyId: "k",
        teamId: "t",
        siteIds: [],
        scopes: ["analytics:read", "analysis:read"],
      },
      new AbortController().signal,
    );
    await expect(
      readWithKey("get_resource", { subject, type: "goal", id }),
    ).resolves.toEqual({ data: created.data, version: created.version });
    await expect(
      readWithKey("get_resource", { subject, type: "notification_rule", id }),
    ).rejects.toThrow("denied");
    const update = { subject, type: "goal", action: "update", id };
    await expect(
      run("save_resource", {
        ...update,
        expectedVersion: "stale",
        data: { name: "Other" },
      }),
    ).rejects.toThrow("conflict");
    expect(
      await run("save_resource", {
        ...update,
        expectedVersion: created.version,
        data: { name: "   " },
      }),
    ).toMatchObject({ executed: false });
    const updated = await run("save_resource", {
      ...update,
      expectedVersion: created.version,
      dryRun: false,
      data: { name: "Japan visits" },
    });
    expect(updated.data.name).toBe("Japan visits");
    expect(updated.version).not.toBe(created.version);
    const remove = { subject, type: "goal", id };
    expect(await run("delete_resource", remove)).toEqual({
      preview: true,
      id,
      name: "Japan visits",
      version: updated.version,
    });
    await expect(
      run("delete_resource", {
        ...remove,
        confirmId: id,
        expectedVersion: created.version,
      }),
    ).rejects.toThrow("conflict");
    expect(
      await run("delete_resource", {
        ...remove,
        confirmId: id,
        expectedVersion: updated.version,
      }),
    ).toEqual({ archived: true, id });
    await expect(
      run("get_resource", { subject, type: "goal", id }),
    ).rejects.toThrow("unavailable");
  });

  it("walks a funnel through preview, create, update and delete", async () => {
    const { run } = harness();
    const data = {
      name: "Checkout",
      progressionScope: "session",
      steps: [
        { id: "first", filterDsl: 'page.path eq "/"' },
        { id: "second", filterDsl: 'page.path eq "/done"' },
      ],
    };
    const create = { subject, type: "funnel", action: "create", data };
    expect(await run("save_resource", create)).toMatchObject({
      executed: false,
    });
    await expect(
      run("save_resource", {
        ...create,
        data: {
          ...data,
          steps: data.steps.map((step) => ({ ...step, filterDsl: "???" })),
        },
      }),
    ).rejects.toThrow("invalid_input");
    const created = await run("save_resource", {
      ...create,
      dryRun: false,
      idempotencyKey: "funnel-create-1",
    });
    const id = created.data.id as string;
    await expect(
      run("get_resource", { subject, type: "funnel", id: "missing" }),
    ).rejects.toThrow("unavailable");
    expect(await run("get_resource", { subject, type: "funnel", id })).toEqual({
      data: created.data,
      version: created.version,
    });
    const update = {
      subject,
      type: "funnel",
      action: "update",
      id,
      expectedVersion: created.version,
    };
    await expect(
      run("save_resource", {
        ...update,
        data: {
          steps: [
            { id: "first", filterDsl: "???" },
            { id: "second", filterDsl: "???" },
          ],
        },
      }),
    ).rejects.toThrow("invalid_input");
    expect(
      await run("save_resource", { ...update, data: { name: "Buy" } }),
    ).toMatchObject({ executed: false });
    const updated = await run("save_resource", {
      ...update,
      dryRun: false,
      data: { name: "Buy" },
    });
    expect(updated.data.name).toBe("Buy");
    const remove = { subject, type: "funnel", id };
    expect(await run("delete_resource", remove)).toMatchObject({
      preview: true,
      name: "Buy",
    });
    await expect(
      run("delete_resource", {
        ...remove,
        confirmId: "other",
        expectedVersion: updated.version,
      }),
    ).rejects.toThrow("conflict");
    expect(
      await run("delete_resource", {
        ...remove,
        confirmId: id,
        expectedVersion: updated.version,
      }),
    ).toEqual({ archived: true, id });
  });

  it("reads site, project and system metadata and refuses the rest", async () => {
    const { db, run } = harness();
    expect(
      await run("get_resource", { subject, type: "site", id: "s" }),
    ).toMatchObject({ data: { id: "s", domain: "site.example.org" } });
    expect(
      await run("get_resource", { subject, type: "project", id: "s" }),
    ).toMatchObject({ data: { id: "s" } });
    for (const args of [
      { subject, type: "site", id: "other" },
      { subject, type: "project", id: "other" },
      { subject, type: "site", id: "s", includeConfig: true },
      { subject, type: "tracking_settings", id: "s" },
    ])
      await expect(run("get_resource", args)).rejects.toThrow("denied");
    for (const name of [
      "get_tracking_setup",
      "verify_tracking",
      "create_site",
      "update_site",
      "update_site_settings",
    ] as const)
      await expect(run(name, { subject })).rejects.toThrow("denied");
    db.exec(
      "INSERT INTO scheduled_task_runs(id,invocation_id,task_key,task_name,trigger_type,scope_type,status,started_at_ms,expires_at) VALUES('r','i','cleanup','Cleanup','cron','system','success',1,unixepoch()+60)",
    );
    expect(
      await run("get_system_detail", { type: "task_run", id: "r" }),
    ).toMatchObject({ data: { id: "r", status: "success" } });
    await expect(
      run("get_system_detail", { type: "task_run", id: "none" }),
    ).rejects.toThrow("unavailable");
    expect(await run("query_system", { type: "tasks" })).toHaveProperty("data");
  });

  it("gives team keys site and project definitions only with site:read", async () => {
    const { env } = harness();
    const as = (...scopes: string[]) =>
      toolsFor(
        env,
        { kind: "apiKey", keyId: "k", teamId: "t", siteIds: [], scopes },
        new AbortController().signal,
      );
    const site = { subject, type: "site", id: "s" };
    const project = { subject, type: "project", id: "s" };
    const reader = as("analytics:read", "site:read");
    expect(await reader("discover", { type: "project" })).toMatchObject({
      items: [expect.objectContaining({ id: "s" })],
    });
    for (const args of [site, project])
      expect(await reader("get_resource", args)).toMatchObject({
        data: { id: "s" },
      });
    await expect(
      reader("get_resource", { subject, type: "goal", id: "g" }),
    ).rejects.toThrow("denied");

    const analyst = as("analytics:read", "analysis:read");
    // A site ID is where every query starts, so listing sites stays open.
    expect(await analyst("discover", { type: "site" })).toMatchObject({
      sites: [expect.objectContaining({ id: "s" })],
    });
    await expect(analyst("discover", { type: "project" })).rejects.toThrow(
      "denied",
    );
    for (const args of [
      site,
      project,
      { ...site, view: "both", timeRange: { preset: "last_7_days" } },
    ])
      await expect(analyst("get_resource", args)).rejects.toThrow("denied");
    expect(
      resourceOperationScope("get_resource", { ...site, view: "data" }),
    ).toBe("analytics:read");
  });

  it("lists and reads journey records without private fields", async () => {
    const { db, env, run } = harness();
    const now = Date.now();
    db.exec(
      "INSERT OR IGNORE INTO site_identities(site_pk,site_id) VALUES(1,'s')",
    );
    const visit = db.prepare(
      `INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,user_id,user_name,started_at,last_activity_at,duration_ms,status,
        pathname,query_string,hash_fragment,title,hostname,referrer_url,referrer_host,country,region,city,as_organization,device_type)
       VALUES(1,'s',?1,'session','visitor','secret-user','secret-name',?2,?2,100,'complete',
        ?3,'secret-query','secret-hash','secret-title','site.example.org',?4,?5,'JP','secret-region','secret-city','secret-network','mobile')`,
    );
    const start = now - 60_000;
    visit.run(
      "visit-1",
      start,
      "/list",
      "https://search.example/secret-referrer",
      "search.example",
    );
    // Activity before the range counts neither in a list nor in a record.
    visit.run(
      "visit-old",
      start - 20 * 86_400_000,
      "/old",
      "https://old.example/",
      "old.example",
    );
    // An older row may still have a query string in its path.
    visit.run("visit-2", start + 1000, "/item?secret-inline", "", "");
    db.exec(`INSERT INTO event_names(id,site_pk,name) VALUES(1,1,'signup');
      INSERT INTO events(site_pk,event_id,visit_id,event_name_id,occurred_at,received_at,source,properties_json,node_count,payload_bytes)
        VALUES(1,'event-1','visit-2',1,${start + 2000},${start + 2000},'browser','{"a":"secret-value"}',2,20)`);
    const timeRange = { kind: "preset", preset: "last_7_days" } as const;
    const search = (input: Record<string, unknown>) =>
      run("search_records", { subject, timeRange, ...input });
    const visitor = {
      visitorId: "visitor",
      firstSeenAt: start,
      lastSeenAt: start + 1000,
      sessions: 1,
      views: 2,
      referrerHost: "search.example",
      country: "JP",
      deviceType: "mobile",
    };
    const session = {
      sessionId: "session",
      startedAt: start,
      endedAt: expect.any(Number),
      durationMs: expect.any(Number),
      views: 2,
      events: 1,
      entryPath: "/list",
      referrerHost: "search.example",
      country: "JP",
      deviceType: "mobile",
    };
    const visitors = await search({ type: "visitor" });
    expect(visitors.data).toEqual([visitor]);
    const sessions = await search({ type: "session", page: { limit: 5 } });
    expect(sessions.data).toEqual([session]);
    expect(
      await search({
        type: "session",
        relatedTo: { type: "visitor", id: "visitor" },
      }),
    ).toMatchObject({ data: [session] });
    const seen = [visitors, sessions];
    for (const type of ["visitor", "session"] as const) {
      const events = await search({
        type: "event",
        relatedTo: { type, id: type },
      });
      // The pages and events of one visitor in order, newest first.
      expect(events.data).toEqual([
        {
          id: "event-1",
          kind: "custom",
          eventName: "signup",
          occurredAt: start + 2000,
          pathname: "/item",
        },
        {
          id: "visit-2",
          kind: "pageview",
          eventName: "pageview",
          occurredAt: start + 1000,
          pathname: "/item",
        },
        {
          id: "visit-1",
          kind: "pageview",
          eventName: "pageview",
          occurredAt: start,
          pathname: "/list",
        },
      ]);
      seen.push(events);
    }
    // A list of events without a visitor or session stays as it was.
    const standalone = await search({ type: "event" });
    expect(standalone.data).toEqual([
      { eventId: "event-1", eventName: "signup", occurredAt: start + 2000 },
    ]);
    await expect(
      search({
        type: "visitor",
        relatedTo: { type: "session", id: "session" },
      }),
    ).rejects.toThrow("invalid_input");
    const read = (type: string, id: string) =>
      run("get_record", { subject, timeRange, type, id });
    expect((await read("visitor", "visitor")).data).toEqual(visitor);
    expect((await read("session", "session")).data).toEqual(session);
    const event = {
      eventId: "event-1",
      eventName: "signup",
      occurredAt: start + 2000,
    };
    expect((await read("event", "event-1")).data).toEqual({
      ...event,
      pathname: "/item",
    });
    // The id of a page view in a timeline can be read as well.
    const view = {
      eventId: "visit-2",
      kind: "pageview",
      eventName: "pageview",
      occurredAt: start + 1000,
      pathname: "/item",
    };
    expect((await read("event", "visit-2")).data).toEqual(view);
    const related = await run("get_record", {
      subject,
      timeRange,
      type: "event",
      id: "visit-2",
      includeRelated: true,
    });
    expect(related.data).toEqual({
      ...view,
      sessionId: "session",
      visitorId: "visitor",
      visitId: "visit-2",
    });
    expect(JSON.stringify([...seen, related])).not.toContain("secret");
    // Without journey access an event has no path and a page view is unknown.
    const eventsOnly = (id: string) =>
      runExtra(
        "get_record",
        { subject, timeRange, type: "event", id },
        env,
        "t",
        async () => {},
        new AbortController().signal,
        now,
        "g",
        ["analytics:read", "analytics_detail:read"],
      );
    expect(await eventsOnly("event-1")).toMatchObject({ data: event });
    expect(JSON.stringify(await eventsOnly("event-1"))).not.toContain("/item");
    await expect(eventsOnly("visit-2")).rejects.toThrow("record_not_found");
    for (const type of ["visitor", "session", "event"])
      await expect(read(type, "m".repeat(128))).rejects.toThrow(
        "record_not_found",
      );
    for (const type of ["session", "event"])
      await expect(
        search({ type, relatedTo: { type: "visitor", id: "missing" } }),
      ).rejects.toThrow("record_not_found");
  });

  it("reads a visitor or session that only a server event shows in the range", async () => {
    const { db, run } = harness();
    const now = Date.now();
    const old = now - 20 * 86_400_000;
    db.exec(`INSERT OR IGNORE INTO site_identities(site_pk,site_id) VALUES(1,'s');
      INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,started_at,last_activity_at,status,pathname,hostname,country)
        VALUES(1,'s','visit-old','session','visitor',${old},${old},'complete','/old','site.example.org','JP');
      INSERT INTO event_names(id,site_pk,name) VALUES(1,1,'renewed');
      INSERT INTO events(site_pk,event_id,event_name_id,occurred_at,received_at,source,session_id,visitor_id,node_count,payload_bytes)
        VALUES(1,'event-1',1,${now - 1000},${now - 1000},'server','session','visitor',1,2)`);
    const request = {
      subject,
      timeRange: { kind: "preset", preset: "last_7_days" },
    };
    for (const type of ["visitor", "session"]) {
      const list = await run("search_records", { ...request, type });
      expect(list.data).toHaveLength(1);
      const record = await run("get_record", { ...request, type, id: type });
      expect(record.data).toEqual(list.data[0]);
    }
  });

  it("reports same-ID list/detail parity for mixed PV and direct-event visitors and sessions across search_records and get_record", async () => {
    const { db, run } = harness();
    const windowStart = now - 3_600_000;
    const windowEnd = now;
    const visitAt = windowStart + 600_000;
    const directStartAt = windowStart + 1_000_000;
    const directEndAt = directStartAt + 300_000;
    const shortDirectStartAt = windowStart + 1_500_000;
    const shortDirectEndAt = shortDirectStartAt + 400;
    const zeroDwellVisitAt = windowStart + 1_800_000;
    db.exec(`INSERT OR IGNORE INTO site_identities(site_pk,site_id) VALUES(1,'s'),(2,'other');
      INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,started_at,last_activity_at,ended_at,duration_ms,status,pathname,hostname,referrer_host,country,device_type)
        VALUES(1,'s','visit-1','session-visit','visitor-mixed',${visitAt},${visitAt + 10_000},${visitAt + 10_000},10000,'complete','/home','site.example.org','search.example','JP','mobile'),
              (1,'s','visit-zero-dwell','session-zero-dwell','visitor-zero-dwell',${zeroDwellVisitAt},${zeroDwellVisitAt + 25_000},${zeroDwellVisitAt + 25_000},0,'complete','/pricing','site.example.org','docs.example','US','desktop'),
              (1,'s','visit-at-end','session-at-end','visitor-mixed',${windowEnd},${windowEnd + 5_000},${windowEnd + 5_000},5000,'complete','/excluded','site.example.org','search.example','JP','mobile'),
              (2,'other','visit-other-site','session-other-site','visitor-mixed',${visitAt + 5_000},${visitAt + 9_000},${visitAt + 9_000},4000,'complete','/other','other.example.org','other.example','DE','desktop');
      INSERT INTO event_names(id,site_pk,name) VALUES(1,1,'renewed'),(2,2,'renewed');
      INSERT INTO events(site_pk,event_id,event_name_id,occurred_at,received_at,source,session_id,visitor_id,node_count,payload_bytes)
        VALUES(1,'direct-1',1,${directStartAt},${directStartAt},'server','session-direct','visitor-mixed',1,2),
              (1,'direct-2',1,${directEndAt},${directEndAt},'server','session-direct','visitor-mixed',1,2),
              (1,'direct-short-1',1,${shortDirectStartAt},${shortDirectStartAt},'server','session-direct-short','visitor-direct-only',1,2),
              (1,'direct-short-2',1,${shortDirectEndAt},${shortDirectEndAt},'server','session-direct-short','visitor-direct-only',1,2),
              (1,'direct-at-end',1,${windowEnd},${windowEnd},'server','session-direct','visitor-mixed',1,2),
              (2,'direct-other-site',2,${directEndAt + 10_000},${directEndAt + 10_000},'server','session-direct-other','visitor-mixed',1,2)`);
    const request = {
      subject,
      timeRange: {
        kind: "absolute" as const,
        from: new Date(windowStart).toISOString(),
        to: new Date(windowEnd).toISOString(),
      },
    };

    const visitorList = await run("search_records", {
      ...request,
      type: "visitor",
    });
    const visitor = await run("get_record", {
      ...request,
      type: "visitor",
      id: "visitor-mixed",
    });
    const expectedMixedVisitor = {
      visitorId: "visitor-mixed",
      firstSeenAt: visitAt,
      lastSeenAt: directEndAt,
      sessions: 2,
      views: 1,
      referrerHost: "search.example",
      country: "JP",
      deviceType: "mobile",
    };
    expect(visitor.data).toEqual(expectedMixedVisitor);
    expect(
      (visitorList.data as Array<{ visitorId: string }>).find(
        (row) => row.visitorId === "visitor-mixed",
      ),
    ).toEqual(visitor.data);

    const directOnlyVisitor = await run("get_record", {
      ...request,
      type: "visitor",
      id: "visitor-direct-only",
    });
    expect(
      (visitorList.data as Array<{ visitorId: string }>).find(
        (row) => row.visitorId === "visitor-direct-only",
      ),
    ).toEqual(directOnlyVisitor.data);
    expect(directOnlyVisitor.data).toEqual({
      visitorId: "visitor-direct-only",
      firstSeenAt: shortDirectStartAt,
      lastSeenAt: shortDirectEndAt,
      sessions: 1,
      views: 0,
      referrerHost: null,
      country: null,
      deviceType: null,
    });

    const sessionList = await run("search_records", {
      ...request,
      type: "session",
    });
    const relatedSessionList = await run("search_records", {
      ...request,
      type: "session",
      relatedTo: { type: "visitor", id: "visitor-mixed" },
    });

    const directSession = await run("get_record", {
      ...request,
      type: "session",
      id: "session-direct",
    });
    expect(directSession.data).toEqual({
      sessionId: "session-direct",
      startedAt: directStartAt,
      endedAt: directEndAt,
      durationMs: 300_000,
      views: 0,
      events: 2,
      entryPath: null,
      referrerHost: null,
      country: null,
      deviceType: null,
    });

    const shortDirectSession = await run("get_record", {
      ...request,
      type: "session",
      id: "session-direct-short",
    });
    expect(shortDirectSession.data).toEqual({
      sessionId: "session-direct-short",
      startedAt: shortDirectStartAt,
      endedAt: shortDirectEndAt,
      durationMs: 400,
      views: 0,
      events: 2,
      entryPath: null,
      referrerHost: null,
      country: null,
      deviceType: null,
    });

    const visitSession = await run("get_record", {
      ...request,
      type: "session",
      id: "session-visit",
    });
    expect(visitSession.data).toEqual({
      sessionId: "session-visit",
      startedAt: visitAt,
      endedAt: visitAt + 10_000,
      durationMs: 10_000,
      views: 1,
      events: 0,
      entryPath: "/home",
      referrerHost: "search.example",
      country: "JP",
      deviceType: "mobile",
    });

    const zeroDwellSession = await run("get_record", {
      ...request,
      type: "session",
      id: "session-zero-dwell",
    });
    expect(zeroDwellSession.data).toEqual({
      sessionId: "session-zero-dwell",
      startedAt: zeroDwellVisitAt,
      endedAt: zeroDwellVisitAt + 25_000,
      durationMs: 0,
      views: 1,
      events: 0,
      entryPath: "/pricing",
      referrerHost: "docs.example",
      country: "US",
      deviceType: "desktop",
    });

    const sessionsById = new Map(
      (sessionList.data as Array<{ sessionId: string }>).map((row) => [
        row.sessionId,
        row,
      ]),
    );
    expect(sessionsById.get("session-direct")).toEqual(directSession.data);
    expect(sessionsById.get("session-direct-short")).toEqual(
      shortDirectSession.data,
    );
    expect(sessionsById.get("session-visit")).toEqual(visitSession.data);
    expect(sessionsById.get("session-zero-dwell")).toEqual(
      zeroDwellSession.data,
    );
    expect(sessionsById.has("session-at-end")).toBe(false);
    expect(sessionsById.has("session-other-site")).toBe(false);
    expect(sessionsById.has("session-direct-other")).toBe(false);

    expect(relatedSessionList.data).toEqual([
      directSession.data,
      visitSession.data,
    ]);
  });

  it("requires journey access for visitor records", async () => {
    const { run } = harness(["analytics_detail:read"]);
    await expect(
      run("search_records", {
        subject,
        type: "visitor",
        timeRange: { kind: "preset", preset: "today" },
      }),
    ).rejects.toThrow("denied");
  });
});

it("provides safe bounded diagnostics without exposing provider details", () => {
  expect(
    describeMcpError(Error("private provider detail"), "query"),
  ).toMatchObject({
    code: "unavailable",
    retryable: false,
  });
  expect(describeMcpError(Error("deadline_exceeded"), "query")).toMatchObject({
    code: "deadline_exceeded",
    retryable: true,
  });
  const overload = describeMcpError(
    Error("D1_ERROR: D1 DB is overloaded. Too many requests queued."),
    "query",
  );
  expect(overload).toMatchObject({
    code: "temporarily_unavailable",
    retryable: true,
    message: expect.stringContaining("repeat the same request"),
  });
  expect(JSON.stringify(overload)).not.toContain("queued");
  // A change may be saved although its result could not be read.
  const save = (tool: string, args: object) =>
    describeMcpError(Error("temporarily_unavailable"), tool, args);
  for (const [tool, args] of [
    ["save_resource", { action: "update", dryRun: false }],
    [
      "save_resource",
      { action: "update", dryRun: false, idempotencyKey: "key-1234" },
    ],
    ["update_site", { dryRun: false }],
    ["delete_resource", { id: "a", confirmId: "a" }],
  ] as const)
    expect(save(tool, args)).toMatchObject({
      code: "temporarily_unavailable",
      retryable: false,
      message: expect.stringContaining("may already be saved"),
    });
  for (const [tool, args] of [
    ["save_resource", { action: "update", dryRun: true }],
    ["save_resource", { action: "update" }],
    ["save_resource", { action: "create", dryRun: false }],
    ["create_site", { dryRun: false }],
    ["delete_resource", { id: "a" }],
  ] as const)
    expect(save(tool, args)).toMatchObject({ retryable: true });
});

it("identifies an invalid result projection by index without echoing it", () => {
  try {
    projectQueryResult({ current: 1 }, ["current", "unknown_private_key"]);
    throw Error("expected projection rejection");
  } catch (error) {
    const description = describeMcpError(error, "query", {
      type: "traffic",
    });
    expect(description).toMatchObject({
      code: "invalid_input",
      issues: [{ path: ["resultFields", 1], reason: "unknown_result_field" }],
    });
    expect(JSON.stringify(description)).not.toContain("unknown_private_key");
  }
});

it("preserves strict discriminated unions and unrecognized_keys diagnostics on update_site_settings and query_system schemas", () => {
  expect(extra.update_site_settings.schema.def.type).toBe("union");
  expect(extra.query_system.schema.def.type).toBe("union");

  const baseSettings = {
    subject: { type: "site", id: "s" },
    id: "s",
    expectedVersion: "v1",
  };
  const mismatched = extra.update_site_settings.schema.safeParse({
    ...baseSettings,
    type: "tracking",
    data: { euMode: true },
  });
  expect(mismatched.success).toBe(false);
  if (!mismatched.success) {
    expect(
      describeMcpError(mismatched.error, "update_site_settings"),
    ).toMatchObject({
      code: "invalid_params",
      issues: expect.arrayContaining([
        { path: ["data"], reason: "unrecognized_keys" },
      ]),
    });
  }

  const unknownTop = extra.update_site_settings.schema.safeParse({
    ...baseSettings,
    type: "privacy",
    data: { euMode: true },
    unexpected: true,
  });
  expect(unknownTop.success).toBe(false);
  if (!unknownTop.success) {
    expect(
      describeMcpError(unknownTop.error, "update_site_settings"),
    ).toMatchObject({
      code: "invalid_params",
      issues: [{ path: [], reason: "unrecognized_keys" }],
    });
  }

  const invalidBlocking = extra.update_site_settings.schema.safeParse({
    ...baseSettings,
    type: "blocking",
    data: { notAField: ["x"] },
  });
  expect(invalidBlocking.success).toBe(false);

  for (const field of [
    { taskKey: "visit_hourly_rollup" },
    { status: "failed" },
    { limit: 1 },
    { cursor: "opaque" },
    { extra: true },
  ] as const) {
    const key = Object.keys(field)[0]!;
    const invalid = extra.query_system.schema.safeParse({
      type: "tasks",
      ...field,
    });
    expect(invalid.success, key).toBe(false);
    if (!invalid.success) {
      expect(describeMcpError(invalid.error, "query_system")).toMatchObject({
        code: "invalid_params",
        issues: [{ path: [], reason: "unrecognized_keys" }],
      });
    }
  }

  expect(extra.query_system.schema.parse({ type: "tasks" })).toEqual({
    type: "tasks",
  });
  expect(extra.query_system.schema.parse({ type: "task_runs" })).toEqual({
    type: "task_runs",
    limit: 20,
  });
  expect(
    extra.query_system.schema.parse({
      type: "task_runs",
      taskKey: "visit_hourly_rollup",
      status: "failed",
      limit: 10,
      cursor: "opaque",
    }),
  ).toEqual({
    type: "task_runs",
    taskKey: "visit_hourly_rollup",
    status: "failed",
    limit: 10,
    cursor: "opaque",
  });
});
