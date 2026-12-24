import { useMemo } from "react";

import {
  SearchablePicker,
  type SearchablePickerProps,
} from "@/components/dashboard/common/searchable-picker";
import { resolveCurrencyLabel } from "@/lib/i18n/code-labels";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";

export interface CurrencyPickerItem {
  /** Differs from the currency if a currency is offered in several groups. */
  readonly value: string;
  readonly currency: string;
}

export interface CurrencyPickerGroup {
  readonly key: string;
  readonly label?: string;
  readonly items: readonly CurrencyPickerItem[];
}

/** Choose a currency by its code or name. */
export function CurrencyPicker({
  locale,
  messages,
  groups,
  ...props
}: Omit<
  SearchablePickerProps,
  "groups" | "searchPlaceholder" | "emptyLabel" | "onSearch"
> & {
  readonly locale: Locale;
  readonly messages: AppMessages;
  readonly groups: readonly CurrencyPickerGroup[];
}) {
  const named = useMemo(
    () =>
      groups.map((group) => ({
        ...group,
        items: group.items.map(({ value, currency }) => ({
          value,
          code: currency,
          label: resolveCurrencyLabel(currency, locale),
        })),
      })),
    [groups, locale],
  );
  return (
    <SearchablePicker
      {...props}
      groups={named}
      searchPlaceholder={messages.revenue.searchCurrency}
      emptyLabel={messages.common.noData}
    />
  );
}
