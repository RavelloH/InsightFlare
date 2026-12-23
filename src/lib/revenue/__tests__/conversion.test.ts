import { describe, expect, it } from "vitest";

import {
  conversionFactors,
  ratedCurrencies,
  type RateHistory,
} from "@/lib/revenue/conversion";

const day = (date: string) => Date.parse(date) / 86_400_000;

describe("ratedCurrencies", () => {
  it("needs no rates for dollars or for a single currency", () => {
    const days = (...codes: string[]) =>
      codes.map((currency) => ({ currency, day: 1 }));
    expect(ratedCurrencies([], "EUR")).toEqual([]);
    expect(ratedCurrencies(days("EUR"), "EUR")).toEqual([]);
    expect(ratedCurrencies(days("EUR", "USD"), "USD")).toEqual(["EUR"]);
    expect(ratedCurrencies(days("USD"), "EUR")).toEqual(["EUR"]);
    expect(ratedCurrencies(days("JPY", "EUR"), "GBP")).toEqual([
      "EUR",
      "GBP",
      "JPY",
    ]);
  });
});

describe("conversionFactors", () => {
  const histories = new Map<string, RateHistory>([
    ["JPY", { "2026-08-01": 150, "2026-08-03": 160 }],
    ["KWD", { "2026-08-01": 0.3 }],
    ["EUR", { "2026-08-01": 0.9, "2026-08-02": 0.8, "2026-08-20": 0.7 }],
  ]);
  const factor = (currency: string, date: string, target: string) => {
    const { factors, provisional } = conversionFactors(
      [{ currency, day: day(date) }],
      target,
      histories,
    );
    return [factors[0]?.[2], provisional];
  };

  it("respects the minor units of both currencies", () => {
    expect(factor("USD", "2026-08-01", "JPY")).toEqual([1.5, false]);
    expect(factor("JPY", "2026-08-01", "USD")[0]).toBeCloseTo(100 / 150);
    expect(factor("USD", "2026-08-01", "KWD")[0]).toBeCloseTo(3);
    expect(factor("EUR", "2026-08-01", "JPY")[0]).toBeCloseTo(150 / 0.9 / 100);
    expect(factor("CHF", "2026-08-01", "CHF")).toEqual([1, false]);
  });

  it("uses the latest earlier day that has both rates", () => {
    // A gap in the past stays as it is; a recent day will get its own rate.
    expect(factor("USD", "2026-08-02", "JPY")).toEqual([1.5, false]);
    expect(factor("USD", "2026-08-04", "JPY")).toEqual([1.6, true]);
    expect(factor("EUR", "2026-08-03", "JPY")[0]).toBeCloseTo(150 / 0.9 / 100);
  });

  it("never uses a later day or one more than a week before", () => {
    expect(factor("USD", "2026-07-31", "JPY")).toEqual([undefined, false]);
    expect(factor("USD", "2026-08-10", "JPY")).toEqual([1.6, true]);
    expect(factor("USD", "2026-08-11", "JPY")).toEqual([undefined, false]);
  });
});
