import { memo, type ReactNode, useCallback, useMemo, useState } from "react";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@insightflare/ui/select";

import {
  TabbedDataTableCard,
  type TabbedDataTableColumn,
  type TabbedDataTableLoader,
  type TabbedDataTableSortState,
} from "@/components/dashboard/common/tabbed-data-table-card";
import { CategoryLabel } from "@/components/dashboard/custom-dashboards/category-labels";
import {
  plainPresentation,
  revenueDimensionLabels,
  useRevenueValuePresentation,
} from "@/components/dashboard/site-pages/revenue/revenue-labels";
import {
  ATTRIBUTION_DIMENSIONS,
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
  formatRatio,
} from "@/lib/dashboard-api/client/revenue-format";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";

import { formatCredit } from "./attribution-metrics";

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
  readonly onModelChange: (model: AttributionModel) => void;
}

type AmountKey = "grossMinor" | "netMinor";
type Measure = "conversions" | AmountKey;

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
  columns,
  shownKey,
  defaultSort,
}: Pick<
  AttributionTablesProps,
  "locale" | "messages" | "load" | "requestKey" | "currency" | "enabled"
> & {
  readonly columns: readonly Column<Key>[];
  /** What the columns show, which changes without a new report. */
  readonly shownKey: string;
  readonly defaultSort: TabbedDataTableSortState<Key>;
}) {
  const labels = messages.attribution;
  const [dimension, setDimension] = useState<AttributionDimension>(
    ATTRIBUTION_DIMENSIONS[0],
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
    const [first, ...rest] = ATTRIBUTION_DIMENSIONS;
    return [tab(first), ...rest.map(tab)] as const;
  }, [labels, messages]);
  const shared =
    dimension === "channel" ||
    dimension === "referrer" ||
    dimension === "campaign"
      ? dimension
      : null;
  const presentValue = useRevenueValuePresentation(
    shared ?? "campaign",
    locale,
    messages,
  );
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
          : shared
            ? presentValue(row.value)
            : plainPresentation(row.value || messages.campaigns.notSet),
    [labels, locale, messages, presentValue, shared],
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
          ? rows.filter((row) =>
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

function SectionSelect<Value extends string>({
  label,
  value,
  options,
  onChange,
}: {
  readonly label: string;
  readonly value: Value;
  readonly options: readonly (readonly [Value, string])[];
  readonly onChange: (value: Value) => void;
}) {
  return (
    <Select value={value} onValueChange={(next) => onChange(next as Value)}>
      <SelectTrigger aria-label={label}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent align="end">
        {options.map(([key, text]) => (
          <SelectItem key={key} value={key}>
            {text}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

function Section({
  title,
  description,
  action,
  children,
}: {
  readonly title: string;
  readonly description: string;
  readonly action?: ReactNode;
  readonly children: ReactNode;
}) {
  // The headings share a row of the grid, so that the tables start together.
  return (
    <section className="row-span-2 grid min-w-0 grid-rows-subgrid gap-3">
      <div className="flex min-w-0 items-start justify-between gap-4">
        <div className="min-w-0 flex-1 space-y-1">
          <h2 className="text-sm font-medium tracking-tight">{title}</h2>
          <AutoResizer initial={false} duration={0.2}>
            <AutoTransition
              initial={false}
              duration={0.15}
              transitionKey={description}
            >
              <p className="text-xs text-muted-foreground">{description}</p>
            </AutoTransition>
          </AutoResizer>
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
  const { locale, messages, currency, exponent, model, onModelChange } = props;
  const labels = messages.attribution;
  const purchases = currency !== null;
  const conversionsLabel = purchases
    ? messages.revenue.orders
    : labels.conversions;

  const resultColumns = useMemo(() => {
    const credit = (row: CreditRow) => row.models[model];
    const amount = (key: AmountKey, label: string) =>
      amountColumn<Measure | "share">(
        key,
        label,
        (row) => credit(row)[key],
        exponent,
        locale,
      );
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
          ]
        : []),
    ] satisfies Column<Measure | "share">[];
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
      <Section
        title={labels.resultTitle}
        description={labels.modelDescriptions[model]}
        action={
          <SectionSelect
            label={labels.model}
            value={model}
            options={ATTRIBUTION_MODELS.map(
              (key) => [key, labels.models[key]] as const,
            )}
            onChange={onModelChange}
          />
        }
      >
        <CreditTable
          {...props}
          columns={resultColumns}
          shownKey={model}
          defaultSort={{ key: "conversions", direction: "desc" }}
        />
      </Section>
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
          columns={modelColumns}
          shownKey={measure}
          defaultSort={{ key: ATTRIBUTION_MODELS[0], direction: "desc" }}
        />
      </Section>
    </div>
  );
});
