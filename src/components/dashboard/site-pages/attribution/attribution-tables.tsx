import { memo, type ReactNode, useCallback, useMemo, useState } from "react";
import { AutoTransition } from "@insightflare/ui/auto-transition";

import {
  TabbedDataTableCard,
  type TabbedDataTableColumn,
  type TabbedDataTableLoader,
  type TabbedDataTableSortState,
} from "@/components/dashboard/common/tabbed-data-table-card";
import {
  CategoryLabel,
  type CategoryPresentation,
  presentCategory,
} from "@/components/dashboard/custom-dashboards/category-labels";
import {
  plainPresentation,
  revenueDimensionLabels,
  useRevenueValuePresentation,
} from "@/components/dashboard/site-pages/revenue/revenue-labels";
import type { AdPlatformId } from "@/lib/analytics/traffic-channel-rules";
import {
  ATTRIBUTION_MODELS,
  type AttributionCredit,
  type AttributionDimension,
  type AttributionModel,
  type AttributionReport,
  type AttributionRow,
} from "@/lib/attribution/report";
import { numberFormat } from "@/lib/dashboard/format";
import {
  formatMinorAmount,
  formatMinorAverage,
  formatRatio,
} from "@/lib/dashboard-api/client/revenue-format";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";

import { formatCredit } from "./attribution-metrics";
import { SectionSelect } from "./section-select";

interface CreditRow extends AttributionRow {
  readonly key: string;
  /** Set on the row that adds up the values beyond the limit. */
  readonly otherValues?: number;
  /** All conversions of the report, for shares. */
  readonly total: number;
}

type Column<Key extends string> = TabbedDataTableColumn<
  CreditRow,
  Key,
  AttributionDimension
>;

export interface AttributionTablesProps {
  readonly locale: Locale;
  readonly messages: AppMessages;
  /** Reads the report by one dimension; the page may already have it. */
  readonly load: (
    dimension: AttributionDimension,
  ) => Promise<AttributionReport>;
  /** Changes with everything that the report depends on. */
  readonly requestKey: string;
  /** Null for conversions without an amount. */
  readonly currency: string | null;
  readonly exponent: number;
  readonly enabled: boolean;
  readonly model: AttributionModel;
}

type Dimensions = readonly [AttributionDimension, ...AttributionDimension[]];

const SOURCES: Dimensions = ["channel", "referrer", "platform", "landing"];
const UTM: Dimensions = ["source", "medium", "campaign", "term", "content"];
const VISITORS: Dimensions = ["country", "device"];
const COMPARED: Dimensions = [
  "channel",
  "referrer",
  "platform",
  "landing",
  "source",
  "medium",
  "campaign",
];

/** Shows a value like the other pages do. "" means that it is empty. */
function useValuePresentation(
  dimension: AttributionDimension,
  locale: Locale,
  messages: AppMessages,
): (value: string) => CategoryPresentation {
  const shared =
    dimension === "channel" ||
    dimension === "referrer" ||
    dimension === "country" ||
    dimension === "device"
      ? dimension
      : null;
  const present = useRevenueValuePresentation(
    shared ?? "campaign",
    locale,
    messages,
  );
  return useCallback(
    (value: string) => {
      if (shared) return present(value);
      if (dimension === "landing")
        return presentCategory("path", value, locale, messages);
      if (dimension === "platform")
        return plainPresentation(
          messages.attribution.platforms[(value as AdPlatformId) || "none"],
        );
      return plainPresentation(value || messages.campaigns.notSet);
    },
    [dimension, locale, messages, present, shared],
  );
}

type AmountKey = "grossMinor" | "netMinor";
type Measure = "conversions" | AmountKey;
type ResultKey = Measure | "share" | "averageValue";

function amountColumn<Key extends string>(
  key: Key,
  label: string,
  read: (row: CreditRow) => string,
  exponent: number,
  locale: Locale,
): Column<Key> {
  return {
    key,
    label,
    // Only orders the rows; the shown amount stays exact.
    getValue: (row) => Number(read(row)),
    format: (_value, row) => formatMinorAmount(read(row), exponent, locale),
    exportValue: (row) => formatMinorAmount(read(row), exponent, "en-US"),
  };
}

function CreditTable<Key extends string>({
  locale,
  messages,
  load,
  requestKey,
  currency,
  enabled,
  dimensions,
  columns,
  shownKey,
  defaultSort,
}: Pick<
  AttributionTablesProps,
  "locale" | "messages" | "load" | "requestKey" | "currency" | "enabled"
> & {
  readonly dimensions: Dimensions;
  readonly columns: readonly Column<Key>[];
  /** What the columns show, which changes without a new report. */
  readonly shownKey: string;
  readonly defaultSort: TabbedDataTableSortState<Key>;
}) {
  const labels = messages.attribution;
  const [dimension, setDimension] = useState<AttributionDimension>(
    dimensions[0],
  );
  const tabs = useMemo(() => {
    const names = {
      ...labels.dimensions,
      ...revenueDimensionLabels(messages),
    };
    const tab = (value: AttributionDimension) => ({
      value,
      label: names[value],
      columnLabel: names[value],
    });
    const [first, ...rest] = dimensions;
    return [tab(first), ...rest.map(tab)] as const;
  }, [dimensions, labels, messages]);
  const presentValue = useValuePresentation(dimension, locale, messages);
  const present = useCallback(
    (row: CreditRow) =>
      row.otherValues !== undefined
        ? plainPresentation(
            formatI18nTemplate(messages.revenue.otherValues, {
              count: numberFormat(locale, row.otherValues),
            }),
          )
        : row.value === null
          ? plainPresentation(labels.unattributed)
          : presentValue(row.value),
    [labels, locale, messages, presentValue],
  );
  const loader = useCallback<
    TabbedDataTableLoader<AttributionDimension, CreditRow, Key>
  >(
    async ({ tab, search }) => {
      const { groups } = await load(tab);
      const group = groups.find((item) => item.currency === currency);
      const total = group?.conversions ?? 0;
      const rows = (group?.items ?? []).map((row): CreditRow => ({
        ...row,
        total,
        key: row.value === null ? "unattributed" : `value:${row.value}`,
      }));
      if (group?.other)
        rows.push({
          ...group.other,
          total,
          key: "other",
          otherValues: group.other.values,
        });
      const term = search.trim().toLowerCase();
      return {
        items: term
          ? rows.filter(
              (row) =>
                // May hold a match, because it adds up values by total only.
                row.otherValues !== undefined ||
                present(row).label.toLowerCase().includes(term),
            )
          : rows,
        pagination: { hasMore: false, nextCursor: null },
      };
    },
    [currency, load, present],
  );
  return (
    <TabbedDataTableCard<AttributionDimension, CreditRow, Key>
      tabs={tabs}
      value={dimension}
      onValueChange={setDimension}
      columns={columns}
      loader={loader}
      queryEnabled={enabled}
      requestKey={JSON.stringify([requestKey, currency])}
      contentTransitionKey={JSON.stringify([requestKey, currency, shownKey])}
      defaultSort={defaultSort}
      rowAdapter={{
        renderLabel: (row) => <CategoryLabel presentation={present(row)} />,
        getKey: (row) => row.key,
        getSearchText: (row) => present(row).label,
        getExportLabel: (row) => present(row).label,
        // The page filter selects conversions, not their sources.
        getInteractive: () => false,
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

function Section({
  title,
  description,
  action,
  children,
}: {
  readonly title: string;
  readonly description?: string;
  readonly action?: ReactNode;
  readonly children: ReactNode;
}) {
  // The headings share a row of the grid, so that the tables start together.
  return (
    <section className="row-span-2 grid min-w-0 grid-rows-subgrid gap-3">
      <div className="flex min-w-0 items-start justify-between gap-4">
        <div className="min-w-0 flex-1 space-y-1">
          <h2 className="text-sm font-medium tracking-tight">{title}</h2>
          {description ? (
            <p className="text-xs text-muted-foreground">{description}</p>
          ) : null}
        </div>
        <AutoTransition
          initial={false}
          duration={0.15}
          transitionKey={action ? "action" : "none"}
          className="shrink-0"
        >
          {action}
        </AutoTransition>
      </div>
      <div className="min-w-0">{children}</div>
    </section>
  );
}

/** What each source is credited with, and how that depends on the model. */
export const AttributionTables = memo(function AttributionTables(
  props: AttributionTablesProps,
) {
  const { locale, messages, currency, exponent, model } = props;
  const labels = messages.attribution;
  const purchases = currency !== null;
  const conversionsLabel = purchases
    ? messages.revenue.orders
    : labels.conversions;

  const resultColumns = useMemo(() => {
    const credit = (row: CreditRow) => row.models[model];
    const amount = (key: AmountKey, label: string) =>
      amountColumn<ResultKey>(
        key,
        label,
        (row) => credit(row)[key],
        exponent,
        locale,
      );
    const averageColumn = (
      key: ResultKey,
      label: string,
    ): Column<ResultKey> => {
      const show = (row: CreditRow, to: string) =>
        formatMinorAverage(
          credit(row).grossMinor,
          credit(row).conversions,
          exponent,
          to,
        );
      return {
        key,
        label,
        getValue: (row) =>
          credit(row).conversions
            ? Number(credit(row).grossMinor) / credit(row).conversions
            : 0,
        format: (_value, row) => show(row, locale),
        exportValue: (row) => show(row, "en-US"),
      };
    };
    return [
      {
        key: "conversions",
        label: conversionsLabel,
        getValue: (row) => credit(row).conversions,
        format: (value) => formatCredit(locale, value),
      },
      {
        key: "share",
        label: labels.share,
        getValue: (row) =>
          row.total ? credit(row).conversions / row.total : 0,
        format: (value) => formatRatio(value, locale),
      },
      ...(purchases
        ? [
            amount("grossMinor", messages.revenue.gross),
            amount("netMinor", messages.revenue.net),
            averageColumn("averageValue", labels.averageValue),
          ]
        : []),
    ] satisfies Column<ResultKey>[];
  }, [conversionsLabel, exponent, labels, locale, messages, model, purchases]);

  const [chosen, setMeasure] = useState<Measure>("grossMinor");
  const measure = purchases ? chosen : "conversions";
  const modelColumns = useMemo(
    () =>
      ATTRIBUTION_MODELS.map((key): Column<AttributionModel> => {
        const label = labels.models[key];
        if (measure !== "conversions")
          return amountColumn(
            key,
            label,
            (row) => row.models[key][measure satisfies keyof AttributionCredit],
            exponent,
            locale,
          );
        return {
          key,
          label,
          getValue: (row) => row.models[key].conversions,
          format: (value) => formatCredit(locale, value),
        };
      }),
    [exponent, labels, locale, measure],
  );

  return (
    <div className="grid gap-6 xl:grid-cols-2">
      {(
        [
          [labels.sourcesTitle, SOURCES],
          [labels.utmTitle, UTM],
          [labels.visitorsTitle, VISITORS],
        ] as const
      ).map(([title, dimensions]) => (
        <Section key={dimensions[0]} title={title}>
          <CreditTable
            {...props}
            dimensions={dimensions}
            columns={resultColumns}
            shownKey={model}
            defaultSort={{ key: "conversions", direction: "desc" }}
          />
        </Section>
      ))}
      <Section
        title={labels.compareTitle}
        description={labels.compareDescription}
        action={
          purchases ? (
            <SectionSelect<Measure>
              label={labels.compareBy}
              value={measure}
              options={[
                ["grossMinor", messages.revenue.gross],
                ["netMinor", messages.revenue.net],
                ["conversions", messages.revenue.orders],
              ]}
              onChange={setMeasure}
            />
          ) : undefined
        }
      >
        <CreditTable
          {...props}
          dimensions={COMPARED}
          columns={modelColumns}
          shownKey={measure}
          defaultSort={{ key: ATTRIBUTION_MODELS[0], direction: "desc" }}
        />
      </Section>
    </div>
  );
});
