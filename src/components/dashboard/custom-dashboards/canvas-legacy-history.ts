import type { TypedDataset } from "@/lib/analytics/dataset";
import type { DashboardCardV2 } from "@/lib/custom-dashboards/contract/config-v2";

const legacyTableMeasures = ["views", "visitors", "sessions"] as const;

function isHistory(dataset: TypedDataset) {
  return (
    dataset.kind === "table" &&
    dataset.columns.some(
      (column) =>
        column.id === "time" &&
        column.type === "instant" &&
        column.role === "dimension",
    ) &&
    dataset.columns.some(
      (column) =>
        column.id === "value" &&
        column.role === "measure" &&
        (column.type === "number" ||
          column.type === "integer" ||
          column.type === "decimal"),
    )
  );
}

/** Expand the old table's single authorized breakdown into its exact three report metrics.
 * This is presentation only: the migrated projection, saved mappings and original rows stay intact. */
export function projectLegacyCanvasTable(
  card: DashboardCardV2,
  datasets: readonly TypedDataset[],
  reference: readonly TypedDataset[],
  legacy: boolean,
) {
  const visual = card.visualization;
  const original = { visual, datasets, reference };
  if (
    !legacy ||
    card.legacy?.type !== "table" ||
    visual.mode !== "preset" ||
    visual.presetId !== "table"
  )
    return original;
  const datasetId = visual.bindings.dimensions?.[0]?.datasetId;
  const table = datasets.find(
    ({ id, kind }) => id === datasetId && kind === "table",
  );
  if (
    !datasetId ||
    !table ||
    !legacyTableMeasures.every((fieldId) =>
      table.columns.some(
        ({ id, role }) => id === fieldId && role === "measure",
      ),
    )
  )
    return original;
  return {
    visual: {
      ...visual,
      bindings: {
        ...visual.bindings,
        measures: legacyTableMeasures.map((fieldId) => ({
          datasetId,
          fieldId,
        })),
      },
    },
    datasets,
    reference,
  };
}

export function projectCanvasPresentation(
  card: DashboardCardV2,
  datasets: readonly TypedDataset[],
  reference: readonly TypedDataset[],
  history: readonly TypedDataset[],
  referenceHistory: readonly TypedDataset[],
  legacy: boolean,
) {
  if (card.legacy?.type === "table")
    return projectLegacyCanvasTable(card, datasets, reference, legacy);
  return projectLegacyCanvasHistory(
    card,
    datasets,
    reference,
    history,
    referenceHistory,
  );
}

/**
 * The authorized legacy scalar and its optional history travel in separate
 * datasets. Attach only existing time rows to Canvas's optional trend role:
 * neither the persisted card nor the independent scalar total is changed.
 */
export function projectLegacyCanvasHistory(
  card: DashboardCardV2,
  datasets: readonly TypedDataset[],
  reference: readonly TypedDataset[],
  history: readonly TypedDataset[],
  referenceHistory: readonly TypedDataset[],
) {
  const visual = card.visualization;
  const original = { visual, datasets, reference };
  if (
    !card.legacy ||
    visual.mode !== "preset" ||
    visual.presetId !== "metric" ||
    visual.options.trend === "off" ||
    visual.bindings.trend?.length
  )
    return original;
  const legacyOption = card.legacy.options?.trend;
  if (
    legacyOption != null &&
    legacyOption !== "area" &&
    legacyOption !== "sparkline"
  )
    return original;
  const value = visual.bindings.value?.[0];
  if (!value || !datasets.some(({ id }) => id === value.datasetId))
    return original;
  const current = history.find(
    (table) => table.id === value.datasetId && isHistory(table),
  );
  if (!current || current.rows.length < 2) return original;
  const compare = referenceHistory.find(
    (table) => table.id === value.datasetId && isHistory(table),
  );
  const reserved = new Set([...datasets, ...reference].map(({ id }) => id));
  let index = 0;
  let datasetId = "legacy-canvas-history";
  while (reserved.has(datasetId))
    datasetId = `legacy-canvas-history-${++index}`;
  return {
    visual: {
      ...visual,
      bindings: {
        ...visual.bindings,
        trend: [{ datasetId, fieldId: "value" }],
      },
    },
    datasets: [...datasets, { ...current, id: datasetId }],
    reference: compare
      ? [...reference, { ...compare, id: datasetId }]
      : reference,
  };
}
