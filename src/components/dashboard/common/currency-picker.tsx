import { useMemo, useState } from "react";
import { Button } from "@insightflare/ui/button";
import {
  ResponsiveSearchablePopover as SearchablePopover,
  ResponsiveSearchablePopoverContent as SearchablePopoverContent,
  ResponsiveSearchablePopoverTrigger as SearchablePopoverTrigger,
} from "@insightflare/ui/responsive-searchable-popover";
import { RiArrowDownSLine, RiCheckLine } from "@remixicon/react";

import { resolveCurrencyLabel } from "@/lib/i18n/code-labels";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { cn } from "@/lib/utils";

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
  id,
  locale,
  messages,
  label,
  value,
  display,
  groups,
  emptyOption,
  disabled,
  className,
  onChange,
}: {
  readonly id?: string;
  readonly locale: Locale;
  readonly messages: AppMessages;
  /** What is chosen here, for screen readers. */
  readonly label: string;
  readonly value: string;
  readonly display: string;
  readonly groups: readonly CurrencyPickerGroup[];
  /** Label of a first option without a currency; its value is "". */
  readonly emptyOption?: string;
  readonly disabled?: boolean;
  readonly className?: string;
  readonly onChange: (value: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const named = useMemo(
    () =>
      groups.map((group) => ({
        ...group,
        items: group.items.map((item) => ({
          ...item,
          name: resolveCurrencyLabel(item.currency, locale),
        })),
      })),
    [groups, locale],
  );
  const term = search.trim().toLowerCase();
  const shown = named.flatMap((group) => {
    const items = group.items.filter(({ currency, name }) =>
      `${currency} ${name}`.toLowerCase().includes(term),
    );
    return items.length ? [{ ...group, items }] : [];
  });
  const option = (key: string, code: string, name: string) => (
    <button
      key={key}
      type="button"
      aria-pressed={value === key}
      className="relative flex w-full cursor-default items-center gap-2 py-2 pr-8 pl-2 text-left text-xs outline-hidden transition-colors select-none hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent aria-pressed:bg-accent aria-pressed:text-accent-foreground"
      onClick={() => {
        setOpen(false);
        if (key !== value) onChange(key);
      }}
    >
      {code ? <span className="w-8 shrink-0 font-mono">{code}</span> : null}
      <span className={cn("min-w-0 truncate", code && "text-muted-foreground")}>
        {name}
      </span>
      {value === key ? (
        <RiCheckLine className="pointer-events-none absolute right-2 size-4" />
      ) : null}
    </button>
  );
  return (
    <SearchablePopover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) setSearch("");
      }}
    >
      <SearchablePopoverTrigger asChild>
        <Button
          id={id}
          type="button"
          variant="outline"
          disabled={disabled}
          aria-label={`${label}: ${display}`}
          className={cn("justify-between font-normal", className)}
        >
          <span className="min-w-0 truncate">{display}</span>
          <RiArrowDownSLine
            data-icon="inline-end"
            className="shrink-0 text-muted-foreground"
          />
        </Button>
      </SearchablePopoverTrigger>
      <SearchablePopoverContent
        align="end"
        sideOffset={4}
        className="w-64"
        drawerTitle={label}
        searchValue={search}
        searchPlaceholder={messages.revenue.searchCurrency}
        searchInputProps={{ autoFocus: true }}
        onSearchValueChange={setSearch}
      >
        {emptyOption !== undefined && !term
          ? option("", "", emptyOption)
          : null}
        {shown.map((group, index) => (
          <div key={group.key} className={cn(index > 0 && "border-t")}>
            {group.label ? (
              <div className="px-2 py-2 text-xs text-muted-foreground">
                {group.label}
              </div>
            ) : null}
            {group.items.map((item) =>
              option(item.value, item.currency, item.name),
            )}
          </div>
        ))}
        {shown.length ? null : (
          <div className="px-3 py-4 text-center text-xs text-muted-foreground">
            {messages.common.noData}
          </div>
        )}
      </SearchablePopoverContent>
    </SearchablePopover>
  );
}
