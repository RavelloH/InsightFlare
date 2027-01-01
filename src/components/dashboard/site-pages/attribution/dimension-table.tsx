import {
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { sortLocalTableRows } from "@insightflare/product-ui/tabbed-table";

import { filterRowAction } from "@/components/dashboard/common/row-actions";
import {
  TabbedDataTableCard,
  type TabbedDataTableColumn,
  type TabbedDataTableLoader,
  type TabbedDataTableSortState,
} from "@/components/dashboard/common/tabbed-data-table-card";
import { CategoryLabel } from "@/components/dashboard/custom-dashboards/category-labels";
import { plainPresentation } from "@/components/dashboard/site-pages/revenue/revenue-labels";
import type {
  AttributionDimension,
  AttributionMatch,
} from "@/lib/attribution/report";
import { numberFormat } from "@/lib/dashboard/format";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";

import {
  type Dimensions,
  dimensionTabs,
  useValuePresentation,
} from "./attribution-values";

/** Values chosen by people, so "Direct" can be a real name here. */
const FREE_NAMES: ReadonlySet<AttributionDimension> = new Set([
  "source",
  "medium",
  "campaign",
  "term",
  "content",
]);

export interface DimensionRow {
  readonly key: string;
  /** Null without a known session; "" if the value is empty. */
  readonly value: string | null;
  /** Set on the row that adds up the values beyond the limit. Null if their
   * number is not the same in all columns. */
  readonly otherValues?: number | null;
}

/** The selection does not apply to the dimension that it is made in. */
export const matchFor = (
  match: AttributionMatch | null,
  dimension: AttributionDimension,
): AttributionMatch | undefined =>
  match && match.dimension !== dimension ? match : undefined;

/** What the tables of the page have in common. */
export interface DimensionTableContext {
  readonly locale: Locale;
  readonly messages: AppMessages;
  /** Changes with everything that the rows depend on but the selection. */
  readonly requestKey: string;
  readonly enabled: boolean;
  /** The value whose credits all other dimensions show. */
  readonly match: AttributionMatch | null;
  readonly onMatch: (match: AttributionMatch | null) => void;
}

/** A table with one dimension at a time, whose rows can be selected. */
export function DimensionTable<Row extends DimensionRow, Key extends string>({
  locale,
  messages,
  requestKey,
  enabled,
  match,
  onMatch,
  dimensions,
  columns,
  loadRows,
  shownKey,
  defaultSort,
  headerRight,
}: DimensionTableContext & {
  readonly dimensions: Dimensions;
  readonly columns: readonly TabbedDataTableColumn<
    Row,
    Key,
    AttributionDimension
  >[];
  readonly loadRows: (dimension: AttributionDimension) => Promise<Row[]>;
  /** What the columns show, which changes without new rows. */
  readonly shownKey: string;
  readonly defaultSort: TabbedDataTableSortState<Key>;
  readonly headerRight?: ReactNode;
}) {
  const labels = messages.attribution;
  const [dimension, setDimension] = useState<AttributionDimension>(
    dimensions[0],
  );
  const tabs = useMemo(
    () => dimensionTabs(dimensions, messages),
    [dimensions, messages],
  );
  const presentValue = useValuePresentation(dimension, locale, messages);
  const present = useCallback(
    (row: Row) =>
      row.otherValues !== undefined
        ? plainPresentation(
            row.otherValues === null
              ? labels.restValues
              : formatI18nTemplate(messages.revenue.otherValues, {
                  count: numberFormat(locale, row.otherValues),
                }),
          )
        : row.value === null
          ? plainPresentation(labels.unattributed)
          : presentValue(row.value),
    [labels, locale, messages, presentValue],
  );
  // The columns can change while the rows are on their way.
  const latestColumns = useRef(columns);
  useEffect(() => {
    latestColumns.current = columns;
  }, [columns]);
  const loader = useCallback<
    TabbedDataTableLoader<AttributionDimension, Row, Key>
  >(
    async ({ tab, search, sort }) => {
      const rows = await loadRows(tab);
      const term = search.trim().toLowerCase();
      const matches = term
        ? rows.filter(
            (row) =>
              // May hold a match, because it adds up values by total only.
              row.otherValues !== undefined ||
              present(row).label.toLowerCase().includes(term),
          )
        : rows;
      return {
        // A report has one order for all columns.
        items: sortLocalTableRows(
          matches,
          sort,
          latestColumns.current,
          tab,
          (row) => present(row).label,
        ),
        pagination: { hasMore: false, nextCursor: null },
      };
    },
    [loadRows, present],
  );
  const key = JSON.stringify([requestKey, matchFor(match, dimension)]);
  const selectable = (row: Row) =>
    row.value !== null && row.otherValues === undefined;
  const selected = (row: Row) =>
    selectable(row) &&
    match?.dimension === dimension &&
    match.value === row.value;
  return (
    <TabbedDataTableCard<AttributionDimension, Row, Key>
      tabs={tabs}
      value={dimension}
      onValueChange={setDimension}
      columns={columns}
      loader={loader}
      queryEnabled={enabled}
      requestKey={key}
      contentTransitionKey={JSON.stringify([key, shownKey])}
      defaultSort={defaultSort}
      headerRight={headerRight}
      rowAdapter={{
        renderLabel: (row) => <CategoryLabel presentation={present(row)} />,
        getKey: (row) => row.key,
        getSearchText: (row) => present(row).label,
        getExportLabel: (row) => present(row).label,
        getLabelKind: (row) =>
          row.otherValues !== undefined
            ? "other"
            : row.value === null
              ? "unknown"
              : row.value && FREE_NAMES.has(dimension)
                ? "named"
                : undefined,
        getActive: selected,
        getInteractive: selectable,
        getActions: (row) =>
          selectable(row)
            ? [
                filterRowAction(messages, selected(row), () =>
                  onMatch(
                    selected(row) ? null : { dimension, value: row.value! },
                  ),
                ),
              ]
            : [],
      }}
      onRowClick={(row) => {
        if (selectable(row))
          onMatch(selected(row) ? null : { dimension, value: row.value! });
      }}
      sortActionLabel={(label) =>
        formatI18nTemplate(messages.common.sortBy, { label })
      }
      loadingLabel={messages.common.loading}
      emptyLabel={messages.common.noData}
      errorLabel={labels.loadFailed}
      search={{
        actionLabel: messages.common.search,
        placeholder: (tab) =>
          formatI18nTemplate(messages.overview.searchInTab, {
            tab: tab.label,
          }),
      }}
      export={{ labels: messages.common.tableExport }}
      className="h-full"
    />
  );
}
