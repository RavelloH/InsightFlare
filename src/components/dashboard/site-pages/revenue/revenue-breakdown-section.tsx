import { memo, useCallback, useMemo, useState } from "react";
import { sortLocalTableRows } from "@insightflare/product-ui/tabbed-table";
import {
  type AnalyticsTableColumnDefinition,
  AnalyticsTableColumnSettings,
  useAnalyticsTableColumns,
} from "@insightflare/product-ui/tables";

import { filterRowAction } from "@/components/dashboard/common/row-actions";
import {
  TabbedDataTableCard,
  type TabbedDataTableColumn,
  type TabbedDataTableLoader,
  type TabbedDataTableTab,
} from "@/components/dashboard/common/tabbed-data-table-card";
import {
  type ComparableRow,
  compareRows,
  type ComparisonTableSortKey,
  createSideColumns,
  MeasureSelect,
} from "@/components/dashboard/comparison/comparison-table";
import { CategoryLabel } from "@/components/dashboard/custom-dashboards/category-labels";
import { fetchRevenueBreakdown } from "@/lib/dashboard/client/data/revenue";
import { filterQueryKey } from "@/lib/dashboard/filter-query-key";
import { numberFormat, percentFormat } from "@/lib/dashboard/format";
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
  RevenueBreakdown,
  RevenueBreakdownRow,
  RevenueDimension,
} from "@/lib/revenue/report";

import {
  plainPresentation,
  revenueDimensionLabels,
  useRevenueValuePresentation,
} from "./revenue-labels";

type MeasureKey =
  | "gross"
  | "net"
  | "orders"
  | "aov"
  | "rpv"
  | "refunds"
  | "visitors"
  | "buyers"
  | "cvr"
  | "share";
type SortKey = MeasureKey | ComparisonTableSortKey;

/** The measures about visitors, which an order type has none of. */
const OF_VISITORS: ReadonlySet<MeasureKey> = new Set([
  "rpv",
  "visitors",
  "cvr",
]);

interface BreakdownRow
  extends RevenueBreakdownRow, ComparableRow<BreakdownRow> {
  readonly key: string;
  readonly value: string | null;
  /** Of the gross revenue of every row. */
  readonly share: number | null;
}

function breakdownRows({ items, other }: RevenueBreakdown): BreakdownRow[] {
  const total = [...items, ...(other ? [other] : [])].reduce(
    (sum, row) => sum + Number(row.grossMinor),
    0,
  );
  const share = (row: RevenueBreakdownRow) =>
    total ? Number(row.grossMinor) / total : null;
  return [
    ...items.map((row) => ({
      ...row,
      share: share(row),
      key: row.value === null ? "unattributed" : `value:${row.value}`,
    })),
    ...(other
      ? [
          {
            ...other,
            share: share(other),
            key: "other",
            otherValues: other.values,
          },
        ]
      : []),
  ];
}

const SIDE_KEYS: Readonly<Record<string, true>> = {
  current: true,
  reference: true,
  change: true,
};

const withoutOrders = ({ key, value }: BreakdownRow): BreakdownRow => ({
  key,
  value,
  grossMinor: "0",
  refundsMinor: "0",
  netMinor: "0",
  orders: 0,
  buyers: 0,
  conversionBuyers: 0,
  share: 0,
});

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
  /** Set while the page compares two periods or filters. */
  readonly comparison: {
    readonly label: string;
    readonly window: TimeWindow;
    readonly filters: FilterDocument;
  } | null;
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
  comparison,
  currency,
  converted,
  exponent,
  countsVisitors,
  enabled,
  onSelect,
}: RevenueBreakdownProps & { readonly tabs: DimensionTabs }) {
  const labels = messages.revenue;
  const [dimension, setDimension] = useState(tabs[0].value);
  const [chosen, setChosen] = useState<MeasureKey>("gross");
  // An order type is not a property of visitors.
  const showsVisitors = countsVisitors && dimension !== "kind";
  const presentValue = useRevenueValuePresentation(dimension, locale, messages);
  const present = useCallback(
    (row: BreakdownRow) =>
      row.otherValues === undefined
        ? presentValue(row.value)
        : plainPresentation(
            row.otherValues === null
              ? messages.attribution.restValues
              : formatI18nTemplate(labels.otherValues, {
                  count: numberFormat(locale, row.otherValues),
                }),
          ),
    [labels, locale, messages, presentValue],
  );
  const definitions = useMemo(
    (): readonly AnalyticsTableColumnDefinition<MeasureKey>[] => [
      { id: "gross", label: labels.gross, required: true },
      { id: "net", label: labels.net },
      { id: "orders", label: labels.orders },
      { id: "aov", label: labels.averageOrderValue },
      { id: "rpv", label: labels.revenuePerVisitorShort },
      { id: "refunds", label: labels.refunds, defaultVisible: false },
      {
        id: "visitors",
        label: messages.common.visitors,
        defaultVisible: false,
      },
      { id: "buyers", label: labels.buyers, defaultVisible: false },
      { id: "cvr", label: labels.conversionRate, defaultVisible: false },
      { id: "share", label: labels.grossShare, defaultVisible: false },
    ],
    [labels, messages],
  );
  const chosenColumns = useAnalyticsTableColumns({
    storageKey: `insightflare:analytics-table-columns:revenue-${tabs[0].value}`,
    columns: definitions,
  });
  const measures = useMemo(() => {
    type Column = TabbedDataTableColumn<
      BreakdownRow,
      MeasureKey,
      RevenueDimension
    >;
    const money = (
      key: MeasureKey,
      label: string,
      read: (row: BreakdownRow) => string,
    ): Column => ({
      key,
      label,
      // Only orders the rows; the shown amount stays exact.
      getValue: (row) => Number(read(row)),
      format: (_value, row) => formatMinorAmount(read(row), exponent, locale),
      exportValue: (row) => formatMinorAmount(read(row), exponent, "en-US"),
    });
    const average = (
      key: MeasureKey,
      label: string,
      count: (row: BreakdownRow) => number | undefined,
    ): Column => ({
      key,
      label,
      // Rows without the number come last.
      getValue: (row) =>
        count(row) ? Number(row.grossMinor) / count(row)! : -1,
      format: (_value, row) =>
        formatMinorAverage(row.grossMinor, count(row), exponent, locale),
      exportValue: (row) =>
        formatMinorAverage(row.grossMinor, count(row), exponent, "en-US"),
    });
    const number = (
      key: MeasureKey,
      label: string,
      read: (row: BreakdownRow) => number | null | undefined,
      format: (value: number) => string,
    ): Column => ({
      key,
      label,
      getValue: (row) => read(row) ?? -1,
      format: (_value, row) => {
        const value = read(row);
        return value === null || value === undefined ? "—" : format(value);
      },
    });
    const count = (value: number) => numberFormat(locale, value);
    const rate = (value: number) => percentFormat(locale, value);
    const columns: Record<MeasureKey, Column> = {
      gross: money("gross", labels.gross, (row) => row.grossMinor),
      net: money("net", labels.net, (row) => row.netMinor),
      orders: number("orders", labels.orders, (row) => row.orders, count),
      aov: average("aov", labels.averageOrderValue, (row) => row.orders),
      rpv: average("rpv", labels.revenuePerVisitorShort, (row) => row.visitors),
      refunds: money("refunds", labels.refunds, (row) => row.refundsMinor),
      visitors: number(
        "visitors",
        messages.common.visitors,
        (row) => row.visitors,
        count,
      ),
      buyers: number("buyers", labels.buyers, (row) => row.buyers, count),
      cvr: number(
        "cvr",
        labels.conversionRate,
        (row) =>
          row.visitors && row.conversionBuyers !== undefined
            ? row.conversionBuyers / row.visitors
            : null,
        rate,
      ),
      share: number("share", labels.grossShare, (row) => row.share, rate),
    };
    return definitions
      .filter(({ id }) => showsVisitors || !OF_VISITORS.has(id))
      .map(({ id }) => columns[id]);
  }, [definitions, exponent, labels, locale, messages, showsVisitors]);
  const visible = useMemo(
    () =>
      chosenColumns.visibleIds.flatMap(
        (id) => measures.find(({ key }) => key === id) ?? [],
      ),
    [chosenColumns.visibleIds, measures],
  );
  // Two periods of every measure are too many columns, so one is chosen.
  const measure = measures.find(({ key }) => key === chosen) ?? measures[0]!;
  const comparisonLabel = comparison?.label;
  const columns = useMemo(
    (): readonly TabbedDataTableColumn<
      BreakdownRow,
      SortKey,
      RevenueDimension
    >[] =>
      comparisonLabel === undefined
        ? visible
        : createSideColumns<BreakdownRow, RevenueDimension>({
            column: measure,
            tab: dimension,
            comparisonLabel,
            messages,
            lowerIsBetter: measure.key === "refunds",
            isKnown: (row) => measure.getValue(row, dimension) !== -1,
            // A percentage says little about a net amount that changed sign.
            formatCrossing:
              measure.key === "net"
                ? (change) =>
                    `${change > 0 ? "+" : ""}${formatMinorAmount(String(change), exponent, locale)}`
                : undefined,
          }),
    [comparisonLabel, dimension, exponent, locale, measure, messages, visible],
  );

  const loader = useCallback<
    TabbedDataTableLoader<RevenueDimension, BreakdownRow, SortKey>
  >(
    async ({ tab, search, sort, signal }) => {
      // The server decides by the sorted column which values are listed.
      const key =
        sort.key in SIDE_KEYS ? measure.key : (sort.key as MeasureKey);
      const order = {
        key: key === "share" ? "gross" : key,
        direction: sort.key in SIDE_KEYS ? "desc" : sort.direction,
      } as const;
      let truncated = false;
      const load = async (period: {
        readonly window: TimeWindow;
        readonly filters: FilterDocument;
      }) => {
        const breakdown = await fetchRevenueBreakdown(
          siteId,
          period.window,
          period.filters,
          { currency, converted, dimension: tab, sort: order, signal },
        );
        truncated ||= breakdown.other !== null;
        return breakdownRows(breakdown);
      };
      const [current, reference] = await Promise.all([
        load({ window, filters }),
        ...(comparison ? [load(comparison)] : []),
      ]);
      const rows = reference
        ? compareRows(
            { rows: current!, empty: withoutOrders },
            { rows: reference, empty: withoutOrders },
          )
        : current!;
      const term = search.trim().toLowerCase();
      const matches = term
        ? rows.filter((row) => present(row).label.toLowerCase().includes(term))
        : rows;
      return {
        // Values of the other period only come after those of this one.
        items: comparison
          ? sortLocalTableRows(
              matches,
              sort,
              columns,
              tab,
              (row) => present(row).label,
            )
          : matches,
        // Says that another order may list other values. There is no cursor,
        // so nothing more is read.
        pagination: { hasMore: truncated, nextCursor: null },
      };
    },
    [
      columns,
      comparison,
      converted,
      currency,
      filters,
      measure.key,
      present,
      siteId,
      window,
    ],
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
        comparison && [
          comparison.window.from,
          comparison.window.to,
          filterQueryKey(comparison.filters),
        ],
      ])}
      defaultSort={{ key: comparison ? "current" : "gross", direction: "desc" }}
      headerRight={
        comparison ? (
          <MeasureSelect
            label={messages.attribution.compareBy}
            value={measure.key}
            options={measures.map(({ key, label }) => [key, label] as const)}
            onChange={setChosen}
          />
        ) : (
          <AnalyticsTableColumnSettings
            columns={definitions.filter(
              ({ id }) => showsVisitors || !OF_VISITORS.has(id),
            )}
            orderedIds={chosenColumns.orderedIds}
            visibleIds={chosenColumns.visibleIds}
            onOrderChange={chosenColumns.setOrder}
            onVisibilityChange={chosenColumns.setVisible}
            onReset={chosenColumns.reset}
            labels={messages.common.tableColumns}
          />
        )
      }
      rowAdapter={{
        renderLabel: (row) => <CategoryLabel presentation={present(row)} />,
        getKey: (row) => row.key,
        getSearchText: (row) => present(row).label,
        getExportLabel: (row) => present(row).label,
        getLabelKind: (row, tab) =>
          row.otherValues !== undefined
            ? "other"
            : row.value === null
              ? "unknown"
              : tab === "campaign" && row.value
                ? "named"
                : undefined,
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
        getActions: (row, { tab }) => {
          if (!selectable(row)) return [];
          const active = revenueRowActive(filters, tab, row.value!);
          return [
            filterRowAction(messages, active, () =>
              onSelect(tab, active ? null : row.value),
            ),
          ];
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
      sources: [
        tab("channel"),
        tab("referrer"),
        tab("campaign"),
        tab("utmSource"),
        tab("utmMedium"),
        tab("utmContent"),
        tab("utmTerm"),
      ] as const,
      orders: [
        tab("country"),
        tab("device"),
        tab("kind"),
        tab("entryPage"),
        tab("purchasePage"),
        tab("hostname"),
      ] as const,
    };
  }, [messages]);
  return (
    <div className="space-y-4">
      <RevenueBreakdownCard {...props} tabs={sources} />
      <RevenueBreakdownCard {...props} tabs={orders} />
    </div>
  );
});
