import { memo, useCallback, useMemo, useState } from "react";

import {
  TabbedDataTableCard,
  type TabbedDataTableColumn,
  type TabbedDataTableLoader,
  type TabbedDataTableTab,
} from "@/components/dashboard/common/tabbed-data-table-card";
import { CategoryLabel } from "@/components/dashboard/custom-dashboards/category-labels";
import { fetchRevenueBreakdown } from "@/lib/dashboard/client/data/revenue";
import { filterQueryKey } from "@/lib/dashboard/filter-query-key";
import { numberFormat } from "@/lib/dashboard/format";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import {
  formatMinorAmount,
  formatMinorAverage,
} from "@/lib/dashboard-api/client/revenue-format";
import type { FilterDocument } from "@/lib/filter-contract";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";
import { revenueRowActive } from "@/lib/revenue/filters";
import type {
  RevenueBreakdownRow,
  RevenueDimension,
} from "@/lib/revenue/report";

import {
  plainPresentation,
  revenueDimensionLabels,
  useRevenueValuePresentation,
} from "./revenue-labels";

type SortKey = "gross" | "refunds" | "orders" | "perVisitor";

interface BreakdownRow extends RevenueBreakdownRow {
  readonly key: string;
  /** Set on the row that adds up the values beyond the limit. */
  readonly otherValues?: number;
}

type DimensionTabs = readonly [
  TabbedDataTableTab<RevenueDimension>,
  ...TabbedDataTableTab<RevenueDimension>[],
];

export interface RevenueBreakdownProps {
  readonly locale: Locale;
  readonly messages: AppMessages;
  readonly siteId: string;
  readonly window: TimeWindow;
  readonly filters: FilterDocument;
  readonly currency: string;
  readonly converted: boolean;
  readonly exponent: number | null;
  /** False if the filter does not leave comparable visitors. */
  readonly countsVisitors: boolean;
  readonly enabled: boolean;
  /** Filter by the value, or no longer with `null`. */
  readonly onSelect: (
    dimension: RevenueDimension,
    value: string | null,
  ) => void;
}

const selectable = (row: BreakdownRow) =>
  row.value !== null && row.otherValues === undefined;

const RevenueBreakdownCard = memo(function RevenueBreakdownCard({
  tabs,
  locale,
  messages,
  siteId,
  window,
  filters,
  currency,
  converted,
  exponent,
  countsVisitors,
  enabled,
  onSelect,
}: RevenueBreakdownProps & { readonly tabs: DimensionTabs }) {
  const labels = messages.revenue;
  const [dimension, setDimension] = useState(tabs[0].value);
  // An order type is not a property of visitors.
  const showsVisitors = countsVisitors && dimension !== "kind";
  const presentValue = useRevenueValuePresentation(dimension, locale, messages);
  const present = useCallback(
    (row: BreakdownRow) =>
      row.otherValues === undefined
        ? presentValue(row.value)
        : plainPresentation(
            formatI18nTemplate(labels.otherValues, {
              count: numberFormat(locale, row.otherValues),
            }),
          ),
    [labels, locale, presentValue],
  );
  const columns = useMemo(() => {
    const amount = (
      key: SortKey,
      label: string,
      read: (row: BreakdownRow) => string,
    ): TabbedDataTableColumn<BreakdownRow, SortKey, RevenueDimension> => ({
      key,
      label,
      // Only orders the rows; the shown amount stays exact.
      getValue: (row) => Number(read(row)),
      format: (_value, row) => formatMinorAmount(read(row), exponent, locale),
      exportValue: (row) => formatMinorAmount(read(row), exponent, "en-US"),
    });
    return [
      amount("gross", labels.gross, (row) => row.grossMinor),
      amount("refunds", labels.refunds, (row) => row.refundsMinor),
      {
        key: "orders" as const,
        label: labels.orders,
        getValue: (row: BreakdownRow) => row.orders,
        format: (value: number) => numberFormat(locale, value),
      },
      ...(showsVisitors
        ? [
            {
              key: "perVisitor" as const,
              label: labels.revenuePerVisitorShort,
              // Rows without a visitor count come last.
              getValue: (row: BreakdownRow) =>
                row.visitors ? Number(row.grossMinor) / row.visitors : -1,
              format: (_value: number, row: BreakdownRow) =>
                formatMinorAverage(
                  row.grossMinor,
                  row.visitors,
                  exponent,
                  locale,
                ),
              exportValue: (row: BreakdownRow) =>
                formatMinorAverage(
                  row.grossMinor,
                  row.visitors,
                  exponent,
                  "en-US",
                ),
            },
          ]
        : []),
    ];
  }, [exponent, labels, locale, showsVisitors]);

  const loader = useCallback<
    TabbedDataTableLoader<RevenueDimension, BreakdownRow, SortKey>
  >(
    async ({ tab, search, signal }) => {
      const { items, other } = await fetchRevenueBreakdown(
        siteId,
        window,
        filters,
        { currency, converted, dimension: tab, signal },
      );
      const rows: BreakdownRow[] = items.map((row) => ({
        ...row,
        key: row.value === null ? "unattributed" : `value:${row.value}`,
      }));
      if (other)
        rows.push({ ...other, key: "other", otherValues: other.values });
      const term = search.trim().toLowerCase();
      return {
        items: term
          ? rows.filter((row) =>
              present(row).label.toLowerCase().includes(term),
            )
          : rows,
        pagination: { hasMore: false, nextCursor: null },
      };
    },
    [converted, currency, filters, present, siteId, window],
  );

  return (
    <TabbedDataTableCard<RevenueDimension, BreakdownRow, SortKey>
      tabs={tabs}
      value={dimension}
      onValueChange={setDimension}
      columns={columns}
      loader={loader}
      queryEnabled={enabled}
      requestKey={JSON.stringify([
        "revenue-breakdown",
        siteId,
        window.from,
        window.to,
        filterQueryKey(filters),
        currency,
        converted,
      ])}
      defaultSort={{ key: "gross", direction: "desc" }}
      rowAdapter={{
        renderLabel: (row) => <CategoryLabel presentation={present(row)} />,
        getKey: (row) => row.key,
        getSearchText: (row) => present(row).label,
        getExportLabel: (row) => present(row).label,
        getActive: (row, tab) =>
          selectable(row) && revenueRowActive(filters, tab, row.value!),
        getInteractive: selectable,
        onClick: (row, { tab }) => {
          if (selectable(row))
            onSelect(
              tab,
              revenueRowActive(filters, tab, row.value!) ? null : row.value,
            );
        },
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
});

/** Where the orders came from, and what they were bought with. */
export const RevenueBreakdownSection = memo(function RevenueBreakdownSection(
  props: RevenueBreakdownProps,
) {
  const { messages } = props;
  const { sources, orders } = useMemo(() => {
    const labels = revenueDimensionLabels(messages);
    const tab = (value: RevenueDimension) => ({
      value,
      label: labels[value],
      columnLabel: labels[value],
    });
    return {
      sources: [tab("channel"), tab("referrer"), tab("campaign")] as const,
      orders: [tab("country"), tab("device"), tab("kind")] as const,
    };
  }, [messages]);
  return (
    <div className="grid gap-4 xl:grid-cols-2">
      <div className="min-w-0">
        <RevenueBreakdownCard {...props} tabs={sources} />
      </div>
      <div className="min-w-0">
        <RevenueBreakdownCard {...props} tabs={orders} />
      </div>
    </div>
  );
});
