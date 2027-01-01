import { type ReactNode, useState } from "react";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { Button } from "@insightflare/ui/button";
import {
  ResponsiveSearchablePopover as SearchablePopover,
  ResponsiveSearchablePopoverContent as SearchablePopoverContent,
  ResponsiveSearchablePopoverTrigger as SearchablePopoverTrigger,
} from "@insightflare/ui/responsive-searchable-popover";
import { RiArrowDownSLine, RiCheckLine } from "@remixicon/react";

import { cn } from "@/lib/utils";

export interface SearchablePickerItem {
  readonly value: string;
  readonly label: string;
  /** A short code in front of the label. */
  readonly code?: string;
  /** Listed, but cannot be chosen. */
  readonly disabled?: boolean;
}

export interface SearchablePickerGroup {
  readonly key: string;
  readonly label?: string;
  readonly items: readonly SearchablePickerItem[];
}

export interface SearchablePickerProps {
  readonly id?: string;
  /** What is chosen here, for screen readers. */
  readonly label: string;
  readonly value: string;
  readonly display: string;
  /** Shows it in another way than as plain text. */
  readonly children?: ReactNode;
  /** In front of what is chosen. */
  readonly icon?: ReactNode;
  readonly groups: readonly SearchablePickerGroup[];
  readonly searchPlaceholder: string;
  readonly emptyLabel: string;
  /** Label of a first option without a value. */
  readonly emptyOption?: string;
  /** Always offered first, for a choice that is not in the list. */
  readonly action?: {
    readonly label: string;
    readonly icon?: ReactNode;
    readonly active: boolean;
    readonly onSelect: () => void;
  };
  readonly disabled?: boolean;
  readonly className?: string;
  readonly align?: "start" | "end";
  readonly onChange: (value: string) => void;
  /** Also called with "" when the picker opens. */
  readonly onSearch?: (term: string) => void;
}

const OPTION_CLASS =
  "relative flex w-full cursor-default items-center gap-2 py-2 pr-8 pl-2 text-left text-xs outline-hidden transition-colors select-none hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent aria-pressed:bg-accent aria-pressed:text-accent-foreground";

const Chosen = () => (
  <RiCheckLine className="pointer-events-none absolute right-2 size-4" />
);

/** Choose one of many values by typing a part of its name. */
export function SearchablePicker({
  id,
  label,
  value,
  display,
  children,
  icon,
  groups,
  searchPlaceholder,
  emptyLabel,
  emptyOption,
  action,
  disabled,
  className,
  align = "end",
  onChange,
  onSearch,
}: SearchablePickerProps) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const updateSearch = (next: string) => {
    setSearch(next);
    onSearch?.(next.trim());
  };
  const term = search.trim().toLowerCase();
  const shown = groups.flatMap((group) => {
    const items = group.items.filter((item) =>
      `${item.code ?? ""} ${item.label}`.toLowerCase().includes(term),
    );
    return items.length ? [{ ...group, items }] : [];
  });
  const option = (item: SearchablePickerItem) => (
    <button
      key={item.value}
      type="button"
      aria-pressed={value === item.value}
      disabled={item.disabled}
      className={cn(
        OPTION_CLASS,
        item.disabled && "pointer-events-none opacity-50",
      )}
      onClick={() => {
        setOpen(false);
        if (item.value !== value) onChange(item.value);
      }}
    >
      {item.code ? (
        <span className="w-8 shrink-0 font-mono">{item.code}</span>
      ) : null}
      <span
        className={cn("min-w-0 truncate", item.code && "text-muted-foreground")}
      >
        {item.label}
      </span>
      {value === item.value ? <Chosen /> : null}
    </button>
  );
  return (
    <SearchablePopover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) updateSearch("");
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
          {icon}
          {children ?? <span className="min-w-0 truncate">{display}</span>}
          <RiArrowDownSLine
            data-icon="inline-end"
            className="shrink-0 text-muted-foreground"
          />
        </Button>
      </SearchablePopoverTrigger>
      <SearchablePopoverContent
        align={align}
        sideOffset={4}
        className="w-64"
        drawerTitle={label}
        searchValue={search}
        searchPlaceholder={searchPlaceholder}
        searchInputProps={{ autoFocus: true }}
        onSearchValueChange={updateSearch}
      >
        <AutoResizer initial={false} duration={0.15}>
          {action ? (
            <button
              type="button"
              aria-pressed={action.active}
              className={cn(OPTION_CLASS, "border-b")}
              onClick={() => {
                setOpen(false);
                action.onSelect();
              }}
            >
              {action.icon}
              <span className="min-w-0 truncate">{action.label}</span>
              {action.active ? <Chosen /> : null}
            </button>
          ) : null}
          {emptyOption !== undefined && !term
            ? option({ value: "", label: emptyOption })
            : null}
          {shown.map((group, index) => (
            <div key={group.key} className={cn(index > 0 && "border-t")}>
              {group.label ? (
                <div className="px-2 py-2 text-xs text-muted-foreground">
                  {group.label}
                </div>
              ) : null}
              {group.items.map(option)}
            </div>
          ))}
          {shown.length ? null : (
            <div className="px-3 py-4 text-center text-xs text-muted-foreground">
              {emptyLabel}
            </div>
          )}
        </AutoResizer>
      </SearchablePopoverContent>
    </SearchablePopover>
  );
}
