import { memo, type ReactNode, useCallback, useMemo, useState } from "react";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Button } from "@insightflare/ui/button";
import { RiCloseLine } from "@remixicon/react";

import type { TabbedDataTableColumn } from "@/components/dashboard/common/tabbed-data-table-card";
import { MeasureSelect } from "@/components/dashboard/comparison/comparison-table";
import {
  ATTRIBUTION_MODELS,
  type AttributionCounting,
  type AttributionDimension,
  type AttributionModel,
  type AttributionReport,
  type AttributionRow,
  parseAttributionConversion,
} from "@/lib/attribution/report";
import { formatRatio } from "@/lib/dashboard-api/client/revenue-format";
import { formatI18nTemplate } from "@/lib/i18n/template";

import { formatCredit } from "./attribution-metrics";
import type { Dimensions } from "./attribution-values";
import {
  type DimensionRow,
  DimensionTable,
  type DimensionTableContext,
} from "./dimension-table";

/** With the conversion of the page. */
export const MAX_COMPARED_CONVERSIONS = 4;

const DIMENSIONS: Dimensions = [
  "channel",
  "referrer_site",
  "referrer",
  "platform",
  "landing",
  "source",
  "medium",
  "campaign",
  "country",
  "device",
];

type Counts = Readonly<Record<AttributionModel, number>>;

interface ConversionCell {
  /** Null if the value is only part of the rest of this report. */
  readonly counts: Counts | null;
  /** All conversions of the report that the model credits, for shares. */
  readonly totals: Counts;
}

interface ComparisonRow extends DimensionRow {
  readonly cells: Readonly<Record<string, ConversionCell>>;
}

const countsOf = (read: (model: AttributionModel) => number): Counts =>
  Object.fromEntries(
    ATTRIBUTION_MODELS.map((model) => [model, read(model)]),
  ) as Record<AttributionModel, number>;

const sumRows = (rows: readonly AttributionRow[]): Counts =>
  countsOf((model) =>
    rows.reduce((sum, row) => sum + row.models[model].conversions, 0),
  );

const REST = "rest";
const keyOf = (value: string | null) =>
  value === null ? "unattributed" : `value:${value}`;

/** One row for each value, with a cell for each report that is compared. */
function compareReports(
  reports: ReadonlyMap<string, AttributionReport>,
  currency: string | null,
): ComparisonRow[] {
  const rows = new Map<
    string,
    DimensionRow & { cells: Record<string, ConversionCell> }
  >();
  const columns = [...reports].map(([conversion, { groups }]) => {
    // Orders are the ones that the page shows. Without a currency there, all.
    const own = groups.filter(
      (group) =>
        currency === null ||
        group.currency === null ||
        group.currency === currency,
    );
    const items = own.flatMap((group) => group.items);
    const rest = own.flatMap(({ other }) => (other ? [other] : []));
    return { conversion, items, rest, totals: sumRows([...items, ...rest]) };
  });
  for (const { items, rest } of columns) {
    for (const { value } of items)
      rows.set(keyOf(value), { key: keyOf(value), value, cells: {} });
    if (rest.length)
      rows.set(REST, { key: REST, value: null, otherValues: null, cells: {} });
  }
  for (const { conversion, items, rest, totals } of columns)
    for (const row of rows.values()) {
      const own =
        row.key === REST
          ? rest
          : items.filter(({ value }) => value === row.value);
      row.cells[conversion] = {
        counts:
          own.length || !rest.length || row.value === null
            ? sumRows(own)
            : null,
        totals,
      };
    }
  return [...rows.values()];
}

/** Where different conversions come from, side by side. */
export const ConversionComparison = memo(function ConversionComparison({
  conversions,
  nameOf,
  load,
  currency,
  model,
  counting,
  picker,
  onRemove,
  ...context
}: DimensionTableContext & {
  /** The one of the page first. Only this one if nothing is compared. */
  readonly conversions: readonly string[];
  readonly nameOf: (conversion: string) => string;
  readonly load: (
    dimension: AttributionDimension,
    conversion: string,
  ) => Promise<AttributionReport>;
  readonly currency: string | null;
  readonly model: AttributionModel;
  readonly counting: AttributionCounting;
  /** Adds a conversion. */
  readonly picker: ReactNode;
  readonly onRemove: (conversion: string) => void;
}) {
  const { locale, messages, requestKey } = context;
  const labels = messages.attribution;
  const [measure, setMeasure] = useState<"conversions" | "share">(
    "conversions",
  );
  const open = conversions.length > 1;
  // There can be several conditions, so each is shown as it is.
  const labelOf = useCallback(
    (conversion: string) => {
      const parsed = parseAttributionConversion(conversion);
      return parsed?.kind === "filter" ? parsed.filterDsl : nameOf(conversion);
    },
    [nameOf],
  );
  const columns = useMemo(
    () =>
      conversions.map(
        (
          conversion,
        ): TabbedDataTableColumn<
          ComparisonRow,
          string,
          AttributionDimension
        > => {
          // Rows from before a conversion was added have no cell for it.
          const read = (row: ComparisonRow) => {
            const cell = row.cells[conversion];
            const count = cell?.counts?.[model];
            if (count === undefined) return null;
            if (measure === "conversions") return count;
            const total = cell!.totals[model];
            return total ? count / total : 0;
          };
          const show = (row: ComparisonRow, to: typeof locale) => {
            const value = read(row);
            return value === null
              ? "—"
              : measure === "share"
                ? formatRatio(value, to)
                : formatCredit(to, value);
          };
          return {
            key: conversion,
            label: labelOf(conversion),
            widthClassName: "w-32",
            getValue: (row) => read(row) ?? 0,
            format: (_value, row) =>
              row.cells[conversion]?.counts === null ? (
                <span title={labels.notListed}>—</span>
              ) : (
                show(row, locale)
              ),
            exportValue: (row) => show(row, "en"),
          };
        },
      ),
    [conversions, labelOf, labels, locale, measure, model],
  );
  const loadRows = useCallback(
    async (dimension: AttributionDimension) =>
      compareReports(
        new Map(
          await Promise.all(
            conversions.map(
              async (conversion) =>
                [conversion, await load(dimension, conversion)] as const,
            ),
          ),
        ),
        currency,
      ),
    [conversions, currency, load],
  );
  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-3">
        <div className="min-w-0 flex-1 basis-72 space-y-1">
          <h2 className="text-sm font-medium tracking-tight">
            {labels.conversionsTitle}
          </h2>
          <p className="text-xs text-muted-foreground">
            {formatI18nTemplate(labels.conversionsDescription, {
              counting: labels.countings[counting],
            })}
          </p>
        </div>
        <AutoResizer
          initial={false}
          duration={0.2}
          animateWidth
          animateHeight={false}
          className="-m-0.5 max-w-full"
        >
          <AutoTransition
            initial={false}
            duration={0.15}
            transitionKey={conversions.slice(1).join("\n")}
          >
            <div className="flex flex-wrap items-center gap-2 p-0.5">
              {conversions.slice(1).map((conversion) => {
                const name = labelOf(conversion);
                return (
                  <Button
                    key={conversion}
                    type="button"
                    variant="outline"
                    className="max-w-56 font-normal"
                    title={name}
                    aria-label={formatI18nTemplate(labels.removeConversion, {
                      name,
                    })}
                    onClick={() => onRemove(conversion)}
                  >
                    <span className="min-w-0 truncate">{name}</span>
                    <RiCloseLine
                      data-icon="inline-end"
                      className="shrink-0 text-muted-foreground"
                    />
                  </Button>
                );
              })}
              {conversions.length < MAX_COMPARED_CONVERSIONS ? picker : null}
            </div>
          </AutoTransition>
        </AutoResizer>
      </div>
      <AutoResizer initial={false} duration={0.2}>
        <AutoTransition
          initial={false}
          duration={0.15}
          transitionKey={open ? "table" : "none"}
        >
          {open ? (
            <DimensionTable<ComparisonRow, string>
              {...context}
              requestKey={JSON.stringify([requestKey, currency, conversions])}
              dimensions={DIMENSIONS}
              columns={columns}
              loadRows={loadRows}
              shownKey={`${model} ${measure}`}
              defaultSort={{ key: conversions[0]!, direction: "desc" }}
              headerRight={
                <MeasureSelect
                  label={labels.compareBy}
                  value={measure}
                  options={[
                    ["conversions", labels.conversions],
                    ["share", labels.share],
                  ]}
                  onChange={setMeasure}
                />
              }
            />
          ) : null}
        </AutoTransition>
      </AutoResizer>
    </section>
  );
});
