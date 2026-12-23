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
});
