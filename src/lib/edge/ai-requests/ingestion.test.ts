import type { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createInsightFlare } from "@/../packages/sdk-server/src/index";
import { createMigratedDatabase } from "@/../scripts/schema/database";
import { handleAiRequestIngest } from "@/lib/api-v1/events/ai-request-ingest";
import { createDatabaseRuntime } from "@/lib/db";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import { encodeRequestBlocks } from "@/lib/edge/ai-requests/blocks";
import { AiRequestBuffer } from "@/lib/edge/ai-requests/buffer";
import {
  fenceDeletedAiRequestSites,
  maintainAiRequestBuffers,
  resetAiRequestData,
  retryAiRequestHour,
} from "@/lib/edge/ai-requests/lifecycle";
import {
  type BufferedAiRequest,
  type BufferInput,
  HOUR_MS,
  occurredAtIsAllowed,
  skippedAiRequest,
} from "@/lib/edge/ai-requests/protocol";
import {
  publishServerBatch,
  readServerHourTotals,
  readServerPathTotals,
} from "@/lib/edge/ai-requests/store";
import type { ApiKeyPrincipal } from "@/lib/edge/auth/api-key-auth";
import { DurableSqlHarness } from "@/lib/edge/ingest/__tests__/v2-harness";
import type { Env } from "@/lib/edge/types";

const fact: BufferedAiRequest = {
  hostname: "docs.example.com",
  path: "/docs/",
  clientId: 1,
  verification: 1,
  status: 200,
  method: 1,
  contentType: 1,
  cacheStatus: 0,
  responseBytes: 0,
  durationMs: null,
};
const now = Date.parse("2027-01-02T11:00:00Z");
const hour = now / HOUR_MS;

function localBuffer(journal: DurableSqlHarness, env: Env) {
  const state = {
    storage: {
      sql: {
        exec(query: string, ...bindings: (string | number | null)[]) {
          const statements = query.split(";");
          const last = statements.pop()!;
          for (const statement of statements) journal.db.exec(statement);
          const cursor = journal.sql.exec(last, ...bindings);
          return Object.assign(cursor, { one: () => cursor.toArray()[0] });
        },
      },
      getAlarm: journal.getAlarm.bind(journal),
      setAlarm: journal.setAlarm.bind(journal),
      deleteAlarm: journal.deleteAlarm.bind(journal),
      transactionSync: journal.transactionSync.bind(journal),
    },
    blockConcurrencyWhile: <T>(operation: () => Promise<T>) => operation(),
  } as unknown as DurableObjectState;
  return Object.assign(new AiRequestBuffer(state, env), {
    ctx: state,
    env,
  });
}

describe("server AI requests", () => {
  let sqlite: DatabaseSync;
  let env: Env;
  let principal: ApiKeyPrincipal;
  let send: typeof handler;
  let rpc: ReturnType<
    typeof vi.fn<(request?: string, init?: RequestInit) => Promise<Response>>
  >;

  function handler(
    requests: unknown[],
    who = principal,
    siteId = "site",
    receivedAt = now,
  ) {
    return handleAiRequestIngest({
      now: receivedAt,
      env,
      principal: who,
      request: new Request("https://example.com/api/v1/ai-requests", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ siteId, requests }),
      }),
    });
  }

  beforeEach(() => {
    sqlite = createMigratedDatabase();
    sqlite.exec(
      "PRAGMA foreign_keys = ON; INSERT INTO users(id,email) VALUES ('owner','owner@example.com'); " +
        "INSERT INTO teams(id,name,slug,owner_user_id) VALUES ('team','Team','team','owner'); " +
        "INSERT INTO sites(id,team_id,name,domain) VALUES ('site','team','Docs','docs.example.com');",
    );
    rpc = vi.fn(async (url?: string, init?: RequestInit) => {
      if (url?.endsWith("/close") || url?.endsWith("/recover"))
        return new Response(null, { status: 204 });
      const body = JSON.parse(String(init?.body)) as BufferInput;
      return Response.json(
        body.candidates.map((candidate) =>
          candidate.request &&
          occurredAtIsAllowed(
            candidate.occurredAt,
            body.receivedAt,
            body.resetAt,
          )
            ? {
                index: candidate.index,
                requestId: candidate.requestId,
                status: "accepted",
              }
            : skippedAiRequest(candidate, body.receivedAt, body.resetAt),
        ),
      );
    });
    env = {
      DB: createSqliteD1Database(sqlite),
      MAIN_SECRET: "test-only",
      AI_REQUESTS_DO: {
        idFromName: (name: string) => name,
        get: () => ({ fetch: rpc }),
      },
    } as unknown as Env;
    principal = {
      keyId: "key",
      teamId: "team",
      prefix: "prefix",
      scopes: ["ai_requests:write"],
      siteIds: [],
      createdAt: Math.floor(now / 1000),
    };
    send = handler;
  });
  afterEach(() => {
    sqlite.close();
    vi.unstubAllGlobals();
  });

  it("authorizes scoped sites before forwarding and strips raw evidence and blocked paths", async () => {
    const getPrefixes = vi.fn<typeof fetch>(async () =>
      Response.json({
        prefixes: [{ ipv4Prefix: "192.0.2.0/24" }],
      }),
    );
    vi.stubGlobal("fetch", getPrefixes);
    const valid = {
      requestId: "one",
      status: 200,
      userAgent: "GPTBot/1.2",
      path: "/docs/中文",
      contentType: "Text/HTML; charset=UTF-8",
      ip: "192.0.2.1",
    };
    expect(
      (await send([valid], { ...principal, scopes: ["events:write"] })).status,
    ).toBe(403);
    expect(
      (await send([valid], { ...principal, teamId: "other" })).status,
    ).toBe(404);
    expect(
      (await send([valid], { ...principal, siteIds: ["other"] })).status,
    ).toBe(404);
    expect(rpc).not.toHaveBeenCalled();

    const response = await send([
      valid,
      { ...valid, requestId: "bad", hostname: "docs.example.com.evil.test" },
      { ...valid, requestId: "private", path: "/admin/personal" },
      { ...valid, requestId: "other", userAgent: "not-GPTBot/1.2" },
      { ...valid, requestId: "query", path: "/?token=secret" },
    ]);
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({
      data: {
        durability: "accepted",
        accepted: 1,
        ignored: 2,
        rejected: 2,
        results: [
          { status: "accepted" },
          { status: "rejected", error: "invalid_hostname" },
          { status: "ignored", error: "excluded_path" },
          { status: "ignored", error: "unknown_client" },
          { status: "rejected", error: "invalid_path" },
        ],
      },
    });
    const payload = String(rpc.mock.calls[0]?.[1]?.body);
    expect(payload).toContain("/docs/中文");
    expect(
      (JSON.parse(payload) as BufferInput).candidates[0]?.request,
    ).toMatchObject({ verification: 2, contentType: fact.contentType });
    expect(getPrefixes).toHaveBeenCalledTimes(1);
    expect(payload).not.toMatch(
      /192\.0\.2\.1|GPTBot|personal|token=secret|evil\.test/u,
    );
    const duplicate = await (async () => {
      rpc.mockResolvedValueOnce(
        Response.json([{ index: 0, requestId: "one", status: "duplicate" }]),
      );
      return send([valid]);
    })();
    expect(duplicate.status).toBe(200);
    expect(await duplicate.json()).toMatchObject({
      data: { accepted: 0, duplicate: 1, durability: "accepted" },
    });
  });

  it("keeps URI spelling for public paths and applies site policy before buffer submission", async () => {
    env.SITE_SETTINGS_KV = {
      get: async () =>
        JSON.stringify({
          pathBlacklist: ["/staff", encodeURI("/目录")],
          ingestPathRules: {
            pathAliases: [
              { from: "/legacy", to: "/new" },
              { from: "/old-staff", to: "/staff" },
            ],
          },
        }),
    } as unknown as KVNamespace;
    const paths = [
      "/docs/中文",
      "/docs/%E4%B8%AD",
      "/file%20name",
      "/legacy",
      "/old-staff",
      "/staff",
      "/目录",
    ];
    const response = await send(
      paths.map((path, index) => ({
        requestId: "fixture-" + index,
        path,
        status: 200,
        userAgent: "GPTBot/1.2",
      })),
    );
    expect(await response.json()).toMatchObject({
      data: { accepted: 4, ignored: 3 },
    });
    const { candidates } = JSON.parse(
      String(rpc.mock.calls[0]?.[1]?.body),
    ) as BufferInput;
    expect(
      candidates.flatMap((c) => (c.request ? [c.request.path] : [])),
    ).toEqual(["/docs/中文", "/docs/%E4%B8%AD", "/file%20name", "/new"]);
  });

  it("only confirms durable receipt when the buffer replies with matching request IDs", async () => {
    const item = {
      requestId: "retry-me",
      path: "/docs",
      status: 200,
      userAgent: "GPTBot/1.2",
    };
    rpc
      .mockResolvedValueOnce(
        new Response(null, { status: 429, headers: { "retry-after": "45" } }),
      )
      .mockResolvedValueOnce(
        Response.json([
          { index: 0, requestId: "different", status: "accepted" },
        ]),
      );

    const throttled = await send([item]);
    expect(throttled.status).toBe(429);
    expect(throttled.headers.get("retry-after")).toBe("45");
    const mismatched = await send([item]);
    expect(mismatched.status).toBe(503);
    expect(mismatched.headers.get("retry-after")).toBe("30");
    expect((await send([item])).status).toBe(202);
  });

  it("returns the same time rejection before and after registration", async () => {
    const unknown = {
      requestId: "late",
      occurredAt: now - 8 * 24 * HOUR_MS,
      path: "/docs",
      status: 200,
      userAgent: "Unknown/1.0",
    };
    const before = await (await send([unknown])).json();
    expect(before).toMatchObject({
      data: {
        results: [{ status: "rejected", error: "occurred_at_out_of_range" }],
      },
    });
    expect(rpc).not.toHaveBeenCalled();
    await send([
      {
        ...unknown,
        requestId: "new",
        occurredAt: now,
        userAgent: "GPTBot/1.2",
      },
    ]);
    const after = await (await send([unknown])).json();
    expect(after).toMatchObject({
      data: {
        results: [{ status: "rejected", error: "occurred_at_out_of_range" }],
      },
    });
  });

  it("retires one site generation, keeps other keys usable, and retries buffer cleanup", async () => {
    const valid = {
      requestId: "old",
      path: "/docs",
      status: 200,
      userAgent: "GPTBot/1.2",
    };
    await send([valid]);
    sqlite.exec(
      "INSERT INTO sites(id,team_id,name,domain) VALUES ('other','team','Other','docs.example.com')",
    );
    const db = createDatabaseRuntime(env.DB);
    const row = await db.first<{ site_pk: number }>({
      sql: "SELECT site_pk FROM ai_request_server_sites WHERE site_id = 'site'",
    });
    const sitePk = row!.site_pk;
    const batch = {
      sitePk,
      generation: 1,
      batchId: 1,
      hour,
      blocks: encodeRequestBlocks([fact]),
    };
    await expect(publishServerBatch(db, batch)).resolves.toBe("published");
    await expect(
      resetAiRequestData(env, "site", "wrong-team", now),
    ).resolves.toBeNull();

    rpc.mockResolvedValueOnce(new Response(null, { status: 503 }));
    await expect(resetAiRequestData(env, "site", "team", now)).resolves.toEqual(
      {
        minimumKeyCreatedAt: Math.floor(now / 1_000) + 1,
      },
    );
    const query = { sitePk, fromHour: hour, toHour: hour + 1 };
    await expect(readServerHourTotals(db, query)).resolves.toEqual([]);
    await expect(publishServerBatch(db, batch)).resolves.toBe("site_closed");
    expect((await handler([valid], principal, "other")).status).toBe(202);
    expect((await handler([valid], principal)).status).toBe(403);
    const fresh = { ...principal, createdAt: Math.floor(now / 1_000) + 1 };
    expect(
      (
        await handler(
          [{ ...valid, occurredAt: now - 1 }],
          fresh,
          "site",
          now + 1_000,
        )
      ).status,
    ).toBe(200);
    const confirmed = await handler([valid], fresh, "site", now + 1_000);
    expect(confirmed.status).toBe(202);
    expect(JSON.parse(String(rpc.mock.lastCall?.[1]?.body))).toMatchObject({
      generation: 2,
      resetAt: now,
    });

    expect(
      (await db.all({ sql: "SELECT * FROM ai_request_buffer_cleanup" }))
        .results,
    ).toHaveLength(1);
    await maintainAiRequestBuffers(env, now + 5 * 60_000);
    expect(
      (await db.all({ sql: "SELECT * FROM ai_request_buffer_cleanup" }))
        .results,
    ).toHaveLength(0);
    await fenceDeletedAiRequestSites(env, ["site"]);
    expect((await handler([valid], fresh, "site", now + 1_000)).status).toBe(
      404,
    );
    await expect(
      publishServerBatch(db, { ...batch, generation: 2 }),
    ).resolves.toBe("site_closed");
  });

  it("replays actual SDK collection across hours into one SQLite-backed receipt and fact", async () => {
    const journal = new DurableSqlHarness();
    let timestamp = now - 1000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => timestamp);
    try {
      const buffer = localBuffer(journal, env);
      rpc.mockImplementation((url, init) =>
        buffer.fetch(new Request(url!, init)),
      );
      const statuses: string[] = [];
      const transport: typeof fetch = async (_url, init) => {
        const response = await handler(
          (JSON.parse(String(init?.body)) as { requests: unknown[] }).requests,
          principal,
          "site",
          timestamp,
        );
        const reply = (await response.clone().json()) as {
          data: { results: { status: string; error?: string }[] };
        };
        statuses.push(...reply.data.results.map((r) => r.error ?? r.status));
        return response;
      };
      const client = createInsightFlare({
        host: "https://synthetic.invalid",
        siteId: "site",
        apiKey: "local-only",
        fetch: transport,
        maxRetries: 0,
      });
      const base = {
        requestId: "stable",
        path: "/guide",
        status: 200,
        userAgent: "GPTBot",
      };
      client.trackAIRequest(base);
      await client.flush();
      timestamp += 2 * HOUR_MS;
      client.trackAIRequest(base);
      await client.flush();
      client.trackAIRequest({ ...base, occurredAt: timestamp });
      await client.shutdown();
      expect(statuses).toEqual(["accepted", "duplicate", "conflict"]);
      await buffer.alarm();
      expect(
        sqlite
          .prepare(
            "SELECT hour_bucket AS bucket,SUM(request_count) AS n FROM ai_requests_hourly GROUP BY hour_bucket",
          )
          .all(),
      ).toEqual([{ bucket: hour - 1, n: 1 }]);
    } finally {
      clock.mockRestore();
      journal.close();
    }
  });

  it("isolates an hour with a receipt conflict and safely retries it after repair", async () => {
    const journal = new DurableSqlHarness();
    try {
      const queue = localBuffer(journal, env);
      const append = (path: string, body: object) =>
        queue.fetch(
          new Request("http://buffer/" + path, {
            method: "POST",
            body: JSON.stringify(body),
          }),
        );
      rpc.mockImplementation((url, init) =>
        queue.fetch(new Request(url!, init)),
      );
      sqlite.exec(
        "INSERT INTO site_identities (site_pk, site_id) VALUES (1, 'site'); " +
          "INSERT INTO ai_request_server_sites (site_pk, site_id) VALUES (1, 'site');",
      );
      sqlite
        .prepare(
          "INSERT INTO ai_request_server_batches " +
            "(site_pk, batch_id, hour_bucket, digest, block_count, request_count) VALUES (1, 1, ?, 'bad-digest', 1, 1)",
        )
        .run(hour - 1);
      const response = await append("append", {
        sitePk: 1,
        generation: 1,
        resetAt: 0,
        receivedAt: now,
        candidates: [hour - 1, hour].map((bucket, index) => ({
          index,
          requestId: String(index),
          occurredAt: bucket * HOUR_MS,
          fingerprint: "input-" + index,
          request: fact,
        })),
      } satisfies BufferInput);
      expect(response.status).toBe(200);
      const recovery = sqlite
        .prepare(
          "SELECT recover_after FROM ai_request_server_sites WHERE site_pk = 1",
        )
        .get() as { recover_after: number };
      expect(recovery.recover_after).toBeGreaterThan(now);
      await journal.deleteAlarm();
      await maintainAiRequestBuffers(env, recovery.recover_after);
      expect(await journal.getAlarm()).not.toBeNull();
      await queue.alarm();
      expect(
        sqlite
          .prepare(
            "SELECT hour_bucket, issue FROM ai_request_server_hour_issues",
          )
          .get(),
      ).toMatchObject({ hour_bucket: hour - 1, issue: "batch_conflict" });
      expect(
        journal.db
          .prepare(
            "SELECT count(*) AS n FROM ai_queue WHERE payload IS NOT NULL",
          )
          .get(),
      ).toMatchObject({ n: 2 });
      await queue.alarm();
      expect(
        sqlite.prepare("SELECT hour_bucket FROM ai_requests_hourly").all(),
      ).toEqual([{ hour_bucket: hour }]);
      expect(
        journal.db
          .prepare(
            "SELECT count(*) AS n FROM ai_queue WHERE payload IS NOT NULL",
          )
          .get(),
      ).toMatchObject({ n: 1 });

      sqlite
        .prepare("DELETE FROM ai_request_server_batches WHERE batch_id = 1")
        .run();
      await expect(
        retryAiRequestHour(env, "site", "other", hour - 1),
      ).resolves.toBe("missing");
      await expect(
        retryAiRequestHour(env, "site", "team", hour - 1),
      ).resolves.toBe("scheduled");
      await queue.alarm();
      expect(
        sqlite.prepare("SELECT * FROM ai_request_server_hour_issues").all(),
      ).toEqual([]);
      expect(
        sqlite
          .prepare(
            "SELECT hour_bucket FROM ai_requests_hourly ORDER BY hour_bucket",
          )
          .all(),
      ).toEqual([{ hour_bucket: hour - 1 }, { hour_bucket: hour }]);

      journal.db.exec(
        "WITH RECURSIVE ids(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM ids WHERE i < 525) " +
          "INSERT INTO ai_queue (request_id, fingerprint, received_at, hour, payload, size) " +
          "SELECT 'retire:' || i, 'retire', 0, 1, '{}', 2 FROM ids",
      );
      expect((await append("close", {})).status).toBe(202);
      expect(
        journal.db
          .prepare(
            "SELECT COUNT(*) AS n FROM ai_queue WHERE payload IS NOT NULL",
          )
          .get(),
      ).toMatchObject({ n: 25 });
      expect((await append("append", {})).status).toBe(404);
      await queue.alarm();
      expect(
        journal.db.prepare("SELECT COUNT(*) AS n FROM ai_queue").get(),
      ).toMatchObject({ n: 0 });
      expect((await append("close", {})).status).toBe(204);
    } finally {
      journal.close();
    }
  });

  it("publishes whole batches once, reads path suffixes and zero samples, and fences site deletion", async () => {
    sqlite.exec(
      "INSERT INTO site_identities(site_id) VALUES ('site'); " +
        "INSERT INTO ai_request_server_sites(site_pk, site_id) SELECT site_pk, site_id FROM site_identities WHERE site_id = 'site';",
    );
    const sitePk = (
      sqlite.prepare("SELECT site_pk FROM ai_request_server_sites").get() as {
        site_pk: number;
      }
    ).site_pk;
    const db = createDatabaseRuntime(env.DB);
    const request = {
      sitePk,
      generation: 1,
      batchId: 1,
      hour,
      blocks: encodeRequestBlocks([
        fact,
        {
          ...fact,
          path: "/docs/__proto__",
          responseBytes: null,
          durationMs: 27,
        },
        { ...fact, path: "/docs/__proto__", responseBytes: 0 },
        { ...fact, path: "/single", status: 404 },
      ]),
    };
    await expect(publishServerBatch(db, request)).resolves.toBe("published");
    await expect(publishServerBatch(db, request)).resolves.toBe("published");
    await expect(
      publishServerBatch(db, {
        ...request,
        blocks: encodeRequestBlocks([fact]),
      }),
    ).resolves.toBe("batch_conflict");
    const query = { sitePk, fromHour: hour, toHour: hour + 1 };
    await expect(readServerHourTotals(db, query)).resolves.toEqual([
      {
        hour,
        requests: 4,
        responseBytes: 0,
        responseBytesCount: 3,
        durationMs: 27,
        durationMsCount: 1,
      },
    ]);
    for (const [path, totals] of [
      ["/docs/", [1, 0, 1, 0, 0]],
      ["/docs/__proto__", [2, 0, 1, 27, 1]],
      ["/single", [1, 0, 1, 0, 0]],
      ["/missing", null],
    ] as const)
      await expect(
        readServerPathTotals(db, { ...query, hostname: fact.hostname, path }),
      ).resolves.toEqual(totals);
    sqlite.exec("DELETE FROM sites WHERE id = 'site'");
    await expect(readServerHourTotals(db, query)).resolves.toEqual([]);
    await expect(
      publishServerBatch(db, { ...request, batchId: 2 }),
    ).resolves.toBe("site_closed");
  });
});
