import { createRequire } from "node:module";
import { dirname } from "node:path";

import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

interface MiniflareLike {
  dispatchFetch: (
    input: string,
    init?: RequestInit,
  ) => Promise<{
    status: number;
    json: () => Promise<unknown>;
  }>;
  dispose: () => Promise<void>;
}

const require = createRequire(import.meta.url);

function loadMiniflare(): {
  Miniflare: new (options: unknown) => MiniflareLike;
  convertV4MiniflareOptions: (options: unknown) => unknown;
} {
  return require(
    require.resolve("miniflare", {
      paths: [dirname(require.resolve("wrangler"))],
    }),
  ) as {
    Miniflare: new (options: unknown) => MiniflareLike;
    convertV4MiniflareOptions: (options: unknown) => unknown;
  };
}

describe("exchange-rates in workerd", () => {
  let mf: MiniflareLike;

  beforeAll(async () => {
    const bundle = await build({
      stdin: {
        resolveDir: process.cwd(),
        contents: `
import {
  clearExchangeRates,
  readRateHistories,
} from "./src/lib/edge/events/exchange-rates";

export default {
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/clear") {
      clearExchangeRates();
      return Response.json({ ok: true });
    }
    if (url.pathname === "/cache-headers") {
      const code = url.searchParams.get("currency") || "GBP";
      const target = "https://rates.example.com/v1/revenue/history/" + code + ".json";
      const cached = await caches.default.match(new Request(target, { method: "GET" }));
      if (!cached) return Response.json({ hit: false });
      await cached.body?.cancel();
      return Response.json({
        hit: true,
        cacheControl: cached.headers.get("cache-control"),
        date: cached.headers.get("date"),
        fetchedAt: cached.headers.get("x-rates-fetched-at"),
      });
    }
    if (url.pathname === "/upstream-stats") {
      const res = await fetch("https://rates.example.com/__stats");
      return Response.json(await res.json());
    }
    const currencies = (url.searchParams.get("currencies") || "EUR").split(",");
    const histories = await readRateHistories(
      { EXCHANGE_RATE_API_BASE_URL: "https://rates.example.com" },
      currencies,
    );
    return Response.json(Object.fromEntries(histories.entries()));
  },
};`,
      },
      bundle: true,
      write: false,
      format: "esm",
      platform: "neutral",
      external: ["node:*"],
    });

    const { Miniflare, convertV4MiniflareOptions } = loadMiniflare();
    mf = new Miniflare(
      convertV4MiniflareOptions({
        workers: [
          {
            name: "rates-worker",
            modules: true,
            script: bundle.outputFiles[0]!.text,
            compatibilityDate: "2026-03-01",
            compatibilityFlags: ["nodejs_compat"],
            outboundService: "upstream",
          },
          {
            name: "upstream",
            modules: true,
            compatibilityDate: "2026-03-01",
            script: `
const counts = {};
export default {
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/__stats") {
      return Response.json(counts);
    }
    const match = /^\\/v1\\/revenue\\/history\\/(\\w+)\\.json$/.exec(url.pathname);
    if (!match) return new Response("not found", { status: 404 });
    const code = match[1];
    counts[code] = (counts[code] || 0) + 1;
    // Hold the first EUR request so the caller can cancel it mid-flight.
    if (code === "EUR" && counts[code] === 1) {
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
    return Response.json({
      schema: 1,
      base: "USD",
      currency: code,
      rates: { "2026-08-01": 1.5 },
    });
  },
};`,
          },
        ],
      }),
    );
  }, 30_000);

  afterAll(async () => {
    await mf?.dispose();
  });

  it("handles cancelled originating request without stranding concurrent or subsequent callers", async () => {
    const controller = new AbortController();
    const cancelledRequest = mf
      .dispatchFetch("https://app.example.com/rates?currencies=EUR", {
        signal: controller.signal,
      })
      .catch((error: unknown) => error);

    // Give the first request time to start its slow upstream fetch, then start a second request
    // and abort the originating request mid-flight.
    await new Promise((resolve) => setTimeout(resolve, 30));
    const concurrentRequest = mf.dispatchFetch(
      "https://app.example.com/rates?currencies=EUR",
    );
    controller.abort();

    const [cancelledResult, concurrentResponse] = await Promise.all([
      cancelledRequest,
      concurrentRequest,
    ]);
    expect(cancelledResult).toBeInstanceOf(Error);
    expect(concurrentResponse.status).toBe(200);
    expect(await concurrentResponse.json()).toEqual({
      EUR: { "2026-08-01": 1.5 },
    });

    // A subsequent request also succeeds cleanly.
    const followUp = await mf.dispatchFetch(
      "https://app.example.com/rates?currencies=EUR",
    );
    expect(followUp.status).toBe(200);
    expect(await followUp.json()).toEqual({
      EUR: { "2026-08-01": 1.5 },
    });
  });

  it("stores absolute freshness headers in caches.default and serves cold-memory requests without upstream fetches", async () => {
    const first = await mf.dispatchFetch(
      "https://app.example.com/rates?currencies=GBP",
    );
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({
      GBP: { "2026-08-01": 1.5 },
    });

    const headersResponse = await mf.dispatchFetch(
      "https://app.example.com/cache-headers?currency=GBP",
    );
    const cacheInfo = (await headersResponse.json()) as {
      hit: boolean;
      cacheControl: string | null;
      date: string | null;
      fetchedAt: string | null;
    };
    expect(cacheInfo.hit).toBe(true);
    expect(cacheInfo.cacheControl).toBe("public, max-age=3600");
    expect(cacheInfo.date).toBeTruthy();
    expect(Number(cacheInfo.fetchedAt)).toBeGreaterThan(0);

    // Clear in-memory cache to simulate a cold isolate and verify caches.default serves it.
    await mf.dispatchFetch("https://app.example.com/clear");
    const second = await mf.dispatchFetch(
      "https://app.example.com/rates?currencies=GBP",
    );
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({
      GBP: { "2026-08-01": 1.5 },
    });

    const statsResponse = await mf.dispatchFetch(
      "https://app.example.com/upstream-stats",
    );
    const stats = (await statsResponse.json()) as Record<string, number>;
    expect(stats.GBP).toBe(1);
  });
});
