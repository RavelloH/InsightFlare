import type { DashboardQueryV2 } from "@/lib/custom-dashboards/contract/config-v2";
import {
  DATA_DEFINITIONS,
  definitionsForShape,
} from "@/lib/custom-dashboards/contract/definitions";

import { dimensionsFor } from "./category";
import { parseBindingFilter } from "./effective-filters";

export interface CanvasQueryIssue {
  /** Inside the query. */
  readonly path: readonly string[];
  readonly suggestion: string;
}

const quoted = (value: unknown) => JSON.stringify(value) ?? "nothing";

/** Why a query that parses still cannot be read, or null when it can. */
export function canvasQueryIssue(
  query: DashboardQueryV2,
): CanvasQueryIssue | null {
  for (const key of ["filterDsl", "operandFilterDsl"] as const) {
    const filter = query.context[key];
    if (filter && !parseBindingFilter(filter))
      return {
        path: ["context", key],
        suggestion: `The filter ${quoted(filter)} is not valid.`,
      };
  }
  if (query.kind === "explore") return null;
  const { definitionId, shape } = query;
  const kind = query.source.type;
  const offered = definitionsForShape(shape, kind);
  const definition = offered.find(({ id }) => id === definitionId);
  if (!definition) {
    const known = DATA_DEFINITIONS[definitionId];
    const shapes = known?.shapes.filter((other) =>
      definitionsForShape(other, kind).some(({ id }) => id === definitionId),
    );
    return known
      ? {
          path: ["shape"],
          suggestion: shapes?.length
            ? `${definitionId} has no ${shape} for a ${kind} source. It has: ${shapes.join(", ")}.`
            : `${definitionId} cannot be read for a ${kind} source.`,
        }
      : {
          path: ["definitionId"],
          suggestion: `There is no definition ${quoted(definitionId)}. For ${shape}: ${offered.map(({ id }) => id).join(", ")}.`,
        };
  }
  if (
    shape === "category-series" &&
    (query.kind !== "fixed" || query.domain === undefined)
  ) {
    const dimensions = dimensionsFor(definitionId, kind);
    const { dimension } = query.semanticParams;
    if (!dimensions.some((id) => id === dimension))
      return {
        path: ["semanticParams", "dimension"],
        suggestion: `${definitionId} cannot be grouped by ${quoted(dimension)}. It can by: ${dimensions.join(", ") || "nothing"}.`,
      };
  }
  for (const param of ["goal", "funnel"] as const) {
    const id = query.sourceParams[`${param}Id`];
    if (
      definition.params?.includes(param) &&
      (typeof id !== "string" || !id.trim())
    )
      return {
        path: ["sourceParams", `${param}Id`],
        suggestion: `${definitionId} needs the id of a ${param}.`,
      };
  }
  return null;
}
