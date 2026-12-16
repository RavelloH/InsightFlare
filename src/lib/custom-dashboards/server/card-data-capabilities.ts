import type { DataShape } from "@/lib/custom-dashboards/contract/config";
import {
  type DataDefinition,
  type DataSourceKind,
  definitionsForShape,
} from "@/lib/custom-dashboards/contract/definitions";
import { dimensionsFor } from "@/lib/custom-dashboards/query/category";
import {
  eventHasSeries,
  isEventDefinition,
  isGoalDefinition,
  performanceMetric,
} from "@/lib/custom-dashboards/query/domains";
import { isTrafficDefinition } from "@/lib/custom-dashboards/query/traffic";
import { aggregateFields } from "@/lib/edge/auth/principal";

export function cardDataDimensions(
  definitionId: string,
  source: DataSourceKind,
) {
  if (source !== "site") return [];
  return dimensionsFor(definitionId, source).filter(
    (d) =>
      (d === "event.name" && definitionId === "event.count") ||
      (aggregateFields as readonly string[]).includes(d),
  );
}
export function supportsCardData(
  definitionId: string,
  shape: DataShape,
  source: DataSourceKind,
) {
  if (!definitionsForShape(shape, source).some((d) => d.id === definitionId))
    return false;
  if (source === "sites")
    return (
      isTrafficDefinition(definitionId) &&
      ["scalar", "time-series"].includes(shape)
    );
  if (definitionId === "calculated")
    return ["scalar", "time-series"].includes(shape);
  if (
    isTrafficDefinition(definitionId) &&
    ["scalar", "time-series"].includes(shape)
  )
    return true;
  if (shape === "category-series")
    return cardDataDimensions(definitionId, source).length > 0;
  if (source !== "site") return false;
  if (shape === "geo-series")
    return ["traffic.views", "traffic.visitors", "traffic.sessions"].includes(
      definitionId,
    );
  if (shape === "matrix")
    return ["traffic.views", "traffic.sessions"].includes(definitionId);
  return (
    (isGoalDefinition(definitionId) &&
      ["scalar", "time-series"].includes(shape)) ||
    (isEventDefinition(definitionId) &&
      (shape === "scalar" ||
        (shape === "time-series" && eventHasSeries(definitionId)))) ||
    (definitionId === "funnel.steps" && shape === "ordered-steps") ||
    (!!performanceMetric(definitionId) &&
      ["scalar", "time-series"].includes(shape)) ||
    (definitionId === "retention.cohorts" && shape === "cohort-matrix") ||
    (definitionId === "realtime.active-visitors" && shape === "scalar")
  );
}
export const CARD_DATA_LIMITS = {
  uniqueQueries: 8,
  categoryRows: 20,
  geoRows: 100,
  heatmapMaxDays: 31,
  comparison: ["off", "previous"] as const,
  performanceTrendInterval: "day",
  retentionMaxDays: 90,
} as const;

/** One static catalog projection for Help and discovery. Target authorization
 * and per-request restrictions still apply to every data read. */
export function describeCardDefinition(definition: DataDefinition) {
  const shapesBySource = Object.fromEntries(
    definition.sources.map((source) => [
      source,
      definition.shapes.filter((shape) =>
        definitionsForShape(shape, source).some(
          (candidate) => candidate.id === definition.id,
        ),
      ),
    ]),
  );
  return {
    ...definition,
    shapesBySource,
    mcpDataRead: Object.fromEntries(
      definition.sources.map((source) => [
        source,
        definition.shapes.filter((shape) =>
          supportsCardData(definition.id, shape, source),
        ),
      ]),
    ),
    ...(definition.shapes.includes("category-series")
      ? {
          dimensionsBySource: Object.fromEntries(
            definition.sources.map((source) => [
              source,
              shapesBySource[source].includes("category-series")
                ? dimensionsFor(definition.id, source)
                : [],
            ]),
          ),
          mcpDataReadDimensions: Object.fromEntries(
            definition.sources.map((source) => [
              source,
              cardDataDimensions(definition.id, source),
            ]),
          ),
        }
      : {}),
  };
}
