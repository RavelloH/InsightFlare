import { useMemo } from "react";
import { revenueCurrencies } from "@insightflare/sdk-core/currencies";

import { CurrencyPicker } from "@/components/dashboard/common/currency-picker";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";
import type { RevenueReporting } from "@/lib/revenue/report";

import { CONVERT_PARAM, CURRENCY_PARAM } from "./revenue-currency";

/** In the picker, a currency to convert to. */
const CONVERT_PREFIX = "convert:";

/** Show one original currency, or convert every order to one. */
export function RevenueCurrencyPicker({
  locale,
  messages,
  reporting,
  currencies,
  currency,
  searchParams,
  onChange,
}: {
  readonly locale: Locale;
  readonly messages: AppMessages;
  readonly reporting: RevenueReporting;
  /** The currencies in the report. */
  readonly currencies: readonly string[];
  readonly currency: string;
  readonly searchParams: { toString(): string };
  /** The address with the chosen currency. */
  readonly onChange: (params: URLSearchParams) => void;
}) {
  const labels = messages.revenue;
  const converted = reporting.currency !== null;
  const groups = useMemo(() => {
    const originals = converted ? reporting.originals : currencies;
    const all = new Set([
      ...(reporting.siteCurrency ? [reporting.siteCurrency] : []),
      ...originals,
      ...revenueCurrencies(),
    ]);
    return [
      {
        key: "original",
        label: labels.originalCurrencies,
        items: originals.map((code) => ({ value: code, currency: code })),
      },
      {
        key: "convert",
        label: labels.convertTo,
        items: [...all].map((code) => ({
          value: CONVERT_PREFIX + code,
          currency: code,
        })),
      },
    ];
  }, [converted, currencies, labels, reporting]);
  const select = (value: string) => {
    const params = new URLSearchParams(searchParams.toString());
    params.delete(CURRENCY_PARAM);
    params.delete(CONVERT_PARAM);
    if (!value.startsWith(CONVERT_PREFIX)) params.set(CURRENCY_PARAM, value);
    else {
      const code = value.slice(CONVERT_PREFIX.length);
      if (code !== reporting.siteCurrency) params.set(CONVERT_PARAM, code);
    }
    onChange(params);
  };
  return (
    <CurrencyPicker
      locale={locale}
      messages={messages}
      label={labels.currency}
      value={converted ? CONVERT_PREFIX + currency : currency}
      display={
        converted
          ? formatI18nTemplate(labels.convertedTo, { currency })
          : currency
      }
      groups={groups}
      onChange={select}
    />
  );
}
