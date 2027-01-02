import { memo, useCallback, useMemo, useState } from "react";
import { sortLocalTableRows } from "@insightflare/product-ui/tabbed-table";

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
  RevenueBreakdown,
  RevenueBreakdownRow,
  RevenueDimension,
} from "@/lib/revenue/report";

import {
  plainPresentation,
  revenueDimensionLabels,
  useRevenueValuePresentation,
} from "./revenue-labels";

type MeasureKey = "gross" | "refunds" | "orders" | "perVisitor";
type SortKey = MeasureKey | ComparisonTableSortKey;

interface BreakdownRow
  extends RevenueBreakdownRow, ComparableRow<BreakdownRow> {
  readonly key: string;
  readonly value: string | null;
}

function breakdownRows({ items, other }: RevenueBreakdown): BreakdownRow[] {
  return [
    ...items.map((row) => ({
      ...row,
      key: row.value === null ? "unattributed" : `value:${row.value}`,
    })),
    ...(other ? [{ ...other, key: "other", otherValues: other.values }] : []),
  ];
}

const withoutOrders = ({ key, value }: BreakdownRow): BreakdownRow => ({
  key,
  value,
  grossMinor: "0",
  refundsMinor: "0",
  netMinor: "0",
  orders: 0,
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
  const measures = useMemo(() => {
    const amount = (
      key: MeasureKey,
      label: string,
      read: (row: BreakdownRow) => string,
    ): TabbedDataTableColumn<BreakdownRow, MeasureKey, RevenueDimension> => ({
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
        ? measures
        : createSideColumns<BreakdownRow, RevenueDimension>({
            column: measure,
            tab: dimension,
            comparisonLabel,
            messages,
            lowerIsBetter: measure.key === "refunds",
            isKnown: (row) =>
              measure.key !== "perVisitor" || Boolean(row.visitors),
          }),
    [comparisonLabel, dimension, measure, measures, messages],
  );

  const loader = useCallback<
    TabbedDataTableLoader<RevenueDimension, BreakdownRow, SortKey>
  >(
    async ({ tab, search, sort, signal }) => {
      const load = async (period: {
        readonly window: TimeWindow;
        readonly filters: FilterDocument;
      }) =>
        breakdownRows(
          await fetchRevenueBreakdown(siteId, period.window, period.filters, {
            currency,
            converted,
            dimension: tab,
            signal,
          }),
        );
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
        pagination: { hasMore: false, nextCursor: null },
      };
    },
    [
      columns,
      comparison,
      converted,
      currency,
      filters,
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
        <MeasureSelect
          label={messages.attribution.compareBy}
          value={measure.key}
          options={
            comparison
              ? measures.map(({ key, label }) => [key, label] as const)
              : null
          }
          onChange={setChosen}
        />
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
