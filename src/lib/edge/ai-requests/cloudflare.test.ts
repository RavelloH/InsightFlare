import { DatabaseSync } from "node:sqlite";

import { describe, expect, it, vi } from "vitest";

import {
  createMigratedDatabase,
  loadMigrations,
} from "@/../scripts/schema/database";
import { createDatabaseRuntime } from "@/lib/db";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import { encodeGroupedRequestBlocks } from "@/lib/edge/ai-requests/blocks";
import {
  type CloudflareCapability,
  CloudflareSyncError,
  fetchCloudflareHour,
  getCloudflareCapability,
} from "@/lib/edge/ai-requests/cloudflare-query";
import {
  attachCloudflareSite,
  cloudflareSiteStatus,
  detachCloudflareSite,
  disableCloudflareZone,
} from "@/lib/edge/ai-requests/cloudflare-settings";
import {
  claimCloudflareHost,
  cloudflareAttempt,
  publishCloudflareSnapshot,
  readCloudflareHourTotals,
} from "@/lib/edge/ai-requests/cloudflare-store";
import { runAiCloudflareSync } from "@/lib/edge/ai-requests/cloudflare-task";
import { AI_REQUEST_VERIFICATION } from "@/lib/edge/ai-requests/network";
import { aiRequestSitePolicy } from "@/lib/edge/ai-requests/policy";
import { HOUR_MS } from "@/lib/edge/ai-requests/protocol";
import {
  readAiRequestTopPaths,
  readPrimaryAiRequestHour,
} from "@/lib/edge/ai-requests/read";
import { publishServerBatch } from "@/lib/edge/ai-requests/store";
import type { Env } from "@/lib/edge/types";

const zoneId = "a".repeat(32);
const td = Date.parse("2027-01-02T10:00:00Z");
const hour = td / HOUR_MS;
const host = "docs.example.com";
const token = "synthetic-analytics-key";
const caps: CloudflareCapability = {
  lookbackSeconds: 31 * 24 * 3600,
  maxWindowSeconds: 3600,
  maxGroups: 4,
  bytes: true,
  detectionIds: true,
  sampleInterval: true,
};
const wrap = (zone: object) =>
  Response.json({ data: { viewer: { zones: [zone] } } });
const graph = (items: unknown[]) => wrap({ httpRequestsAdaptiveGroups: items });
const settings = {
  enabled: true,
  maxPageSize: 4,
  maxNumberOfFields: 9,
  notOlderThan: caps.lookbackSeconds,
  maxDuration: 3600,
  availableFields: [
    "count",
    "dimensions_datetimeHour",
    "dimensions_clientRequestHTTPHost",
    "dimensions_clientRequestPath",
    "dimensions_edgeResponseStatus",
    "dimensions_userAgent",
    "dimensions_botDetectionIds",
    "sum_edgeResponseBytes",
    "avg_sampleInterval",
  ],
};
function group(path: string, hourStart = td) {
  return {
    count: 3,
    dimensions: {
      datetimeHour: new Date(hourStart).toISOString(),
      clientRequestHTTPHost: host,
      clientRequestPath: path,
      edgeResponseStatus: 200,
      userAgent: "GPTBot/1.2",
      botDetectionIds: [123815556],
    },
    sum: { edgeResponseBytes: 480 },
    avg: { sampleInterval: 8 },
  };
}
const window = {
  zoneId,
  token,
  host,
  from: td,
  until: td + HOUR_MS,
  preparePath: (p: string) => p,
};

describe("Cloudflare AI requests", () => {
  it("probes combined capabilities and retries only disjoint slices on a full GraphQL response", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        wrap({ settings: { httpRequestsAdaptiveGroups: settings } }),
      );
    await expect(
      getCloudflareCapability({ zoneId, token, fetcher }),
    ).resolves.toEqual(caps);
    fetcher.mockResolvedValueOnce(
      graph(Array.from({ length: 4 }, () => group("/full"))),
    );
    fetcher.mockResolvedValueOnce(graph([group("/a")]));
    fetcher.mockResolvedValueOnce(graph([group("/a")]));
    const result = await fetchCloudflareHour({
      ...window,
      capability: caps,
      fetcher,
    });
    expect(result).toMatchObject({
      queries: 3,
      sampling: "sampled",
      rows: [
        {
          path: "/a",
          dimensions: {
            clientId: 1,
            verification: AI_REQUEST_VERIFICATION.cloudflare,
          },
          totals: [3, 480, 3, 0, 0],
        },
        { path: "/a", totals: [3, 480, 3, 0, 0] },
      ],
    });
    const midpoint = new Date(td + HOUR_MS / 2).toISOString();
    expect(String(fetcher.mock.calls[2]?.[1]?.body)).toContain(
      "datetime_lt:" + JSON.stringify(JSON.stringify(midpoint)).slice(1, -1),
    );
    expect(String(fetcher.mock.calls[3]?.[1]?.body)).toContain(
      "datetime_geq:" + JSON.stringify(JSON.stringify(midpoint)).slice(1, -1),
    );
  });

  it("uses the shared privacy policy before forming snapshot rows", async () => {
    const env = {
      SITE_SETTINGS_KV: {
        get: async () =>
          JSON.stringify({
            pathBlacklist: ["/staff", encodeURI("/目录")],
            ingestPathRules: {
              pathAliases: [{ from: "/old-staff", to: "/staff" }],
            },
          }),
      },
    } as unknown as Env;
    const policy = await aiRequestSitePolicy(env, "site", host);
    const result = await fetchCloudflareHour({
      ...window,
      preparePath: policy.preparePath,
      capability: caps,
      fetcher: async () =>
        graph([group("/old-staff"), group("/目录"), group("/docs/%E4%B8%AD")]),
    });
    expect(result.rows.map((r) => r.path)).toEqual(["/docs/%E4%B8%AD"]);
    expect(
      JSON.stringify(encodeGroupedRequestBlocks(result.rows)),
    ).not.toContain("staff");
  });

  it("rejects partial GraphQL errors, rate limits, and malformed required dimensions", async () => {
    const fetcher = vi.fn<typeof fetch>();
    fetcher.mockResolvedValueOnce(
      Response.json({
        data: { viewer: {} },
        errors: [{ message: "private vendor detail" }],
      }),
    );
    await expect(
      fetchCloudflareHour({ ...window, capability: caps, fetcher }),
    ).rejects.toMatchObject({ code: "upstream" });
    fetcher.mockResolvedValueOnce(
      new Response(null, { status: 429, headers: { "Retry-After": "120" } }),
    );
    await expect(
      fetchCloudflareHour({ ...window, capability: caps, fetcher }),
    ).rejects.toMatchObject({ code: "rate_limited", retryAfterMs: 120_000 });
    fetcher.mockResolvedValueOnce(
      new Response(
        new ReadableStream({
          cancel: () => Promise.reject(new Error("already closed")),
        }),
        { status: 403 },
      ),
    );
    await expect(
      fetchCloudflareHour({ ...window, capability: caps, fetcher }),
    ).rejects.toMatchObject({ code: "credentials" });
    fetcher.mockResolvedValueOnce(
      Response.json({
        data: { viewer: {} },
        errors: [{ extensions: { code: "budget" } }],
      }),
    );
    await expect(
      fetchCloudflareHour({ ...window, capability: caps, fetcher }),
    ).rejects.toMatchObject({ code: "rate_limited", retryAfterMs: 300_000 });
    const bad = group("/a");
    bad.dimensions.clientRequestHTTPHost = "other.example.com";
    fetcher.mockResolvedValueOnce(graph([bad]));
    await expect(
      fetchCloudflareHour({ ...window, capability: caps, fetcher }),
    ).rejects.toMatchObject({ code: "incompatible" });
  });

  it("completes 30 days of hourly backfill after a rate limit and corrects the latest complete hour", async () => {
    const sqlite = createMigratedDatabase();
    const clock = vi.spyOn(Date, "now");
    try {
      sqlite.exec(
        "PRAGMA foreign_keys = ON; INSERT INTO users(id,email) VALUES ('owner','owner@example.com'); " +
          "INSERT INTO teams(id,name,slug,owner_user_id) VALUES ('team','Team','team','owner'); " +
          "INSERT INTO sites(id,team_id,name,domain) VALUES ('site','team','Docs','docs.example.com');",
      );
      const env = {
        DB: createSqliteD1Database(sqlite),
        MAIN_SECRET: "synthetic",
      } as Env;
      const target = { siteId: "site", teamId: "team", domain: host };
      const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
        const { query } = JSON.parse(String(init?.body)) as { query: string };
        if (query.includes("availableFields"))
          return wrap({ settings: { httpRequestsAdaptiveGroups: settings } });
        const from = Date.parse(/datetime_geq:"([^"]+)"/u.exec(query)![1]!);
        const row = group("/backfill", Math.floor(from / HOUR_MS) * HOUR_MS);
        if (from === td && Date.now() >= td + 2 * HOUR_MS) row.count = 4;
        return graph([row]);
      });
      vi.stubGlobal("fetch", fetcher);
      clock.mockReturnValue(td);
      await attachCloudflareSite(
        env,
        target,
        { zoneId, token, hosts: [host], primary: true },
        td,
      );
      const log = async () => {};
      const tick = (now: number) => {
        clock.mockReturnValue(now);
        return runAiCloudflareSync({
          env,
          runId: "sync",
          invocationId: "test",
          scheduledTime: now,
          startedAt: now,
          externalFetch: fetcher,
          logger: { debug: log, info: log, warn: log, error: log },
        });
      };
      fetcher.mockResolvedValueOnce(
        Response.json(
          { errors: [{ extensions: { code: "budget" } }] },
          { headers: { "Retry-After": "3600" } },
        ),
      );
      expect(await tick(td)).toMatchObject({
        status: "failed",
        summary: { queries: 1, failed: 1 },
      });
      expect((await tick(td + HOUR_MS / 2)).summary).toMatchObject({
        queries: 0,
      });
      expect((await tick(td + HOUR_MS)).summary).toMatchObject({ failed: 0 });

      const db = createDatabaseRuntime(env.DB);
      const identity = await db.first<{ sitePk: number }>({
        sql: "SELECT site_pk AS sitePk FROM ai_cf_sites",
      });
      const read = () =>
        readCloudflareHourTotals(db, {
          sitePk: identity!.sitePk,
          fromHour: hour - 30 * 24,
          toHour: hour,
        });
      const readCorrectedHour = () =>
        readCloudflareHourTotals(db, {
          sitePk: identity!.sitePk,
          fromHour: hour,
          toHour: hour + 1,
        });
      await tick(td + HOUR_MS * 1.5);
      expect(await readCorrectedHour()).toMatchObject([
        { requests: 3, coverageUntil: td + HOUR_MS },
      ]);
      await tick(td + HOUR_MS * 2);
      expect(await readCorrectedHour()).toMatchObject([
        { requests: 4, coverageUntil: td + HOUR_MS },
      ]);

      let status = await cloudflareSiteStatus(env, target);
      for (let step = 5; status[0]?.backfillPending && step <= 144; step++) {
        const result = await tick(td + (step * HOUR_MS) / 2);
        expect(result.summary).toMatchObject({ failed: 0, truncated: 0 });
        status = await cloudflareSiteStatus(env, target);
      }
      expect(status).toMatchObject([{ backfillPending: 0 }]);
      const rows = await read();
      expect(rows.map((row) => row.hour)).toEqual(
        Array.from({ length: 30 * 24 }, (_, index) => hour - 30 * 24 + index),
      );
      for (const row of rows) {
        expect(row).toMatchObject({
          requests: 3,
          responseBytes: 480,
          sampling: "sampled",
          coverageFrom: row.hour * HOUR_MS,
          coverageUntil: (row.hour + 1) * HOUR_MS,
        });
      }
      // An upstream request started within budget but timed out in flight.
      // This is a failed observation, not a successful empty or deferred tick.
      const delayed = td + 10 * 24 * HOUR_MS;
      fetcher.mockImplementationOnce(async () => {
        clock.mockReturnValue(delayed + 90_001);
        throw new Error("upstream timed out");
      });
      expect(await tick(delayed)).toMatchObject({
        status: "failed",
        summary: { queries: 1, failed: 1, published: 0 },
      });
    } finally {
      clock.mockRestore();
      vi.unstubAllGlobals();
      sqlite.close();
    }
  });

  it("reserves recovery work across multiple hosts even when one dense hour nearly fills a slice", async () => {
    const sqlite = createMigratedDatabase();
    const clock = vi.spyOn(Date, "now");
    try {
      sqlite.exec(
        "PRAGMA foreign_keys=ON; INSERT INTO users(id,email) VALUES ('u','u@example.com'); INSERT INTO teams(id,name,slug,owner_user_id) VALUES ('t','T','t','u'); INSERT INTO sites(id,team_id,name,domain) VALUES ('site','t','Docs','docs.example.com');",
      );
      const peers = [host, "mirror.example.com"];
      const env = {
        DB: createSqliteD1Database(sqlite),
        MAIN_SECRET: "fixture",
        SITE_SETTINGS_KV: {
          get: async () => JSON.stringify({ domainWhitelist: peers }),
        },
      } as unknown as Env;
      const seen = new Map<string, number>();
      let alwaysFull = false;
      const fetcher: typeof fetch = async (_u, init) => {
        const { query } = JSON.parse(String(init?.body)) as { query: string };
        if (query.includes("availableFields"))
          return wrap({ settings: { httpRequestsAdaptiveGroups: settings } });
        const h = /clientRequestHTTPHost:"([^"]+)"/u.exec(query)![1]!;
        seen.set(h, (seen.get(h) ?? 0) + 1);
        const from = Date.parse(/datetime_geq:"([^"]+)"/u.exec(query)![1]!);
        const until = Date.parse(/datetime_lt:"([^"]+)"/u.exec(query)![1]!);
        const row = group("/dense", Math.floor(from / HOUR_MS) * HOUR_MS);
        row.dimensions.clientRequestHTTPHost = h;
        return graph(
          alwaysFull || until - from > 10 * 60_000
            ? [row, row, row, row]
            : [row],
        );
      };
      vi.stubGlobal("fetch", fetcher);
      const target = { siteId: "site", teamId: "t", domain: host };
      clock.mockReturnValue(td);
      await attachCloudflareSite(
        env,
        target,
        { zoneId, token, hosts: peers, primary: true },
        td,
      );
      const tick = async (time: number) => {
        seen.clear();
        clock.mockReturnValue(time);
        const log = async () => {};
        const result = await runAiCloudflareSync({
          env,
          externalFetch: fetcher,
          runId: "sync",
          invocationId: "t",
          startedAt: time,
          scheduledTime: time,
          logger: { debug: log, info: log, warn: log, error: log },
        });
        expect(
          [...seen.values()].reduce((a, b) => a + b, 0),
        ).toBeLessThanOrEqual(48);
        for (const n of seen.values()) expect(n).toBeLessThanOrEqual(24);
        return result;
      };
      for (let i = 1; i < 8; i++) {
        await tick(td + (i * HOUR_MS) / 2);
        expect(seen.size).toBe(2);
      }
      const hosts = sqlite
        .prepare(
          "SELECT next_complete_hour AS cursor,recent_backfill_hour AS recent FROM ai_cf_hosts ORDER BY id",
        )
        .all();
      for (const row of hosts) {
        expect(Number(row.cursor)).toBeGreaterThan(hour);
        expect(Number(row.recent)).toBeLessThan(hour - 2);
      }
      alwaysFull = true;
      await tick(td + 4 * HOUR_MS);
      const truncated = sqlite
        .prepare(
          "SELECT COUNT(*) AS n FROM ai_cf_hour_state WHERE last_attempt='truncated'",
        )
        .get()!;
      expect(Number(truncated.n)).toBeGreaterThan(0);
      clock.mockReturnValue(td + 60 * 24 * HOUR_MS);
      expect(await cloudflareSiteStatus(env, target)).toMatchObject([
        { backfillPending: 0 },
        { backfillPending: 0 },
      ]);
    } finally {
      clock.mockRestore();
      vi.unstubAllGlobals();
      sqlite.close();
    }
  });

  it("closes an interrupted hour and fills every missed hour across midnight without counting twice", async () => {
    const sqlite = createMigratedDatabase();
    const clock = vi.spyOn(Date, "now");
    try {
      sqlite.exec(
        "PRAGMA foreign_keys=ON; INSERT INTO users(id,email) VALUES ('owner','owner@example.com'); INSERT INTO teams(id,name,slug,owner_user_id) VALUES ('team','Team','team','owner'); INSERT INTO sites(id,team_id,name,domain) VALUES ('site','team','Docs','docs.example.com');",
      );
      const env = {
        DB: createSqliteD1Database(sqlite),
        MAIN_SECRET: "synthetic",
      } as Env;
      const fetcher: typeof fetch = async (_url, init) => {
        const { query } = JSON.parse(String(init?.body)) as { query: string };
        if (query.includes("availableFields"))
          return wrap({ settings: { httpRequestsAdaptiveGroups: settings } });
        const start = Date.parse(/datetime_geq:"([^"]+)"/u.exec(query)![1]!);
        return graph([group("/hours", Math.floor(start / HOUR_MS) * HOUR_MS)]);
      };
      vi.stubGlobal("fetch", fetcher);
      const base = Date.parse("2027-01-02T22:00:00Z");
      clock.mockReturnValue(base);
      await attachCloudflareSite(
        env,
        { siteId: "site", teamId: "team", domain: host },
        { zoneId, token, hosts: [host], primary: true },
        base - 3 * HOUR_MS,
      );
      const log = async () => {};
      const tick = (now: number) => {
        clock.mockReturnValue(now);
        return runAiCloudflareSync({
          env,
          externalFetch: fetcher,
          runId: "gap",
          invocationId: "test",
          scheduledTime: now,
          startedAt: now,
          logger: { debug: log, info: log, warn: log, error: log },
        });
      };
      const half = HOUR_MS / 2;
      await tick(base + half);
      const hostRow = sqlite
        .prepare("SELECT id FROM ai_cf_hosts WHERE active=1")
        .get()!;
      const read = () =>
        sqlite
          .prepare(
            "SELECT hour_bucket AS hour, coverage_until_ms AS until FROM ai_cf_hour_state WHERE host_id=? AND hour_bucket BETWEEN ? AND ? ORDER BY hour_bucket",
          )
          .all(hostRow.id, base / HOUR_MS, base / HOUR_MS + 4);
      expect(read()).toEqual([
        { hour: base / HOUR_MS, until: base + 25 * 60_000 },
      ]);
      await tick(base + 4 * HOUR_MS + half);
      for (let i = 0; i < 2; i++) await tick(base + (5 + i / 2) * HOUR_MS);
      const rows = read();
      expect(rows.slice(0, 4)).toEqual(
        Array.from({ length: 4 }, (_, i) => ({
          hour: base / HOUR_MS + i,
          until: base + (i + 1) * HOUR_MS,
        })),
      );
      const totals = await readCloudflareHourTotals(
        createDatabaseRuntime(env.DB),
        {
          sitePk: Number(
            sqlite.prepare("SELECT site_pk FROM ai_cf_hosts LIMIT 1").get()!
              .site_pk,
          ),
          fromHour: base / HOUR_MS,
          toHour: base / HOUR_MS + 4,
        },
      );
      expect(totals.map((x) => x.requests)).toEqual([3, 3, 3, 3]);
    } finally {
      clock.mockRestore();
      vi.unstubAllGlobals();
      sqlite.close();
    }
  });

  it("upgrades populated 0075 without reselecting source hours or resetting binding progress", async () => {
    const sqlite = new DatabaseSync(":memory:");
    try {
      const migrations = loadMigrations();
      for (const { file, sql } of migrations)
        if (Number(file.slice(0, 4)) <= 75) sqlite.exec(sql);
      sqlite.exec(`
        PRAGMA foreign_keys=ON;
        INSERT INTO users(id,email) VALUES ('owner','owner@example.com');
        INSERT INTO teams(id,name,slug,owner_user_id) VALUES ('team','Team','team','owner');
        INSERT INTO sites(id,team_id,name,domain) VALUES ('site','team','Docs','docs.example.com');
        INSERT INTO site_identities(site_pk,site_id) VALUES (456,'site');
        INSERT INTO ai_cf_sites(site_pk,site_id,reset_hour) VALUES (456,'site',50);
        INSERT INTO ai_cf_connections(id,team_id,zone_id,token_ciphertext,capability_json,updated_at_ms) VALUES ('conn','team','zone','fixture','{}',0);
        INSERT INTO ai_cf_hosts(id,site_pk,connection_id,hostname,first_hour,primary_from_hour,end_hour,active,initial_hour,recent_backfill_hour,backfill_hour,next_run_at_ms,revision,lease_until_ms) VALUES
          (10,456,'conn','docs.example.com',90,95,100,0,90,86,72,0,3,0),
          (20,456,'conn','docs.example.com',100,101,NULL,1,100,93,74,1234,9,5678),
          (30,456,'conn','other.example.com',100,110,105,0,100,96,70,0,3,0);
        INSERT INTO ai_cf_hour_state(host_id,hour_bucket,active_revision,coverage_from_ms,coverage_until_ms,last_attempt_at_ms,last_attempt) VALUES (20,102,9,367200000,368100000,368100000,'published');
      `);
      for (const { file, sql } of migrations)
        if (Number(file.slice(0, 4)) > 75) sqlite.exec(sql);
      expect(
        sqlite
          .prepare(
            "SELECT host_id,from_hour FROM ai_cf_source_changes ORDER BY host_id",
          )
          .all(),
      ).toEqual([
        { host_id: 10, from_hour: 95 },
        { host_id: 20, from_hour: 101 },
      ]);
      expect(
        sqlite
          .prepare(
            "SELECT next_complete_hour,recent_backfill_hour,backfill_hour,next_run_at_ms,revision,lease_until_ms FROM ai_cf_hosts WHERE id=20",
          )
          .get(),
      ).toEqual({
        next_complete_hour: null,
        recent_backfill_hour: 93,
        backfill_hour: 74,
        next_run_at_ms: 1234,
        revision: 9,
        lease_until_ms: 5678,
      });
      const db = createDatabaseRuntime(createSqliteD1Database(sqlite));
      for (const [hourBucket, source] of [
        [94, "server"],
        [95, "cloudflare"],
        [99, "cloudflare"],
        [100, "server"],
        [101, "cloudflare"],
      ] as const)
        expect(
          (
            await readPrimaryAiRequestHour(db, {
              sitePk: 456,
              hostname: host,
              hour: hourBucket,
            })
          )?.source,
        ).toBe(source);
      await expect(
        readPrimaryAiRequestHour(db, {
          sitePk: 456,
          hostname: host,
          hour: 102,
        }),
      ).resolves.toMatchObject({
        effectiveSnapshotRevision: 9,
        coverageUntil: 368100000,
        lastAttempt: "published",
      });
      expect(sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      sqlite.close();
    }
  });

  it("keeps a leased binding and backfill progress across a mid-hour primary change", async () => {
    const sqlite = createMigratedDatabase();
    try {
      sqlite.exec(
        "PRAGMA foreign_keys=ON; INSERT INTO users(id,email) VALUES ('owner','owner@example.com'); INSERT INTO teams(id,name,slug,owner_user_id) VALUES ('team','Team','team','owner'); INSERT INTO sites(id,team_id,name,domain) VALUES ('site','team','Docs','docs.example.com');",
      );
      const env = {
        DB: createSqliteD1Database(sqlite),
        MAIN_SECRET: "synthetic",
      } as Env;
      const db = createDatabaseRuntime(env.DB);
      const target = { siteId: "site", teamId: "team", domain: host };
      let duringProbe: (() => void | Promise<void>) | undefined;
      vi.stubGlobal(
        "fetch",
        vi.fn<typeof fetch>(async (_url, init) => {
          if (String(init?.body).includes("availableFields"))
            return wrap({ settings: { httpRequestsAdaptiveGroups: settings } });
          const callback = duringProbe;
          duringProbe = undefined;
          await callback?.();
          return graph([]);
        }),
      );
      const save = (primary: boolean, at: number, credential?: string) =>
        attachCloudflareSite(
          env,
          target,
          { zoneId, token: credential, hosts: [host], primary },
          at,
        );
      await save(true, td - 2 * HOUR_MS, token);
      const at = td + 35 * 60_000;
      const active = () =>
        sqlite
          .prepare(
            "SELECT id, site_pk, initial_hour, recent_backfill_hour, backfill_hour, revision, lease_until_ms FROM ai_cf_hosts WHERE active = 1",
          )
          .get()!;
      const lease = await claimCloudflareHost(db, Number(active().id), at);
      const before = active();
      const source = async (bucket: number) =>
        (
          await readPrimaryAiRequestHour(db, {
            sitePk: Number(before.site_pk),
            hostname: host,
            hour: bucket,
          })
        )?.source;
      await save(false, at);
      expect(active()).toEqual(before);
      expect(await source(hour)).toBe("cloudflare");
      expect(await source(hour + 1)).toBe("server");
      for (const primary of [true, true, false]) await save(primary, at + 1000);
      expect(active()).toEqual(before);
      expect(await source(hour + 1)).toBe("server");
      const snapshot = await fetchCloudflareHour({
        ...window,
        capability: caps,
        fetcher: async () => graph([group("/history")]),
      });
      expect(
        await publishCloudflareSnapshot(db, lease!, {
          hour,
          from: td,
          until: td + HOUR_MS,
          now: at + 1500,
          sampling: snapshot.sampling,
          blocks: encodeGroupedRequestBlocks(snapshot.rows),
        }),
      ).toBe(true);
      expect(
        await readPrimaryAiRequestHour(db, {
          sitePk: Number(before.site_pk),
          hostname: host,
          hour,
        }),
      ).toMatchObject({
        source: "cloudflare",
        requests: 3,
        coverageFrom: td,
        coverageUntil: td + HOUR_MS,
      });
      expect(
        await readAiRequestTopPaths(db, {
          sitePk: Number(before.site_pk),
          fromHour: hour,
          toHour: hour + 1,
          source: "primary",
          limit: 5,
        }),
      ).toEqual([{ hostname: host, path: "/history", requests: 3 }]);
      const sitePk = Number(before.site_pk);
      sqlite
        .prepare(
          "INSERT INTO ai_request_server_sites(site_pk, site_id) VALUES (?, 'site')",
        )
        .run(sitePk);
      for (const bucket of [hour, hour + 1]) {
        await expect(
          publishServerBatch(db, {
            sitePk,
            generation: 1,
            batchId: bucket,
            hour: bucket,
            blocks: encodeGroupedRequestBlocks([
              {
                ...snapshot.rows[0]!,
                path: "/origin",
                totals: [1, 20, 1, 0, 0],
              },
            ]),
          }),
        ).resolves.toBe("published");
      }
      const range = { sitePk, fromHour: hour, toHour: hour + 2, limit: 5 };
      await expect(
        readAiRequestTopPaths(db, { ...range, source: "server" }),
      ).resolves.toEqual([{ hostname: host, path: "/origin", requests: 2 }]);
      await expect(
        readAiRequestTopPaths(db, { ...range, source: "primary" }),
      ).resolves.toEqual([
        { hostname: host, path: "/history", requests: 3 },
        { hostname: host, path: "/origin", requests: 1 },
      ]);
      await expect(
        readPrimaryAiRequestHour(db, {
          sitePk,
          hostname: host,
          hour: hour + 1,
        }),
      ).resolves.toMatchObject({
        source: "server",
        requests: 1,
        responseBytes: 20,
      });
      await cloudflareAttempt(db, lease!, hour, "failed", at + 1800);
      await expect(
        readPrimaryAiRequestHour(db, { sitePk, hostname: host, hour }),
      ).resolves.toMatchObject({
        source: "cloudflare",
        requests: 3,
        responseBytes: 480,
        coverageFrom: td,
        coverageUntil: td + HOUR_MS,
        effectiveSnapshotRevision: expect.any(Number),
        lastAttempt: "failed",
        lastAttemptAt: at + 1800,
      });
      await save(true, td + HOUR_MS + 1000);
      expect(await source(hour + 1)).toBe("server");
      expect(await source(hour + 2)).toBe("cloudflare");
      duringProbe = () => save(false, td + HOUR_MS + 2000, token + "-rotate");
      await expect(save(true, td + HOUR_MS + 3000)).rejects.toMatchObject({
        code: "stale_binding",
      });
      expect(await source(hour + 2)).toBe("server");
      duringProbe = () =>
        disableCloudflareZone(env, "team", zoneId, td + HOUR_MS + 4000);
      await expect(
        save(true, td + HOUR_MS + 5000, token + "-old"),
      ).rejects.toMatchObject({ code: "stale_binding" });
      expect(await cloudflareSiteStatus(env, target)).toEqual([]);
      expect(
        sqlite.prepare("SELECT enabled FROM ai_cf_connections").get()?.enabled,
      ).toBe(0);
      expect(await source(hour)).toBe("cloudflare");
    } finally {
      vi.unstubAllGlobals();
      sqlite.close();
    }
  });

  it("keeps published coverage through an empty attempt and fences detached or rotated hosts", async () => {
    const sqlite = createMigratedDatabase();
    try {
      sqlite.exec(
        "PRAGMA foreign_keys = ON; INSERT INTO users(id,email) VALUES ('owner','owner@example.com'); " +
          "INSERT INTO teams(id,name,slug,owner_user_id) VALUES ('team','Team','team','owner'); " +
          "INSERT INTO sites(id,team_id,name,domain) VALUES ('site','team','Docs','docs.example.com');",
      );
      const env = {
        DB: createSqliteD1Database(sqlite),
        MAIN_SECRET: "synthetic",
      } as Env;
      const db = createDatabaseRuntime(env.DB);
      const fetcher = vi.fn<typeof fetch>(async (_url, init) =>
        String(init?.body).includes("availableFields")
          ? wrap({ settings: { httpRequestsAdaptiveGroups: settings } })
          : graph([]),
      );
      vi.stubGlobal("fetch", fetcher);
      const target = { siteId: "site", teamId: "team", domain: host };
      await attachCloudflareSite(
        env,
        target,
        { zoneId, token, hosts: [host], primary: true },
        td,
      );
      const status = await cloudflareSiteStatus(env, target);
      expect(status).toMatchObject([
        { hostname: host, primaryFromHour: hour + 1, observedAt: null },
      ]);
      expect(JSON.stringify(status)).not.toContain(token);

      const site = await db.first<{ id: number }>({
        sql: "SELECT id FROM ai_cf_hosts",
      });
      const lease = await claimCloudflareHost(db, site!.id, td);
      const fetched = await fetchCloudflareHour({
        ...window,
        capability: caps,
        fetcher: async () => graph([group("/a")]),
      });
      const data = {
        hour,
        from: td,
        until: td + 20 * 60_000,
        now: td + 1_000,
        sampling: fetched.sampling,
        blocks: encodeGroupedRequestBlocks(fetched.rows),
      };
      await expect(publishCloudflareSnapshot(db, lease!, data)).resolves.toBe(
        true,
      );
      await cloudflareAttempt(db, lease!, hour, "unobserved", td + 2_000);
      const request = {
        sitePk: lease!.sitePk,
        fromHour: hour,
        toHour: hour + 1,
      };
      await expect(
        readCloudflareHourTotals(db, request),
      ).resolves.toMatchObject([
        {
          hostname: host,
          requests: 3,
          responseBytes: 480,
          coverageUntil: data.until,
          sampling: "sampled",
          attempt: "unobserved",
        },
      ]);

      await attachCloudflareSite(
        env,
        target,
        { zoneId, token: token + "-rotated", hosts: [host], primary: true },
        td + 2_500,
      );
      await expect(
        publishCloudflareSnapshot(db, lease!, { ...data, now: td + 3_000 }),
      ).resolves.toBe(false);
      await expect(
        readAiRequestTopPaths(db, {
          ...request,
          source: "cloudflare",
          limit: 10,
        }),
      ).resolves.toEqual([{ hostname: host, path: "/a", requests: 3 }]);
      await expect(
        readPrimaryAiRequestHour(db, {
          sitePk: lease!.sitePk,
          hostname: host,
          hour,
        }),
      ).resolves.toMatchObject({
        source: "server",
        requests: null,
      });
      await expect(
        readPrimaryAiRequestHour(db, {
          sitePk: lease!.sitePk,
          hostname: host,
          hour: hour + 1,
        }),
      ).resolves.toMatchObject({
        source: "cloudflare",
        requests: null,
      });
      await detachCloudflareSite(env, target, td + 4_000);
      expect(await cloudflareSiteStatus(env, target)).toEqual([]);
      await expect(
        readCloudflareHourTotals(db, request),
      ).resolves.toMatchObject([{ requests: 3 }]);
      await attachCloudflareSite(
        env,
        target,
        { zoneId, hosts: [host], primary: true },
        td + 5_000,
      );
      await disableCloudflareZone(env, "other", zoneId, td + 6_000);
      const activeHost = await db.first<{ id: number }>({
        sql: "SELECT id FROM ai_cf_hosts WHERE active = 1",
      });
      const activeLease = await claimCloudflareHost(
        db,
        activeHost!.id,
        td + 6_000,
      );
      expect(activeLease).not.toBeNull();
      await disableCloudflareZone(env, target.teamId, zoneId, td + 7_000);
      expect(await cloudflareSiteStatus(env, target)).toEqual([]);
      await expect(
        db.first({
          sql: "SELECT enabled, token_ciphertext FROM ai_cf_connections",
        }),
      ).resolves.toEqual({ enabled: 0, token_ciphertext: "" });
      await expect(
        publishCloudflareSnapshot(db, activeLease!, {
          ...data,
          now: td + 8_000,
        }),
      ).resolves.toBe(false);
      expect(() => new CloudflareSyncError("truncated")).not.toThrow();
    } finally {
      vi.unstubAllGlobals();
      sqlite.close();
    }
  });
});
