import { memo, useCallback, useMemo, useState } from "react";

import {
  TabbedDataTableCard,
  type TabbedDataTableColumn,
  type TabbedDataTableLoader,
  type TabbedDataTableTab,
} from "@/components/dashboard/common/tabbed-data-table-card";
import {
  CategoryLabel,
  useCategoryPresentation,
} from "@/components/dashboard/custom-dashboards/category-labels";
import { fetchRevenueBreakdown } from "@/lib/dashboard/client/data/revenue";
import { filterQueryKey } from "@/lib/dashboard/filter-query-key";
import { numberFormat } from "@/lib/dashboard/format";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import { formatMinorAmount } from "@/lib/dashboard-api/client/revenue-format";
import type { FilterDocument } from "@/lib/filter-contract";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";
import { revenueRowActive } from "@/lib/revenue/filters";
import type {
  RevenueBreakdownRow,
  RevenueDimension,
} from "@/lib/revenue/report";

import { revenueKindLabel } from "./revenue-kinds";

type SortKey = "gross" | "refunds" | "orders";

interface BreakdownRow extends RevenueBreakdownRow {
  readonly key: string;
  /** Set on the row that adds up the values beyond the limit. */
  readonly otherValues?: number;
}

/** Categories that the analysis pages already label. */
const CATEGORY: Partial<Record<RevenueDimension, string>> = {
  channel: "source.channel",
  referrer: "source.domain",
  country: "geo.country",
  device: "client.deviceType",
};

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
  readonly exponent: number | null;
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
  exponent,
  enabled,
  onSelect,
}: RevenueBreakdownProps & { readonly tabs: DimensionTabs }) {
  const labels = messages.revenue;
  const [dimension, setDimension] = useState(tabs[0].value);
  const category = useCategoryPresentation(
    CATEGORY[dimension],
    locale,
    messages,
  );
  const present = useCallback(
    (row: BreakdownRow, tab: RevenueDimension) => {
      const plain = (label: string) => ({ label, icon: null, mono: false });
      if (row.otherValues !== undefined)
        return plain(
          formatI18nTemplate(labels.otherValues, {
            count: numberFormat(locale, row.otherValues),
          }),
        );
      if (row.value === null) return plain(labels.unattributed);
      if (tab === "kind") return plain(revenueKindLabel(labels, row.value));
      if (tab === "campaign") return plain(row.value || labels.noCampaign);
      return category(row.value);
    },
    [category, labels, locale],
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
    ];
  }, [exponent, labels, locale]);

  const loader = useCallback<
    TabbedDataTableLoader<RevenueDimension, BreakdownRow, SortKey>
  >(
    async ({ tab, search, signal }) => {
      const { items, other } = await fetchRevenueBreakdown(
        siteId,
        window,
        filters,
        { currency, dimension: tab, signal },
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
              present(row, tab).label.toLowerCase().includes(term),
            )
          : rows,
        pagination: { hasMore: false, nextCursor: null },
      };
    },
    [currency, filters, present, siteId, window],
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
      ])}
      defaultSort={{ key: "gross", direction: "desc" }}
      rowAdapter={{
        renderLabel: (row, { tab }) => (
          <CategoryLabel presentation={present(row, tab)} />
        ),
        getKey: (row) => row.key,
        getSearchText: (row, tab) => present(row, tab).label,
        getExportLabel: (row, tab) => present(row, tab).label,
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
  const { overview, revenue: labels } = props.messages;
  const { sources, orders } = useMemo(() => {
    const tab = (value: RevenueDimension, label: string) => ({
      value,
      label,
      columnLabel: label,
    });
    return {
      sources: [
        tab("channel", overview.channelTab),
        tab("referrer", overview.sourceTab),
        tab("campaign", labels.campaign),
      ] as const,
      orders: [
        tab("country", labels.country),
        tab("device", labels.device),
        tab("kind", labels.kind),
      ] as const,
    };
  }, [labels, overview]);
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
