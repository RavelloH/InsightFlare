// @vitest-environment node
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import type { AnalyticsDomainError } from "@/lib/edge/analytics/contract";
import type { Env } from "@/lib/edge/types";
import { runAnnotation } from "@/lib/mcp/annotation-resource";
import { mcpErrorCode, throwMcpAnalyticsError } from "@/lib/mcp/errors";
import { runExtra } from "@/lib/mcp/operations";
import { mcpPageSnapshot, wrapMcpPage } from "@/lib/mcp/page-snapshot";
import { runSavedFilter } from "@/lib/mcp/saved-filter-resource";
import {
  encodePageCursor,
  InvalidCursorError,
  paginationBinding,
} from "@/lib/pagination";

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
    [{ kind: "capability-denied", capability: "private" }, "unavailable"],
    [{ kind: "not-found", resource: "site" }, "unavailable"],
  ])("maps domain error %j without leaking private details", (error, code) => {
    expect(() => throwMcpAnalyticsError(error)).toThrow(code);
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
        mcpPageSnapshot(secrets, range, now, token, identity),
      ).rejects.toBeInstanceOf(InvalidCursorError);
    }
  });
  it("freezes the capture time and preserves non-page and absolute responses", async () => {
    const initial = await mcpPageSnapshot(
      secrets,
      range,
      now,
      undefined,
      identity,
    );
    const page = await wrapMcpPage(
      { items: [1], pagination: { nextCursor: "provider" } },
      initial,
    );
    const resumed = await mcpPageSnapshot(
      secrets,
      range,
      now + 3600000,
      page.pagination.nextCursor,
      identity,
    );
    expect(resumed).toMatchObject({ capturedAtMs: now, cursor: "provider" });
    await expect(
      mcpPageSnapshot(secrets, range, now, page.pagination.nextCursor, [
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
      expect(await wrapMcpPage(value, initial)).toEqual(value);
    const absolute = await mcpPageSnapshot(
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
    ).resolves.toEqual({ valid: true, executed: false });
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
