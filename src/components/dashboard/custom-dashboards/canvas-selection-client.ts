import { zonedIntervalBuckets } from "@/lib/analytics/calendar-buckets";
import { createDatasetKey, type TypedDataset } from "@/lib/analytics/dataset";
import type { ZonedInterval } from "@/lib/analytics/time-zone";
import type { DashboardCardV2 } from "@/lib/custom-dashboards/contract/config-v2";
import { canvasSelectionFilter } from "@/lib/custom-dashboards/query/canvas-selection";
import type { FilterDocument } from "@/lib/filter-contract";

import type { CanvasSelection } from "./canvas-render";

const visitFields: Readonly<Record<string, string>> = {
  pathname: "page.path",
  title: "page.title",
  hostname: "page.hostname",
  country: "geo.country",
  region: "geo.region",
  city: "geo.city",
  browser: "client.browser",
  deviceType: "client.deviceType",
  utmSource: "utm.source",
  utmMedium: "utm.medium",
  utmCampaign: "utm.campaign",
  utmTerm: "utm.term",
  utmContent: "utm.content",
};

const bucketGrains: readonly ZonedInterval[] = [
  "minute",
  "hour",
  "day",
  "week",
  "month",
];

export function filterFromCanvasMark(
  mark: CanvasSelection,
  card: DashboardCardV2,
  datasets: readonly TypedDataset[],
  base: FilterDocument,
) {
  const dataset = datasets.find(({ id }) => id === mark.field.datasetId);
  const query = card.queries.find(({ id }) => id === mark.field.datasetId);
  const column = dataset?.columns.find(({ id }) => id === mark.field.fieldId);
  if (
    !dataset ||
    !column?.dimensionIdentity ||
    column.role !== "dimension" ||
    !query ||
    query.kind !== "explore" ||
    query.context.filterMode !== "inherit" ||
    dataset.metadata.factSource !== query.definition.source ||
    !["raw", "mock"].includes(dataset.metadata.provenance) ||
    dataset.metadata.precision !== "exact" ||
    dataset.metadata.completeness !== "complete" ||
    dataset.metadata.truncated
  )
    return null;
  let identity: unknown;
  try {
    identity = JSON.parse(column.dimensionIdentity) as unknown;
  } catch {
    return null;
  }
  if (
    !Array.isArray(identity) ||
    identity.length !== 2 ||
    typeof identity[0] !== "string" ||
    typeof identity[1] !== "string"
  )
    return null;
  const [fact, field] = identity;
  const factSource = query.definition.source;
  // A Session or Visitor property is derived from many facts, so clicking it
  // has no equivalent dashboard condition.
  if (factSource !== "visit" && factSource !== "event") return null;
  const policy = {
    factSource,
    inherited: true,
    authorized: true,
    realFactCoordinates: true,
  } as const;

  if (mark.kind === "category") {
    const value = mark.values[0];
    if (!value || value.kind !== "value" || mark.values.length !== 1)
      return null;
    const key = createDatasetKey([value]);
    if (
      !dataset.rows.some((row) => {
        const actual = row.values[column.id];
        return actual && createDatasetKey([actual]) === key;
      })
    )
      return null;
    const name =
      fact === "visit"
        ? visitFields[field]
        : fact === "event" && (field === "key" || field === "source")
          ? `event.${field}`
          : undefined;
    return name
      ? canvasSelectionFilter(
          { kind: "category", field: { kind: "field", id: name }, value },
          policy,
          base,
        )
      : null;
  }

  if (
    column.type !== "instant" ||
    fact !== factSource ||
    (field !== "visitedAt" && field !== "occurredAt")
  )
    return null;
  const [start, end] = mark.values;
  if (
    mark.values.length !== 2 ||
    start?.kind !== "value" ||
    end?.kind !== "value" ||
    typeof start.value !== "number" ||
    typeof end.value !== "number"
  )
    return null;
  const lower = start.value;
  const upper = end.value;
  if (
    !dataset.metadata.window ||
    lower < dataset.metadata.window.fromMs ||
    upper > dataset.metadata.window.toMs
  )
    return null;
  const reportedTimes = new Set(
    dataset.rows.flatMap((row) => {
      const value = row.values[column.id];
      return value?.kind === "value" && typeof value.value === "number"
        ? [value.value]
        : [];
    }),
  );
  // The chart also draws the empty buckets between reported rows, and a brush
  // covers its last bucket whole.
  const { grain, window } = dataset.metadata;
  const interval = bucketGrains.find((item) => item === grain);
  const bucketAt = (time: number) =>
    interval &&
    zonedIntervalBuckets({
      fromMs: time,
      toMs: time + 1,
      interval,
      timeZone: window.timeZone,
      maxBuckets: 1,
    }).buckets[0];
  const marked = (time: number) =>
    reportedTimes.has(time) || bucketAt(time)?.startMs === time;
  if (lower >= upper || !marked(lower) || !marked(upper)) return null;
  const until = Math.min(window.toMs, bucketAt(upper)?.endExclusiveMs ?? upper);
  return canvasSelectionFilter(
    {
      kind: "range",
      field: { kind: "time", factSource },
      lower,
      upper: until,
    },
    policy,
    base,
  );
}
