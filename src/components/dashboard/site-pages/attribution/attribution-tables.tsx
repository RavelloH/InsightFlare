import { memo, type ReactNode, useCallback, useMemo, useState } from "react";
import { AutoTransition } from "@insightflare/ui/auto-transition";

import type {
  TabbedDataTableColumn,
  TabbedDataTableSortState,
} from "@/components/dashboard/common/tabbed-data-table-card";
import {
  type ComparisonTableSortKey,
  createChangeColumns,
} from "@/components/dashboard/comparison/comparison-table";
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
  /** Only in a comparison: the credits of both sides. Null if the value is
   * only part of the rest of that side. */
  readonly sides?: {
    readonly current: CreditRow | null;
    readonly reference: CreditRow | null;
  };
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
  /** Set while the page compares two periods or filters. */
  readonly comparison: {
    readonly label: string;
    readonly requestKey: string;
    readonly load: AttributionTablesProps["load"];
  } | null;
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

const NO_CREDIT: AttributionCredit = {
  conversions: 0,
  grossMinor: "0",
  refundsMinor: "0",
  netMinor: "0",
};
const NO_CREDITS = Object.fromEntries(
  ATTRIBUTION_MODELS.map((model) => [model, NO_CREDIT]),
) as AttributionRow["models"];

/** The rows of one report, and what stands for a value that has none. */
function creditRows(
  { groups }: AttributionReport,
  currency: string | null,
  matched: boolean,
) {
  const group = groups.find((item) => item.currency === currency);
  const items = group?.items ?? [];
  const other = group?.other ?? null;
  const all = [...items, ...(other ? [other] : [])];
  const totals = Object.fromEntries(
    ATTRIBUTION_MODELS.map((model) => [
      model,
      // Each model credits another number of conversions to a selection.
      matched
        ? all.reduce((sum, row) => sum + row.models[model].conversions, 0)
        : (group?.conversions ?? 0),
    ]),
  ) as CreditRow["totals"];
  const rows = items.map((row): CreditRow => ({
    ...row,
    totals,
    key: row.value === null ? "unattributed" : `value:${row.value}`,
  }));
  if (other)
    rows.push({ ...other, totals, key: "other", otherValues: other.values });
  const missing = ({ key, value }: CreditRow): CreditRow | null =>
    other && value !== null ? null : { key, value, totals, models: NO_CREDITS };
  return { rows, missing };
}

/** Every value of either side, with both of them. */
function compareRows(
  current: ReturnType<typeof creditRows>,
  reference: ReturnType<typeof creditRows>,
): CreditRow[] {
  const find = (side: typeof current, row: CreditRow) =>
    side.rows.find(({ key }) => key === row.key) ?? side.missing(row);
  const keys = new Set(current.rows.map(({ key }) => key));
  return [
    ...current.rows,
    ...reference.rows.filter(({ key }) => !keys.has(key)),
  ].map((row) => ({
    ...row,
    // Both sides have a rest of their own.
    ...(row.otherValues === undefined ? {} : { otherValues: null }),
    sides: {
      current: find(current, row),
      reference: find(reference, row),
    },
  }));
}

function CreditTable<Key extends string>({
  load,
  comparison,
  requestKey,
  currency,
  ...table
}: Pick<
  AttributionTablesProps,
  "load" | "comparison" | "currency" | keyof DimensionTableContext
> & {
  readonly dimensions: Dimensions;
  readonly columns: readonly Column<Key>[];
  readonly shownKey: string;
  readonly defaultSort: TabbedDataTableSortState<Key>;
}) {
  const { match } = table;
  const loadRows = useCallback(
    async (dimension: AttributionDimension) => {
      const matched = matchFor(match, dimension) !== undefined;
      const [current, reference] = (
        await Promise.all([
          load(dimension),
          ...(comparison ? [comparison.load(dimension)] : []),
        ])
      ).map((report) => creditRows(report, currency, matched));
      return reference ? compareRows(current!, reference) : current!.rows;
    },
    [comparison, currency, load, match],
  );
  return (
    <DimensionTable<CreditRow, Key>
      {...table}
      requestKey={JSON.stringify([
        requestKey,
        currency,
        comparison?.requestKey,
      ])}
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

const read = (column: Column<ResultKey>, row: CreditRow | null | undefined) =>
  row ? column.getValue(row, "channel") : undefined;

/** One of the columns for both sides. */
const comparedColumns = (
  column: Column<ResultKey>,
  comparisonLabel: string,
  messages: AttributionTablesProps["messages"],
) => {
  const show = (row: CreditRow | null | undefined) =>
    row ? String(column.format!(read(column, row)!, row, "channel")) : "—";
  return createChangeColumns<CreditRow, AttributionDimension>({
    currentLabel: column.label,
    comparisonLabel,
    messages,
    getCurrent: (row) => read(column, row.sides?.current) ?? 0,
    getReference: (row) => read(column, row.sides?.reference),
    getChange: (row) => {
      const current = read(column, row.sides?.current);
      const reference = read(column, row.sides?.reference);
      // The rest of each side holds different values.
      return current === undefined ||
        reference === undefined ||
        row.otherValues !== undefined
        ? undefined
        : {
            absolute: current - reference,
            relative: reference ? (current - reference) / reference : null,
          };
    },
    formatCurrent: (_value, row) => show(row.sides?.current),
    formatReference: (_value, row) => show(row.sides?.reference),
  });
};

/** What the sources of one kind are credited with, now and before. */
function ResultSection({
  title,
  description,
  dimensions,
  columns,
  ...props
}: AttributionTablesProps & {
  readonly title: string;
  readonly description?: string;
  readonly dimensions: Dimensions;
  readonly columns: readonly Column<ResultKey>[];
}) {
  const { comparison, messages, model } = props;
  const [chosen, setChosen] = useState<ResultKey>("conversions");
  // Without amounts, there are fewer columns to choose from.
  const column = columns.find(({ key }) => key === chosen) ?? columns[0]!;
  const comparisonLabel = comparison?.label;
  const compared = useMemo(
    () =>
      comparisonLabel === undefined
        ? null
        : comparedColumns(column, comparisonLabel, messages),
    [column, comparisonLabel, messages],
  );
  return (
    <Section
      title={title}
      description={description}
      action={
        compared ? (
          <SectionSelect<ResultKey>
            label={messages.attribution.compareBy}
            value={column.key}
            options={columns.map(({ key, label }) => [key, label] as const)}
            onChange={setChosen}
          />
        ) : undefined
      }
    >
      <CreditTable<ResultKey | ComparisonTableSortKey>
        {...props}
        dimensions={dimensions}
        columns={compared ?? columns}
        shownKey={JSON.stringify([model, compared && column.key])}
        defaultSort={{
          key: compared ? "current" : "conversions",
          direction: "desc",
        }}
      />
    </Section>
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
        <ResultSection
          key={dimensions[0]}
          {...props}
          title={title}
          description={description}
          dimensions={dimensions}
          columns={resultColumns}
        />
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
          // Its columns compare the models already.
          comparison={null}
          dimensions={COMPARED}
          columns={modelColumns}
          shownKey={measure}
          defaultSort={{ key: ATTRIBUTION_MODELS[0], direction: "desc" }}
        />
      </Section>
    </div>
  );
});
