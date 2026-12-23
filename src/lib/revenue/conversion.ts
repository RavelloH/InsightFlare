import { currencyExponent } from "@insightflare/sdk-core/currencies";

/**
 * Orders in several currencies, converted to one. Every order is converted on
 * its own and rounded to a minor unit, so rows always add up to their total.
 * The rate is the one of the UTC day of the purchase, also for refunds: a full
 * refund cancels its order exactly.
 */

const DAY_MS = 86_400_000;
/** Days to look back when a day has no rate. Later days are never used. */
export const RATE_LOOKBACK_DAYS = 7;

/** Units per US dollar by UTC date, such as `2026-08-10`. */
export type RateHistory = Readonly<Record<string, number>>;

/** A currency with a purchase on this day, in days since 1970. */
export interface CurrencyDay {
  readonly currency: string;
  readonly day: number;
}

export interface ConversionFactors {
  /** Currency, day, and target minor units per source minor unit. */
  readonly factors: readonly (readonly [string, number, number])[];
  /** Some days are too recent to have a rate of their own yet. */
  readonly provisional: boolean;
}

/** The currencies whose rates are needed; the base of the rates has none. */
export function ratedCurrencies(
  days: readonly CurrencyDay[],
  target: string,
): string[] {
  const codes = new Set(days.map(({ currency }) => currency));
  codes.delete(target);
  if (codes.size) codes.add(target);
  codes.delete("USD");
  return [...codes].sort();
}

const isoDay = (day: number) =>
  new Date(day * DAY_MS).toISOString().slice(0, 10);

/** Days without a usable rate are left out. */
export function conversionFactors(
  days: readonly CurrencyDay[],
  target: string,
  histories: ReadonlyMap<string, RateHistory>,
): ConversionFactors {
  const rate = (currency: string, date: string) =>
    currency === "USD" ? 1 : histories.get(currency)?.[date];
  const lastDates = new Map(
    [...histories].map(([currency, history]) => [
      currency,
      Object.keys(history).reduce((a, b) => (a > b ? a : b), ""),
    ]),
  );
  const isRecent = (currency: string, day: number) =>
    isoDay(day) > (lastDates.get(currency) ?? "9999");
  let provisional = false;
  const factors: [string, number, number][] = [];
  for (const { currency, day } of days) {
    if (currency === target) {
      factors.push([currency, day, 1]);
      continue;
    }
    for (let back = 0; back <= RATE_LOOKBACK_DAYS; back += 1) {
      const date = isoDay(day - back);
      const from = rate(currency, date);
      const to = rate(target, date);
      if (!from || !to) continue;
      if (back && (isRecent(currency, day) || isRecent(target, day)))
        provisional = true;
      const shift =
        (currencyExponent(target) ?? 0) - (currencyExponent(currency) ?? 0);
      const ratio = to / from;
      factors.push([
        currency,
        day,
        shift < 0 ? ratio / 10 ** -shift : ratio * 10 ** shift,
      ]);
      break;
    }
  }
  return { factors, provisional };
}
