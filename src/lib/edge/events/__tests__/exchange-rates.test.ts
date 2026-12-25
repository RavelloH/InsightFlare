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

  it("keeps requests isolated so an aborted or failed request does not strand concurrent callers", async () => {
    let call = 0;
    request.mockImplementation(
      () =>
        new Promise<Response>((resolve, reject) => {
          call += 1;
          if (call === 1) {
            setTimeout(() => reject(new Error("request_aborted")), 10);
          } else {
            setTimeout(() => resolve(Response.json(file("EUR"))), 20);
          }
        }),
    );

    const first = readRateHistories({}, ["EUR"]);
    const second = readRateHistories({}, ["EUR"]);
    const firstExpectation = expect(first).rejects.toBeInstanceOf(
      ExchangeRatesUnavailableError,
    );
    await vi.advanceTimersByTimeAsync(20);
    await firstExpectation;
    expect((await second).get("EUR")).toEqual({ "2026-08-01": 1.5 });
    expect(request).toHaveBeenCalledTimes(2);

    // Subsequent call hits in-memory cache populated by the successful request.
    const third = await readRateHistories({}, ["EUR"]);
    expect(third.get("EUR")).toEqual({ "2026-08-01": 1.5 });
    expect(request).toHaveBeenCalledTimes(2);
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

    it("stores validated upstream responses with freshness headers and serves cold isolates from caches.default", async () => {
      const { store, match, put } = stubEdgeCache();
      request.mockImplementation(async () => Response.json(file("EUR")));

      const fetchedAt = Date.now();
      const first = await readRateHistories({}, ["EUR"]);
      expect(request).toHaveBeenCalledTimes(1);
      expect(put).toHaveBeenCalledTimes(1);
      const stored = store.get(
        "https://rates.insightflare.net/v1/revenue/history/EUR.json",
      );
      expect(stored?.status).toBe(200);
      const headers = new Headers(stored?.headers);
      expect(headers.get("cache-control")).toBe("public, max-age=3600");
      expect(headers.get("x-rates-fetched-at")).toBe(String(fetchedAt));
      expect(headers.get("date")).toBe(new Date(fetchedAt).toUTCString());

      // Simulate a fresh Worker isolate with empty in-memory cache.
      clearExchangeRates();
      const second = await readRateHistories({}, ["EUR"]);
      expect(second).toEqual(first);
      expect(request).toHaveBeenCalledTimes(1);
      expect(match).toHaveBeenCalledTimes(2);
    });

    it("preserves original absolute freshness across cache layers so a 59-minute-old edge cache hit expires at 60 minutes", async () => {
      const { match } = stubEdgeCache();
      request.mockImplementationOnce(async () =>
        Response.json(file("EUR", { rates: { "2026-08-01": 1.5 } })),
      );
      const initial = await readRateHistories({}, ["EUR"]);
      expect(initial.get("EUR")).toEqual({ "2026-08-01": 1.5 });
      expect(request).toHaveBeenCalledTimes(1);

      // 59 minutes later, a cold isolate reads from caches.default.
      vi.advanceTimersByTime(59 * 60 * 1000);
      clearExchangeRates();
      const fromEdge = await readRateHistories({}, ["EUR"]);
      expect(fromEdge.get("EUR")).toEqual({ "2026-08-01": 1.5 });
      expect(request).toHaveBeenCalledTimes(1);
      expect(match).toHaveBeenCalledTimes(2);

      // 30 seconds later (59m30s total), still fresh in memory without touching caches.default.
      vi.advanceTimersByTime(30 * 1000);
      expect((await readRateHistories({}, ["EUR"])).get("EUR")).toEqual({
        "2026-08-01": 1.5,
      });
      expect(request).toHaveBeenCalledTimes(1);
      expect(match).toHaveBeenCalledTimes(2);

      // 30 seconds later (60m total), original 1-hour TTL has elapsed -> must refresh upstream.
      vi.advanceTimersByTime(30 * 1000);
      request.mockImplementationOnce(async () =>
        Response.json(file("EUR", { rates: { "2026-08-01": 1.6 } })),
      );
      const refreshed = await readRateHistories({}, ["EUR"]);
      expect(refreshed.get("EUR")).toEqual({ "2026-08-01": 1.6 });
      expect(request).toHaveBeenCalledTimes(2);
    });

    it("falls back to stale in-memory rates when an expired edge cache entry and upstream both fail", async () => {
      stubEdgeCache();
      request.mockImplementationOnce(async () => Response.json(file("EUR")));
      const initial = await readRateHistories({}, ["EUR"]);

      vi.advanceTimersByTime(60 * 60 * 1000);
      request.mockRejectedValueOnce(new Error("offline"));
      expect(await readRateHistories({}, ["EUR"])).toEqual(initial);
      expect(request).toHaveBeenCalledTimes(2);
    });

    it.each([
      ["Age header", () => [["age", "3540"] as [string, string]]],
      [
        "Date header",
        () => [
          ["date", new Date(Date.now() - 59 * 60 * 1000).toUTCString()] as [
            string,
            string,
          ],
        ],
      ],
    ])(
      "preserves remaining TTL using %s when x-rates-fetched-at is absent",
      async (_name, buildHeaders) => {
        const { store } = stubEdgeCache();
        store.set(
          "https://rates.insightflare.net/v1/revenue/history/EUR.json",
          {
            body: JSON.stringify(file("EUR", { rates: { "2026-08-01": 1.5 } })),
            status: 200,
            headers: [["content-type", "application/json"], ...buildHeaders()],
          },
        );

        const fromEdge = await readRateHistories({}, ["EUR"]);
        expect(fromEdge.get("EUR")).toEqual({ "2026-08-01": 1.5 });
        expect(request).toHaveBeenCalledTimes(0);

        // 1 minute later (60m total age) -> memory expires and refreshes upstream.
        vi.advanceTimersByTime(60 * 1000);
        store.clear();
        request.mockImplementationOnce(async () =>
          Response.json(file("EUR", { rates: { "2026-08-01": 1.7 } })),
        );
        const refreshed = await readRateHistories({}, ["EUR"]);
        expect(refreshed.get("EUR")).toEqual({ "2026-08-01": 1.7 });
        expect(request).toHaveBeenCalledTimes(1);
      },
    );

    it("clamps future freshness timestamps to now so memory TTL never exceeds one hour", async () => {
      const { store } = stubEdgeCache();
      store.set("https://rates.insightflare.net/v1/revenue/history/EUR.json", {
        body: JSON.stringify(file("EUR", { rates: { "2026-08-01": 1.5 } })),
        status: 200,
        headers: [
          ["content-type", "application/json"],
          ["x-rates-fetched-at", String(Date.now() + 10 * 60 * 60 * 1000)],
        ],
      });

      expect((await readRateHistories({}, ["EUR"])).get("EUR")).toEqual({
        "2026-08-01": 1.5,
      });
      expect(request).toHaveBeenCalledTimes(0);

      vi.advanceTimersByTime(60 * 60 * 1000);
      store.clear();
      request.mockImplementationOnce(async () =>
        Response.json(file("EUR", { rates: { "2026-08-01": 1.8 } })),
      );
      expect((await readRateHistories({}, ["EUR"])).get("EUR")).toEqual({
        "2026-08-01": 1.8,
      });
      expect(request).toHaveBeenCalledTimes(1);
    });

    it("ignores edge-cache entries without freshness metadata and falls through to upstream", async () => {
      const { store } = stubEdgeCache();
      store.set("https://rates.insightflare.net/v1/revenue/history/EUR.json", {
        body: JSON.stringify(file("EUR", { rates: { "2026-08-01": 1.2 } })),
        status: 200,
        headers: [["content-type", "application/json"]],
      });
      request.mockImplementation(async () =>
        Response.json(file("EUR", { rates: { "2026-08-01": 1.5 } })),
      );

      const histories = await readRateHistories({}, ["EUR"]);
      expect(histories.get("EUR")).toEqual({ "2026-08-01": 1.5 });
      expect(request).toHaveBeenCalledTimes(1);
    });

    it("ignores corrupt edge-cache entries and falls through to upstream fetch", async () => {
      const { store } = stubEdgeCache();
      store.set("https://rates.insightflare.net/v1/revenue/history/EUR.json", {
        body: JSON.stringify(file("JPY")),
        status: 200,
        headers: [
          ["content-type", "application/json"],
          ["x-rates-fetched-at", String(Date.now())],
        ],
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

    it("serves 20 concurrent calls across 10 currencies from warm caches.default with 0 upstream fetches", async () => {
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
      request.mockImplementation(async (url) => {
        const code = /(\w+)\.json$/.exec(String(url))![1]!;
        return Response.json(file(code));
      });

      // Warm caches.default once.
      await readRateHistories({}, currencies);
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
