import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  clearExchangeRates,
  ExchangeRatesUnavailableError,
  readRateHistories,
} from "@/lib/edge/events/exchange-rates";

const file = (currency: string, change: object = {}) => ({
  schema: 1,
  base: "USD",
  currency,
  rates: { "2026-08-01": 1.5 },
  ...change,
});

describe("readRateHistories", () => {
  const request = vi.fn<typeof fetch>();
  beforeEach(() => {
    vi.useFakeTimers();
    clearExchangeRates();
    request.mockReset();
    vi.stubGlobal("fetch", request);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("reads from a mirror and keeps old rates when it fails", async () => {
    const env = { EXCHANGE_RATE_API_BASE_URL: "https://rates.example.com/x/" };
    request.mockImplementation(async () => Response.json(file("EUR")));
    const first = await readRateHistories(env, ["EUR", "not a currency"]);
    expect([...first.keys()]).toEqual(["EUR"]);
    expect(request.mock.calls.map(([url]) => url)).toEqual([
      "https://rates.example.com/x/v1/revenue/history/EUR.json",
    ]);
    vi.advanceTimersByTime(2 * 60 * 60 * 1000);
    request.mockRejectedValue(new Error("offline"));
    expect(await readRateHistories(env, ["EUR"])).toEqual(first);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["another currency", () => Response.json(file("JPY"))],
    ["another base", () => Response.json(file("EUR", { base: "EUR" }))],
    [
      "an invalid rate",
      () => Response.json(file("EUR", { rates: { "2026-08-01": 0 } })),
    ],
    ["no rates", () => Response.json(file("EUR", { rates: null }))],
    ["no JSON", () => new Response("<html>")],
    ["an error", () => new Response("", { status: 404 })],
    ["a redirect", () => new Response("", { status: 302 })],
    ["too much data", () => new Response("x".repeat(600 * 1024))],
  ])("rejects %s", async (_name, response) => {
    request.mockImplementation(async () => response());
    await expect(readRateHistories({}, ["EUR"])).rejects.toBeInstanceOf(
      ExchangeRatesUnavailableError,
    );
  });

  it("reads many currencies over several requests", async () => {
    request.mockImplementation(async (url) =>
      Response.json(file(/(\w+)\.json$/.exec(String(url))![1]!)),
    );
    const { revenueCurrencies } =
      await import("@insightflare/sdk-core/currencies");
    const codes = revenueCurrencies().slice(0, 50);
    await expect(readRateHistories({}, codes)).rejects.toBeInstanceOf(
      ExchangeRatesUnavailableError,
    );
    expect(request).toHaveBeenCalledTimes(40);
    expect((await readRateHistories({}, codes)).size).toBe(50);
    expect(request).toHaveBeenCalledTimes(50);
  });

  it("deduplicates repeated currency codes without wasting fetch budget", async () => {
    request.mockImplementation(async (url) =>
      Response.json(file(/(\w+)\.json$/.exec(String(url))![1]!)),
    );
    const { revenueCurrencies } =
      await import("@insightflare/sdk-core/currencies");
    const unique = revenueCurrencies().slice(0, 30);
    const duplicated = [...unique, ...unique];
    const histories = await readRateHistories({}, duplicated);
    expect(histories.size).toBe(30);
    expect(request).toHaveBeenCalledTimes(30);
  });

  it("coalesces concurrent cold misses into a single upstream fetch", async () => {
    let resolveFetch: ((response: Response) => void) | undefined;
    request.mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    );
    const pending = Promise.all([
      readRateHistories({}, ["EUR"]),
      readRateHistories({}, ["EUR"]),
      readRateHistories({}, ["EUR"]),
    ]);
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    resolveFetch!(Response.json(file("EUR")));
    const results = await pending;
    expect(request).toHaveBeenCalledTimes(1);
    for (const result of results) {
      expect(result.get("EUR")).toEqual({ "2026-08-01": 1.5 });
    }
  });

  it("coalesces post-TTL refreshes and falls back to stale rates for all waiters", async () => {
    request.mockImplementationOnce(async () => Response.json(file("EUR")));
    const initial = await readRateHistories({}, ["EUR"]);
    expect(request).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(2 * 60 * 60 * 1000);
    let rejectFetch: ((reason?: unknown) => void) | undefined;
    request.mockImplementationOnce(
      () =>
        new Promise<Response>((_resolve, reject) => {
          rejectFetch = reject;
        }),
    );

    const pending = Promise.all([
      readRateHistories({}, ["EUR"]),
      readRateHistories({}, ["EUR"]),
      readRateHistories({}, ["EUR"]),
    ]);
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    rejectFetch!(new Error("upstream_down"));

    const results = await pending;
    expect(request).toHaveBeenCalledTimes(2);
    for (const result of results) {
      expect(result).toEqual(initial);
    }
  });

  it("clears in-flight entries on rejection so subsequent calls retry", async () => {
    let rejectFetch: ((reason?: unknown) => void) | undefined;
    request.mockImplementationOnce(
      () =>
        new Promise<Response>((_resolve, reject) => {
          rejectFetch = reject;
        }),
    );

    const first = readRateHistories({}, ["EUR"]);
    const second = readRateHistories({}, ["EUR"]);
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    rejectFetch!(new Error("temporary_outage"));

    await expect(first).rejects.toBeInstanceOf(ExchangeRatesUnavailableError);
    await expect(second).rejects.toBeInstanceOf(ExchangeRatesUnavailableError);

    request.mockImplementationOnce(async () => Response.json(file("EUR")));
    const recovered = await readRateHistories({}, ["EUR"]);
    expect(request).toHaveBeenCalledTimes(2);
    expect(recovered.get("EUR")).toEqual({ "2026-08-01": 1.5 });
  });

  describe("Cloudflare Cache API backing", () => {
    function stubEdgeCache() {
      const store = new Map<
        string,
        { body: string; status: number; headers: [string, string][] }
      >();
      const match = vi.fn(async (key: Request | string) => {
        const url = typeof key === "string" ? key : key.url;
        const entry = store.get(url);
        return entry
          ? new Response(entry.body, {
              status: entry.status,
              headers: entry.headers,
            })
          : undefined;
      });
      const put = vi.fn(async (key: Request | string, response: Response) => {
        const url = typeof key === "string" ? key : key.url;
        const headers: [string, string][] = [];
        response.headers.forEach((value, name) => {
          headers.push([name, value]);
        });
        store.set(url, {
          body: await response.text(),
          status: response.status,
          headers,
        });
      });
      vi.stubGlobal("caches", { default: { match, put } });
      return { store, match, put };
    }

    it("stores validated upstream responses and serves cold isolates from caches.default", async () => {
      const { store, match, put } = stubEdgeCache();
      request.mockImplementation(async () => Response.json(file("EUR")));

      const first = await readRateHistories({}, ["EUR"]);
      expect(request).toHaveBeenCalledTimes(1);
      expect(put).toHaveBeenCalledTimes(1);
      const stored = store.get(
        "https://rates.insightflare.net/v1/revenue/history/EUR.json",
      );
      expect(stored?.status).toBe(200);
      expect(new Headers(stored?.headers).get("cache-control")).toBe(
        "public, max-age=3600",
      );

      // Simulate a fresh Worker isolate with empty in-memory cache.
      clearExchangeRates();
      const second = await readRateHistories({}, ["EUR"]);
      expect(second).toEqual(first);
      expect(request).toHaveBeenCalledTimes(1);
      expect(match).toHaveBeenCalledTimes(2);
    });

    it("ignores corrupt edge-cache entries and falls through to upstream fetch", async () => {
      const { store } = stubEdgeCache();
      store.set("https://rates.insightflare.net/v1/revenue/history/EUR.json", {
        body: JSON.stringify(file("JPY")),
        status: 200,
        headers: [["content-type", "application/json"]],
      });
      request.mockImplementation(async () => Response.json(file("EUR")));

      const histories = await readRateHistories({}, ["EUR"]);
      expect(histories.get("EUR")).toEqual({ "2026-08-01": 1.5 });
      expect(request).toHaveBeenCalledTimes(1);
    });

    it.each([
      ["non-200 status", () => new Response("", { status: 500 })],
      ["oversized body", () => new Response("x".repeat(600 * 1024))],
      [
        "schema-invalid payload",
        () => Response.json(file("EUR", { rates: { "2026-08-01": -1 } })),
      ],
    ])("never writes %s to caches.default", async (_name, response) => {
      const { put } = stubEdgeCache();
      request.mockImplementation(async () => response());
      await expect(readRateHistories({}, ["EUR"])).rejects.toBeInstanceOf(
        ExchangeRatesUnavailableError,
      );
      expect(put).not.toHaveBeenCalled();
    });

    it("falls back cleanly when caches.default match or put throws", async () => {
      const match = vi.fn(async () => {
        throw new Error("cache_match_failed");
      });
      const put = vi.fn(async () => {
        throw new Error("cache_put_failed");
      });
      vi.stubGlobal("caches", { default: { match, put } });
      request.mockImplementationOnce(async () => Response.json(file("EUR")));

      const initial = await readRateHistories({}, ["EUR"]);
      expect(initial.get("EUR")).toEqual({ "2026-08-01": 1.5 });
      expect(request).toHaveBeenCalledTimes(1);

      // Post-TTL: both Cache API match and upstream fetch fail -> stale fallback.
      vi.advanceTimersByTime(2 * 60 * 60 * 1000);
      request.mockRejectedValueOnce(new Error("offline"));
      expect(await readRateHistories({}, ["EUR"])).toEqual(initial);
      expect(request).toHaveBeenCalledTimes(2);
    });

    it("coalesces 20 concurrent calls across 10 currencies on cold miss and warm edge-cache hit", async () => {
      const { store } = stubEdgeCache();
      const currencies = [
        "EUR",
        "GBP",
        "JPY",
        "CAD",
        "AUD",
        "CHF",
        "CNY",
        "SEK",
        "NOK",
        "NZD",
      ];
      request.mockImplementation(
        (url) =>
          new Promise<Response>((resolve) => {
            const code = /(\w+)\.json$/.exec(String(url))![1]!;
            setTimeout(() => resolve(Response.json(file(code))), 100);
          }),
      );

      // Cold miss: 20 concurrent callers across 10 currencies -> 10 upstream fetches.
      const coldPromise = Promise.all(
        Array.from({ length: 20 }, () => readRateHistories({}, currencies)),
      );
      await vi.advanceTimersByTimeAsync(100);
      const coldResults = await coldPromise;
      expect(coldResults).toHaveLength(20);
      expect(request).toHaveBeenCalledTimes(10);
      expect(store.size).toBe(10);

      // Warm edge-cache hit in a fresh isolate -> 0 additional upstream fetches.
      clearExchangeRates();
      const warmResults = await Promise.all(
        Array.from({ length: 20 }, () => readRateHistories({}, currencies)),
      );
      expect(warmResults).toHaveLength(20);
      expect(request).toHaveBeenCalledTimes(10);
    });
  });
});
