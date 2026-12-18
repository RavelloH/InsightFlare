import { useMemo } from "react";
import {
  type TabbedDataTableColumn,
  TabbedDataTableView,
  type TabbedDataTableViewState,
} from "@insightflare/ui/tabbed-table";

import { numberFormat } from "@/lib/dashboard/format";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";

import type { CardStatus } from "./card-shell";
import { CategoryLabel, useCategoryPresentation } from "./category-labels";

export interface CategoryTableRow {
  readonly key: string;
  readonly label: string;
  readonly values: Readonly<Record<string, number>>;
}

export interface CategoryTableColumn {
  readonly key: string;
  readonly label: string;
}

const TABS = [{ value: "rows", label: "" }] as const;

/**
 * Card tables, the ranking and the canvas data table alike: fixed layout
 * inside a card, so numeric columns keep their width and long labels end
 * in an ellipsis instead of widening the table, and the header stays in
 * view while rows scroll.
 */
export const CARD_TABLE_CLASS =
  "border-0 bg-transparent [&_table]:table-fixed [&_th:first-child>div]:truncate [&_thead_th]:sticky [&_thead_th]:top-0 [&_thead_th]:z-[1] [&_thead_th]:bg-card";

/** The table's own loading/empty rows match the analysis tables; failures
 * stay with the card shell's notice. */
export function categoryTableState(
  status: CardStatus,
): TabbedDataTableViewState | null {
  if (status === "loading") return "loading";
  if (status === "ready") return "ready";
  if (status === "empty") return "empty";
  return null;
}

/**
 * The analysis pages' tabbed table without tabs: same header, muted share
 * fill, row motion, sorting and loading/empty rows, sized to the card.
 */
export function CategoryTable({
  rows,
  columns,
  dimension,
  dimensionLabel,
  state,
  locale,
  messages,
  onSelect,
}: {
  readonly rows: readonly CategoryTableRow[];
  readonly columns: readonly CategoryTableColumn[];
  readonly dimension: unknown;
  readonly dimensionLabel: string;
  readonly state: TabbedDataTableViewState;
  readonly locale: Locale;
  readonly messages: AppMessages;
  /** Applies the row as a dashboard filter; null when not filterable. */
  readonly onSelect: ((key: string) => void) | null;
}) {
  const present = useCategoryPresentation(dimension, locale, messages);
  const tableColumns = useMemo(
    () =>
      columns.map(
        (column): TabbedDataTableColumn<CategoryTableRow, string, "rows"> => ({
          key: column.key,
          label: column.label,
          getValue: (row) => row.values[column.key] ?? 0,
          format: (value) => numberFormat(locale, value),
          className: "font-mono tabular-nums",
        }),
      ),
    [columns, locale],
  );
  return (
    <TabbedDataTableView
      tabs={TABS}
      columns={tableColumns}
      rows={rows}
      state={state}
      headerHidden
      labelColumnLabel={dimensionLabel}
      loadingLabel={messages.common.loading}
      emptyLabel={messages.common.noData}
      className={`h-full ${CARD_TABLE_CLASS}`}
      viewportClassName="h-full max-h-none"
      getRowKey={(row) => row.key}
      getRowInteractive={() => onSelect !== null}
      onRowClick={onSelect ? (row) => onSelect(row.key) : undefined}
      renderLabel={(row) => <CategoryLabel presentation={present(row.label)} />}
    />
  );
}
