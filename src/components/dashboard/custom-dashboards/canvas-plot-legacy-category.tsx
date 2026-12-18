import { useMemo, useState } from "react";
import { DonutChart } from "@insightflare/product-ui/charts";
import { ChartContainer } from "@insightflare/ui/chart";
import { PolarAngleAxis, PolarGrid, Radar, RadarChart } from "recharts";

import {
  type DatasetRow,
  datasetValue,
  readDatasetValue,
} from "@/lib/analytics/dataset";
import {
  type CategoryItem,
  categorySlices,
  isCategoryDimension,
  isTeamSiteDimension,
} from "@/lib/custom-dashboards/query/category";
import {
  numberFormat,
  percentFormatWithOneDecimal,
} from "@/lib/dashboard/format";
import { cn } from "@/lib/utils";

import type { CanvasPlotProps } from "./canvas-render";
import {
  type CanvasBoundField,
  canvasFieldValue,
  sameCanvasDataset,
} from "./canvas-view-model";
import { CategoryLabel, useCategoryPresentation } from "./category-labels";
import { CategoryTable } from "./category-table";
import { HoverHint } from "./hover-hint";
import {
  distributionColor,
  MAX_NAMED_SLICES,
  SINGLE_SERIES_COLOR,
  sourceColors,
} from "./palette";
import { useFitCount } from "./use-fit-count";

const TABLE_MEASURES = ["views", "visitors", "sessions"] as const;

function labelForRow(row: DatasetRow, fallback: string) {
  const label = readDatasetValue(row, "label");
  return label.kind === "value" && typeof label.value === "string"
    ? label.value
    : fallback;
}

function safeCount(field: CanvasBoundField, row: DatasetRow): number | null {
  const cell = canvasFieldValue(field, row);
  return cell.kind === "value" &&
    typeof cell.value === "number" &&
    Number.isSafeInteger(cell.value) &&
    cell.value >= 0
    ? cell.value
    : null;
}

function rawCategory(field: CanvasBoundField, row: DatasetRow): string | null {
  const cell = canvasFieldValue(field, row);
  return cell.kind === "value" && typeof cell.value === "string"
    ? cell.value
    : null;
}

/** Use the original ranked-category denominator, never a guessed whole.
 * A returned-count basis has no evidence of unseen categories. */
export function legacyCanvasCategorySlices(
  category: CanvasBoundField | undefined,
  weight: CanvasBoundField | undefined,
  named: number,
  other: string,
  unlisted: string,
) {
  const dataset = sameCanvasDataset([category, weight]);
  const dimension = category?.column.dimensionIdentity;
  const share = dataset?.metadata.legacyCategoryShare;
  const validDimension =
    isCategoryDimension(dimension) || isTeamSiteDimension(dimension);
  if (
    !category ||
    !weight ||
    !dataset ||
    !share ||
    !validDimension ||
    category.ref.fieldId !== "category" ||
    weight.ref.fieldId !== "value" ||
    dataset.metadata.factSource !== "fixed" ||
    !Number.isSafeInteger(share.denominator) ||
    share.denominator <= 0
  )
    return [];

  const items: CategoryItem[] = [];
  const seen = new Set<string>();
  let returned = 0;
  for (const row of dataset.rows) {
    const key = rawCategory(category, row);
    const value = safeCount(weight, row);
    if (key === null || value === null || seen.has(key)) return [];
    seen.add(key);
    returned += value;
    items.push({ key, label: labelForRow(row, key), value });
  }
  if (
    !items.length ||
    !Number.isSafeInteger(returned) ||
    returned > share.denominator ||
    (share.basis !== "all-views" && returned !== share.denominator)
  )
    return [];

  return categorySlices(
    {
      dimension,
      items,
      truncated: dataset.metadata.truncated === true,
      ...(share.basis === "all-views" ? { totalViews: share.denominator } : {}),
    },
    named,
    share.basis === "all-views" ? unlisted : other,
  );
}

function definitionText(props: CanvasPlotProps, definition: string) {
  const copy = props.messages.customDashboards;
  const definitions = copy.definitions as Readonly<Record<string, string>>;
  return definitions[definition] ?? definition;
}

/** V1 tables have one real category read. Keep its typed dimension and all
 * three measures on the same row, not on parallel arrays or zipped results. */
export function legacyCanvasTableRows(model: CanvasPlotProps["model"]) {
  const category = model.roles.dimensions?.[0];
  const measures = model.roles.measures ?? [];
  const dataset = sameCanvasDataset([category, ...measures]);
  const dimension = category?.column.dimensionIdentity;
  if (
    !model.legacy ||
    model.presetId !== "table" ||
    !category ||
    !dataset ||
    category.ref.fieldId !== "category" ||
    (!isCategoryDimension(dimension) && !isTeamSiteDimension(dimension)) ||
    dataset.metadata.factSource !== "fixed" ||
    measures.length !== TABLE_MEASURES.length ||
    !TABLE_MEASURES.every((id, i) => measures[i]?.ref.fieldId === id)
  )
    return null;

  const seen = new Set<string>();
  const rows: { key: string; label: string; values: Record<string, number> }[] =
    [];
  for (const row of dataset.rows) {
    const key = rawCategory(category, row);
    if (key === null || seen.has(key)) return null;
    const values: Record<string, number> = {};
    for (const field of measures) {
      const count = safeCount(field, row);
      if (count === null) return null;
      values[field.ref.fieldId] = count;
    }
    seen.add(key);
    rows.push({ key, label: labelForRow(row, key), values });
  }
  return {
    category,
    dimension,
    rows,
    columns: TABLE_MEASURES.map((key) => ({
      key,
      definition: "traffic." + key,
    })),
  };
}

/** V1 ranking cards (and single-measure V1 tables): one ranked category read
 * with its one count, shown in the V1 category table with its own heading. */
export function legacyCanvasRankingRows(model: CanvasPlotProps["model"]) {
  const ranking = model.presetId === "ranking";
  const categories = ranking ? model.roles.category : model.roles.dimensions;
  const values = ranking ? model.roles.value : model.roles.measures;
  const category = categories?.[0];
  const value = values?.[0];
  const dataset = sameCanvasDataset([category, value]);
  const dimension = category?.column.dimensionIdentity;
  if (
    !model.legacy ||
    (!ranking && model.presetId !== "table") ||
    !category ||
    !value ||
    !dataset ||
    categories?.length !== 1 ||
    values?.length !== 1 ||
    category.ref.fieldId !== "category" ||
    value.ref.fieldId !== "value" ||
    (!isCategoryDimension(dimension) && !isTeamSiteDimension(dimension)) ||
    dataset.metadata.factSource !== "fixed"
  )
    return null;
  const seen = new Set<string>();
  const rows: { key: string; label: string; values: Record<string, number> }[] =
    [];
  for (const row of dataset.rows) {
    const key = rawCategory(category, row);
    const count = safeCount(value, row);
    if (key === null || count === null || seen.has(key)) return null;
    seen.add(key);
    rows.push({ key, label: labelForRow(row, key), values: { value: count } });
  }
  return {
    category,
    dimension,
    rows,
    columns: [
      { key: "value", definition: value.column.aggregation ?? value.column.id },
    ],
  };
}

export function CanvasLegacyCategoryTable(
  props: CanvasPlotProps & {
    readonly projection: NonNullable<
      | ReturnType<typeof legacyCanvasTableRows>
      | ReturnType<typeof legacyCanvasRankingRows>
    >;
  },
) {
  const {
    projection: { category, dimension, rows, columns },
    locale,
    messages,
    onSelect,
  } = props;
  const dimensions = messages.customDashboards.dimensions as Readonly<
    Record<string, string>
  >;
  return (
    <CategoryTable
      rows={rows}
      columns={columns.map(({ key, definition }) => ({
        key,
        label: definitionText(props, definition),
      }))}
      dimension={dimension}
      dimensionLabel={dimensions[dimension] ?? dimension}
      state={rows.length ? "ready" : "empty"}
      locale={locale}
      messages={messages}
      onSelect={
        onSelect
          ? (key) => {
              if (key)
                onSelect({
                  kind: "category",
                  field: category.ref,
                  values: [datasetValue(key)],
                });
            }
          : null
      }
    />
  );
}

const RATIO_NAMED = { cube: 3, fat: 3, tall: 8, bigCube: 8 } as const;

export function CanvasLegacyCategoryShare(props: CanvasPlotProps) {
  const { model, messages, locale, size, onSelect } = props;
  const category = model.roles.category?.[0];
  const weight = model.roles.weight?.[0];
  const copy = messages.customDashboards;
  const present = useCategoryPresentation(
    category?.column.dimensionIdentity,
    locale,
    messages,
  );
  const [highlight, setHighlight] = useState<string | null>(null);
  const [legendRef, fit] = useFitCount<HTMLUListElement>(
    28,
    RATIO_NAMED[size] + 1,
  );
  const ratio = model.presetId === "ratio-bar";
  const named = ratio
    ? Math.max(1, Math.min(RATIO_NAMED[size], MAX_NAMED_SLICES, fit - 1))
    : MAX_NAMED_SLICES;
  const slices = useMemo(
    () =>
      legacyCanvasCategorySlices(
        category,
        weight,
        named,
        copy.other,
        copy.fullCategoryOther,
      ).map((item, index) => ({
        ...item,
        presentation: item.synthetic
          ? { label: item.label, icon: null, mono: false }
          : present(item.label),
        color: distributionColor(index, item.synthetic),
      })),
    [category, weight, named, copy.other, copy.fullCategoryOther, present],
  );
  const chartData = useMemo(
    () => slices.map((item) => ({ ...item, label: item.presentation.label })),
    [slices],
  );

  if (!category || !weight || !slices.length)
    return (
      <p className="px-4 text-sm text-muted-foreground">
        {messages.common.noData}
      </p>
    );

  const definitions = copy.definitions as Readonly<Record<string, string>>;
  const rawDefinition = weight.column.aggregation;
  const valueLabel =
    (rawDefinition ? definitions[rawDefinition] : undefined) ??
    weight.column.label;
  const centered = slices.find(({ key }) => key === highlight) ?? slices[0];
  const ring = (
    <DonutChart
      data={chartData}
      locale={locale}
      valueLabel={valueLabel}
      innerRadius="68%"
      outerRadius="96%"
      highlightedKey={highlight}
      onHighlightChange={setHighlight}
      className="aspect-square h-full w-full"
    />
  );
  const legend = (
    <ul
      ref={ratio ? legendRef : undefined}
      className={
        ratio
          ? "min-h-0 flex-1 overflow-hidden text-xs"
          : "min-w-0 flex-1 self-center text-xs"
      }
    >
      {slices.map((slice) => {
        const selected = onSelect && !slice.synthetic && slice.key;
        const content = (
          <>
            <span
              className="size-2 shrink-0"
              style={{ background: slice.color }}
            />
            <CategoryLabel
              presentation={slice.presentation}
              className="flex-1"
            />
            {ratio ? (
              <span className="shrink-0 font-mono tabular-nums text-muted-foreground">
                {numberFormat(locale, slice.value)}
              </span>
            ) : null}
            <span
              className={
                ratio
                  ? "w-12 shrink-0 text-right font-mono font-medium tabular-nums"
                  : "shrink-0 font-mono tabular-nums text-muted-foreground"
              }
            >
              {percentFormatWithOneDecimal(locale, slice.share)}
            </span>
          </>
        );
        const className = "flex h-7 w-full items-center gap-2 px-1 text-start";
        return (
          <li
            key={slice.key}
            data-canvas-legacy-other={slice.synthetic || undefined}
            onMouseEnter={ratio ? undefined : () => setHighlight(slice.key)}
            onMouseLeave={ratio ? undefined : () => setHighlight(null)}
            className={cn(
              "transition-opacity",
              !ratio && highlight && highlight !== slice.key && "opacity-50",
            )}
          >
            {selected ? (
              <button
                type="button"
                className={className}
                onClick={() =>
                  onSelect?.({
                    kind: "category",
                    field: category.ref,
                    values: [datasetValue(slice.key)],
                  })
                }
              >
                {content}
              </button>
            ) : (
              <div className={className}>{content}</div>
            )}
          </li>
        );
      })}
    </ul>
  );
  if (ratio) {
    return (
      <div className="flex h-full min-h-0 flex-col gap-3 px-4 pb-3">
        <div className="flex h-5 w-full shrink-0 gap-px overflow-hidden">
          {slices.map((slice) => (
            <HoverHint
              key={slice.key}
              content={
                slice.presentation.label +
                ": " +
                percentFormatWithOneDecimal(locale, slice.share)
              }
            >
              <div
                data-canvas-mark="legacy-ratio-segment"
                className="h-full transition-[width] duration-300 ease-out motion-reduce:transition-none"
                style={{
                  width: slice.share * 100 + "%",
                  background: slice.color,
                }}
              />
            </HoverHint>
          ))}
        </div>
        {legend}
      </div>
    );
  }
  if (size === "cube" && !props.focus) {
    return (
      <div
        className="flex h-full min-h-0 items-center justify-center px-4 pb-4"
        style={{ containerType: "size" }}
      >
        <div
          className="relative aspect-square"
          style={{ width: "min(100cqw, 100cqh)" }}
        >
          {ring}
          {centered ? (
            <div className="pointer-events-none absolute inset-[22%] flex flex-col items-center justify-center gap-0.5 text-center">
              <span className="line-clamp-2 max-w-full break-words text-[11px] leading-tight text-muted-foreground">
                {centered.presentation.label}
              </span>
              <span className="font-mono text-sm font-semibold tabular-nums">
                {percentFormatWithOneDecimal(locale, centered.share)}
              </span>
            </div>
          ) : null}
        </div>
      </div>
    );
  }
  return (
    <div
      className={cn(
        "flex h-full min-h-0 gap-4 px-4 pb-4",
        size === "tall" ? "flex-col" : "items-center",
      )}
      style={{ containerType: "size" }}
    >
      <div
        className="aspect-square shrink-0 self-center"
        style={{
          width: size === "tall" ? "min(100cqw, 55cqh)" : "min(48cqw, 100cqh)",
        }}
      >
        {ring}
      </div>
      {legend}
    </div>
  );
}

const LEGACY_BAR_BODY = {
  cube: 104,
  fat: 104,
  tall: 280,
  bigCube: 280,
} as const;

export function legacyCanvasBarRows(
  model: CanvasPlotProps["model"],
  size: CanvasPlotProps["size"],
) {
  const category = model.roles.category?.[0];
  const sources = model.roles.value ?? [];
  const dimension = category?.column.dimensionIdentity;
  if (
    !model.legacy ||
    model.presetId !== "category-bar" ||
    !category ||
    !isCategoryDimension(dimension) ||
    !sources.length
  )
    return null;
  const rows = new Map<
    string,
    { key: string; label: string; values: (number | null)[] }
  >();
  for (const [index, source] of sources.entries()) {
    const dataset = source.dataset;
    const axis = dataset.columns.find(
      (column) =>
        column.role === "dimension" &&
        column.id === "category" &&
        column.dimensionIdentity === dimension &&
        column.type === "string",
    );
    if (
      !axis ||
      source.ref.fieldId !== "value" ||
      dataset.metadata.factSource !== "fixed" ||
      source.column.unit !== sources[0]?.column.unit
    )
      return null;
    const field = {
      column: axis,
      dataset,
      ref: { datasetId: dataset.id, fieldId: axis.id },
    };
    const seen = new Set<string>();
    for (const datum of dataset.rows) {
      const key = rawCategory(field, datum);
      if (key === null || seen.has(key)) return null;
      seen.add(key);
      const row = rows.get(key) ?? {
        key,
        label: labelForRow(datum, key),
        values: Array<number | null>(sources.length).fill(null),
      };
      row.values[index] = safeCount(source, datum);
      rows.set(key, row);
    }
  }
  const legend = sources.length > 1 ? 18 : 0;
  const maxRows = Math.max(
    1,
    Math.min(
      10,
      Math.floor((LEGACY_BAR_BODY[size] - legend) / (18 + 12 * sources.length)),
    ),
  );
  return {
    category,
    dimension,
    rows: [...rows.values()].slice(0, maxRows),
    sources,
  };
}

export function CanvasLegacyCategoryBar(props: CanvasPlotProps) {
  const { model, messages, locale, size, onSelect, legacySourceLabels } = props;
  const data = useMemo(() => legacyCanvasBarRows(model, size), [model, size]);
  const present = useCategoryPresentation(data?.dimension, locale, messages);
  if (!data?.rows.length)
    return (
      <p className="px-4 text-sm text-muted-foreground">
        {messages.common.noData}
      </p>
    );
  const colors = sourceColors(data.sources.length);
  const max = Math.max(
    1,
    ...data.rows.flatMap(({ values }) => values.map((value) => value ?? 0)),
  );
  return (
    <div
      className="flex h-full min-h-0 flex-col gap-2 overflow-hidden px-4 pb-3"
      data-canvas-orientation="horizontal"
    >
      {data.sources.length > 1 ? (
        <div className="flex shrink-0 flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
          {data.sources.map((field, index) => (
            <span
              key={field.dataset.id}
              className="inline-flex items-center gap-1"
            >
              <span
                className="size-2 shrink-0"
                style={{ background: colors[index] }}
              />
              <span className="truncate">
                {legacySourceLabels?.[field.dataset.id] ?? field.column.label}
              </span>
            </span>
          ))}
        </div>
      ) : null}
      {data.rows.map((row) => {
        const presentation = present(row.label);
        return (
          <div key={row.key} className="min-h-0 flex-1 space-y-1">
            {onSelect && row.key ? (
              <button
                type="button"
                className="flex w-full cursor-pointer gap-2 text-start text-xs hover:text-foreground"
                onClick={() =>
                  onSelect({
                    kind: "category",
                    field: data.category.ref,
                    values: [datasetValue(row.key)],
                  })
                }
              >
                <CategoryLabel presentation={presentation} />
              </button>
            ) : (
              <div className="text-xs">
                <CategoryLabel presentation={presentation} />
              </div>
            )}
            {row.values.map((value, index) => (
              <div
                key={data.sources[index]?.dataset.id ?? index}
                className="flex items-center gap-2"
              >
                <div className="h-2 min-w-0 flex-1 bg-muted/60">
                  {value !== null ? (
                    <div
                      data-canvas-mark="legacy-category-bar"
                      className="h-full transition-[width] duration-300 ease-out motion-reduce:transition-none"
                      style={{
                        width: (value / max) * 100 + "%",
                        background: colors[index],
                      }}
                    />
                  ) : null}
                </div>
                <span
                  className="w-16 shrink-0 text-right font-mono text-xs tabular-nums"
                  data-value-state={value === null ? "missing" : "value"}
                >
                  {value === null ? "\u2014" : numberFormat(locale, value)}
                </span>
              </div>
            ))}
          </div>
        );
      })}
    </div>
  );
}

export function legacyCanvasRadarRows(model: CanvasPlotProps["model"]) {
  const field = model.roles.dimension?.[0];
  const value = model.roles.value?.[0];
  const dataset = sameCanvasDataset([field, value]);
  const dimension = field?.column.dimensionIdentity;
  if (
    !model.legacy ||
    model.presetId !== "radar" ||
    !field ||
    !value ||
    !dataset ||
    !isCategoryDimension(dimension) ||
    dataset.metadata.factSource !== "fixed"
  )
    return null;
  const rows = dataset.rows.slice(0, 6).flatMap((row) => {
    const key = rawCategory(field, row);
    const count = safeCount(value, row);
    return key === null || count === null
      ? []
      : [{ label: labelForRow(row, key), value: count }];
  });
  return { dimension, rows };
}

export function CanvasLegacyCategoryRadar(props: CanvasPlotProps) {
  const { model, locale, messages } = props;
  const data = useMemo(() => legacyCanvasRadarRows(model), [model]);
  const present = useCategoryPresentation(data?.dimension, locale, messages);
  const rows = useMemo(
    () =>
      data?.rows.map((row) => ({ ...row, label: present(row.label).label })) ??
      [],
    [data, present],
  );
  if (rows.length < 3)
    return (
      <p className="px-4 text-sm text-muted-foreground">
        {messages.common.noData}
      </p>
    );
  return (
    <>
      <ChartContainer
        config={{}}
        className="aspect-auto h-full min-h-0 w-full px-2 pb-3"
      >
        <RadarChart data={rows} outerRadius="68%">
          <PolarGrid stroke="var(--color-border)" />
          <PolarAngleAxis
            dataKey="label"
            tick={{ fontSize: 10, fill: "var(--color-muted-foreground)" }}
          />
          <Radar
            dataKey="value"
            stroke={SINGLE_SERIES_COLOR}
            strokeWidth={1.5}
            fill={SINGLE_SERIES_COLOR}
            fillOpacity={0.2}
            isAnimationActive={false}
          />
        </RadarChart>
      </ChartContainer>
      <span className="sr-only">{numberFormat(locale, rows.length)}</span>
    </>
  );
}
