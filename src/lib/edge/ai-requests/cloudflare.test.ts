import { describe, expect, it, vi } from "vitest";

import { createMigratedDatabase } from "@/../scripts/schema/database";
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
import type { Env } from "@/lib/edge/types";

const zoneId = "a".repeat(32);
const td = Date.parse("2027-01-02T11:00:00Z");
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
      expect((await tick(td)).summary).toMatchObject({ queries: 1, failed: 1 });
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
    } finally {
      clock.mockRestore();
      vi.unstubAllGlobals();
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
