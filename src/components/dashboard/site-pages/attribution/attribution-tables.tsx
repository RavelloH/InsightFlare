import { memo, type ReactNode, useCallback, useMemo, useState } from "react";
import { AutoTransition } from "@insightflare/ui/auto-transition";

import type {
  TabbedDataTableColumn,
  TabbedDataTableSortState,
} from "@/components/dashboard/common/tabbed-data-table-card";
import {
  ATTRIBUTION_MODELS,
  type AttributionCredit,
  type AttributionDimension,
  type AttributionModel,
  type AttributionReport,
  type AttributionRow,
} from "@/lib/attribution/report";
import {
  formatMinorAmount,
  formatMinorAverage,
  formatRatio,
} from "@/lib/dashboard-api/client/revenue-format";
import type { Locale } from "@/lib/i18n/config";

import { formatCredit } from "./attribution-metrics";
import type { Dimensions } from "./attribution-values";
import {
  type DimensionRow,
  DimensionTable,
  type DimensionTableContext,
  matchFor,
} from "./dimension-table";
import { SectionSelect } from "./section-select";

interface CreditRow extends AttributionRow, DimensionRow {
  readonly value: string | null;
  /** All conversions that the models credit in the table, for shares. */
  readonly totals: Readonly<Record<AttributionModel, number>>;
}

type Column<Key extends string> = TabbedDataTableColumn<
  CreditRow,
  Key,
  AttributionDimension
>;

export interface AttributionTablesProps extends DimensionTableContext {
  /** Reads the report by one dimension; the page may already have it. */
  readonly load: (
    dimension: AttributionDimension,
  ) => Promise<AttributionReport>;
  /** Null for conversions without an amount. */
  readonly currency: string | null;
  readonly exponent: number;
  readonly model: AttributionModel;
}

const SOURCES: Dimensions = [
  "channel",
  "referrer_site",
  "referrer",
  "platform",
  "landing",
];
const UTM: Dimensions = ["source", "medium", "campaign", "term", "content"];
const VISITORS: Dimensions = ["country", "device"];
const COMPARED: Dimensions = [
  "channel",
  "referrer_site",
  "referrer",
  "platform",
  "landing",
  "source",
  "medium",
  "campaign",
];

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
  load,
  requestKey,
  currency,
  ...table
}: Pick<
  AttributionTablesProps,
  "load" | "currency" | keyof DimensionTableContext
> & {
  readonly dimensions: Dimensions;
  readonly columns: readonly Column<Key>[];
  readonly shownKey: string;
  readonly defaultSort: TabbedDataTableSortState<Key>;
}) {
  const { match } = table;
  const loadRows = useCallback(
    async (dimension: AttributionDimension) => {
      const { groups } = await load(dimension);
      const group = groups.find((item) => item.currency === currency);
      const items = group?.items ?? [];
      const all = [...items, ...(group?.other ? [group.other] : [])];
      const totals = Object.fromEntries(
        ATTRIBUTION_MODELS.map((model) => [
          model,
          // Each model credits another number of conversions to a selection.
          matchFor(match, dimension)
            ? all.reduce((sum, row) => sum + row.models[model].conversions, 0)
            : (group?.conversions ?? 0),
        ]),
      ) as CreditRow["totals"];
      const rows = items.map((row): CreditRow => ({
        ...row,
        totals,
        key: row.value === null ? "unattributed" : `value:${row.value}`,
      }));
      if (group?.other)
        rows.push({
          ...group.other,
          totals,
          key: "other",
          otherValues: group.other.values,
        });
      return rows;
    },
    [currency, load, match],
  );
  return (
    <DimensionTable<CreditRow, Key>
      {...table}
      requestKey={JSON.stringify([requestKey, currency])}
      loadRows={loadRows}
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
          row.totals[model] ? credit(row).conversions / row.totals[model] : 0,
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
          [labels.sourcesTitle, SOURCES, undefined],
          [labels.utmTitle, UTM, undefined],
          [labels.visitorsTitle, VISITORS, labels.visitorsDescription],
        ] as const
      ).map(([title, dimensions, description]) => (
        <Section key={dimensions[0]} title={title} description={description}>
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
