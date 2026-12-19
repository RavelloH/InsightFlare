import { useCallback, useMemo } from "react";
import {
  CanvasChartEmpty,
  CanvasLegacyCategoryBarChart,
  CanvasLegacyRadarChart,
  CanvasLegacyShareChart,
  type CanvasLegacyShareSlice,
} from "@insightflare/product-ui/canvas-charts";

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

import type { CanvasPlotProps } from "./canvas-render";
import {
  type CanvasBoundField,
  canvasFieldValue,
  sameCanvasDataset,
} from "./canvas-view-model";
import { useCategoryPresentation } from "./category-labels";
import { CategoryTable } from "./category-table";
import { distributionColor, sourceColors } from "./palette";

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

/** Hands the card's selection callback to a chart as an opaque-token callback. */
function selectToken(onSelect: CanvasPlotProps["onSelect"]) {
  return onSelect
    ? (token: unknown) => onSelect(token as Parameters<typeof onSelect>[0])
    : undefined;
}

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
  const slicesFor = useCallback(
    (named: number): CanvasLegacyShareSlice[] =>
      legacyCanvasCategorySlices(
        category,
        weight,
        named,
        copy.other,
        copy.fullCategoryOther,
      ).map((item, index) => {
        const presentation = item.synthetic
          ? { label: item.label, icon: null, mono: false }
          : present(item.label);
        return {
          ...item,
          presentation,
          color: distributionColor(index, item.synthetic),
          valueText: numberFormat(locale, item.value),
          shareText: percentFormatWithOneDecimal(locale, item.share),
          select:
            category && !item.synthetic && item.key
              ? {
                  kind: "category",
                  field: category.ref,
                  values: [datasetValue(item.key)],
                }
              : undefined,
        };
      }),
    [category, weight, copy.other, copy.fullCategoryOther, present, locale],
  );
  if (!category || !weight)
    return <CanvasChartEmpty text={messages.common.noData} />;

  const definitions = copy.definitions as Readonly<Record<string, string>>;
  const rawDefinition = weight.column.aggregation;
  const valueLabel =
    (rawDefinition ? definitions[rawDefinition] : undefined) ??
    weight.column.label;
  return (
    <CanvasLegacyShareChart
      ratio={model.presetId === "ratio-bar"}
      size={size}
      focus={props.focus}
      locale={locale}
      slices={slicesFor}
      valueLabel={valueLabel}
      empty={messages.common.noData}
      onSelect={selectToken(onSelect)}
    />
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
    return <CanvasChartEmpty text={messages.common.noData} />;
  const colors = sourceColors(data.sources.length);
  return (
    <CanvasLegacyCategoryBarChart
      rows={data.rows.map((row) => ({
        key: row.key,
        presentation: present(row.label),
        values: row.values,
        valueTexts: row.values.map((value) =>
          value === null ? "—" : numberFormat(locale, value),
        ),
        select: row.key
          ? {
              kind: "category",
              field: data.category.ref,
              values: [datasetValue(row.key)],
            }
          : undefined,
      }))}
      series={data.sources.map((field, index) => ({
        key: field.dataset.id,
        color: colors[index] ?? "",
      }))}
      legend={
        data.sources.length > 1
          ? data.sources.map((field, index) => ({
              key: field.dataset.id,
              label:
                legacySourceLabels?.[field.dataset.id] ?? field.column.label,
              color: colors[index] ?? "",
            }))
          : []
      }
      onSelect={selectToken(onSelect)}
    />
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
    return <CanvasChartEmpty text={messages.common.noData} />;
  return (
    <CanvasLegacyRadarChart
      rows={rows}
      summary={numberFormat(locale, rows.length)}
    />
  );
}
