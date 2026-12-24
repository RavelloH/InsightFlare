import { useState } from "react";
import { isRevenueCurrency } from "@insightflare/sdk-core/currencies";

import type { RevenueCurrencySource } from "@/lib/dashboard/client/data/revenue";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";
import type { RevenueReporting } from "@/lib/revenue/report";

export const CURRENCY_PARAM = "currency";
export const CONVERT_PARAM = "convert";
/** Shown while there are no orders and the site has no report currency. */
const FALLBACK_CURRENCY = "USD";

export interface CurrencyRequest {
  /** The original currency in the address, or "". */
  readonly requested: string;
  /** Reports with the same mode are the same. A report holds every original
   * currency, so choosing one of them reads nothing. */
  readonly mode: string;
  /** Null to let the site decide. */
  readonly source: RevenueCurrencySource | null;
}

/** The currency that the address of a page asks for. */
export function currencyRequest(params: {
  get(name: string): string | null;
}): CurrencyRequest {
  const requested = params.get(CURRENCY_PARAM) ?? "";
  const target = params.get(CONVERT_PARAM) ?? "";
  if (isRevenueCurrency(target))
    return {
      requested,
      mode: target,
      source: { currency: target, converted: true },
    };
  return isRevenueCurrency(requested)
    ? {
        requested,
        mode: "original",
        source: { currency: requested, converted: false },
      }
    : { requested, mode: "site", source: null };
}

/** The currency to show; "" until there is a report. */
export function useReportCurrency(
  { requested }: CurrencyRequest,
  reporting: RevenueReporting | null | undefined,
  currencies: readonly string[] | undefined,
): { readonly currency: string; readonly converted: boolean } {
  // Without a choice, keep the currency on screen while a filter changes
  // which one has the most orders.
  const [shown, setShown] = useState("");
  const converted = Boolean(reporting?.currency);
  const original =
    [requested, shown].find((code) => currencies?.includes(code)) ??
    currencies?.[0];
  if (!converted && original && original !== shown) setShown(original);
  return {
    // Without orders, the page still shows its zeros in some currency.
    currency: reporting
      ? (reporting.currency ??
        original ??
        [requested, shown].find(isRevenueCurrency) ??
        FALLBACK_CURRENCY)
      : "",
    converted,
  };
}

/** How the amounts were converted, or why not. */
export function reportingNotes(
  labels: AppMessages["revenue"],
  reporting: RevenueReporting | null | undefined,
): string[] {
  if (!reporting) return [];
  const { currency, originals, provisional, unavailable } = reporting;
  return [
    ...(unavailable ? [labels.ratesUnavailable] : []),
    ...(currency && originals.some((code) => code !== currency)
      ? [
          formatI18nTemplate(labels.convertedNotice, { currency }) +
            (provisional ? ` ${labels.provisionalNotice}` : ""),
        ]
      : []),
  ];
}
