import type { DataShape } from "@/lib/custom-dashboards/contract/config";
import { CANVAS_CONFIG_LIMITS } from "@/lib/custom-dashboards/contract/config-v2";
import {
  type DataDefinition,
  type DataSourceKind,
  definitionsForShape,
} from "@/lib/custom-dashboards/contract/definitions";
import { canvasDomainKind } from "@/lib/custom-dashboards/contract/domain-reports";
import {
  categoryMeasure,
  dimensionsFor,
} from "@/lib/custom-dashboards/query/category";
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
/** The filter field that shows the same values as a category. Whoever may not
 * use the field may not read the category either. */
export function categoryField(dimension: string): string {
  const fields: Record<string, string> = {
    "page.entry": "session.entryPath",
    "page.exit": "session.exitPath",
    "source.domain": "referrer.domain",
    "source.link": "referrer.url",
    "source.channel": "traffic.channel",
    "geo.timezone": "geo.timeZone",
  };
  return fields[dimension] ?? dimension;
}
/** The established overview-tab reports of the dashboard page. The host still
 * decides which of them its viewer may read. */
export function privateCanvasDataDimensions(
  definitionId: string,
  source: DataSourceKind,
) {
  return source === "site" ? dimensionsFor(definitionId, source) : [];
}

/** V2 can read the existing team site-list report without claiming a complete
 * top-N over other pages. The #258 REST/MCP scope is not widened. */
export function supportsCanvasFixedCardData(
  definitionId: string,
  shape: DataShape,
  source: DataSourceKind,
  privateDashboard = false,
) {
  if (canvasDomainKind(definitionId))
    return (
      source === "site" &&
      definitionsForShape(shape, source).some(({ id }) => id === definitionId)
    );
  return (
    supportsCardData(definitionId, shape, source) ||
    (privateDashboard &&
      shape === "category-series" &&
      privateCanvasDataDimensions(definitionId, source).length > 0 &&
      definitionsForShape(shape, source).some(
        (definition) => definition.id === definitionId,
      )) ||
    (source === "team" &&
      shape === "category-series" &&
      isTrafficDefinition(definitionId) &&
      categoryMeasure(definitionId) !== undefined &&
      definitionsForShape(shape, source).some(
        (definition) => definition.id === definitionId,
      ))
  );
}

export const CARD_DATA_LIMITS = {
  uniqueQueries: CANVAS_CONFIG_LIMITS.readsPerCard,
  categoryRows: 20,
  geoRows: 100,
  heatmapMaxDays: 31,
  comparison: ["off", "previous"] as const,
  performanceTrendInterval: "day",
  retentionMaxDays: 90,
} as const;

/** One catalog projection for Help and discovery. Target authorization and
 * per-request restrictions still apply to every data read. `fields` limits the
 * category dimensions to those a caller may read. */
export function describeCardDefinition(
  definition: DataDefinition,
  fields?: ReadonlySet<string>,
  allowDomainReads = true,
) {
  const domain = canvasDomainKind(definition.id);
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
    ...(domain ? { domain } : {}),
    shapesBySource,
    canvasDataRead: Object.fromEntries(
      definition.sources.map((source) => [
        source,
        definition.shapes.filter(
          (shape) =>
            (!domain || allowDomainReads) &&
            supportsCanvasFixedCardData(definition.id, shape, source, true),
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
          canvasDataReadDimensions: Object.fromEntries(
            definition.sources.map((source) => [
              source,
              source === "team" &&
              supportsCanvasFixedCardData(
                definition.id,
                "category-series",
                source,
              )
                ? ["site"]
                : privateCanvasDataDimensions(definition.id, source).filter(
                    (dimension) =>
                      !fields || fields.has(categoryField(dimension)),
                  ),
            ]),
          ),
        }
      : {}),
  };
}
