import {
  CANVAS_CONFIG_LIMITS,
  type DashboardConfigV2,
} from "@/lib/custom-dashboards/contract/config-v2";
import type { DashboardErrorCode } from "@/lib/custom-dashboards/contract/resource";
import {
  compileCanvasVisualization,
  type VisualIssue,
} from "@/lib/custom-dashboards/contract/visualization-v2";

import {
  canvasSchemaResolvers,
  inferCanvasCardSchema,
} from "./canvas-card-schema";
import { canvasQueryIssue } from "./canvas-query-issue";
import { parseBindingFilter } from "./effective-filters";

/** Where a config is wrong, with what would be right. */
export type CanvasConfigIssue = Omit<VisualIssue, "code"> & {
  readonly code: VisualIssue["code"] | "QUERY_INVALID";
};

/** Match the old checks for unchanged migrated cards. The native Canvas
 * path validates every editable query and available visualization role. */
export function canvasConfigProblem(
  config: DashboardConfigV2,
  previous?: DashboardConfigV2,
  options: {
    readonly preview?: boolean;
    readonly visualIssues?: CanvasConfigIssue[];
  } = {},
): DashboardErrorCode | null {
  if (!parseBindingFilter(config.defaults.filterDsl))
    return "invalid_dashboard";
  const previousCards = new Map(previous?.cards.map((card) => [card.id, card]));
  const layouts = [
    ...config.layout.items,
    ...Object.values(config.layout.overrides).flatMap((override) =>
      Object.entries(override?.sizes ?? {}).map(([cardId, size]) => ({
        cardId,
        size,
      })),
    ),
  ];
  for (const [cardIndex, card] of config.cards.entries()) {
    if (
      card.queries.length > CANVAS_CONFIG_LIMITS.queriesPerCard ||
      card.transforms.length > CANVAS_CONFIG_LIMITS.transformsPerCard
    )
      return "invalid_dashboard";
    const old = previousCards.get(card.id);
    if (
      previous &&
      old &&
      card.visualization.mode !== "spec" &&
      JSON.stringify(old) === JSON.stringify(card)
    ) {
      const before = [
        ...previous.layout.items
          .filter((item) => item.cardId === card.id)
          .map(({ size }) => size),
        ...Object.values(previous.layout.overrides).flatMap((override) =>
          override?.sizes[card.id] ? [override.sizes[card.id]] : [],
        ),
      ];
      if (
        layouts
          .filter((item) => item.cardId === card.id)
          .every(({ size }) => before.includes(size))
      )
        continue;
    }
    let readable = true;
    for (const [queryIndex, query] of card.queries.entries()) {
      const issue = canvasQueryIssue(query);
      if (!issue) continue;
      options.visualIssues?.push({
        code: "QUERY_INVALID",
        path: ["cards", cardIndex, "queries", queryIndex, ...issue.path],
        suggestion: issue.suggestion,
      });
      readable = false;
    }
    if (!readable) return "invalid_dashboard";
    if (options.preview) continue;
    // Fields resolve from the card's static schema (the same column
    // builders reads use), so preset and spec cards alike cannot save a
    // mapping to a field their data will not have.
    const schemas = inferCanvasCardSchema(card);
    // A saved append must have compatible declarations. The partial preview
    // above still returns useful siblings if one node cannot execute.
    for (const transform of card.transforms) {
      if (transform.kind !== "union") continue;
      const result = schemas.get(transform.id);
      if (result?.status === "error") {
        options.visualIssues?.push({
          code: "FIELD_TYPE",
          path: ["cards", cardIndex, ...result.path],
          suggestion: result.message,
        });
        return "dashboard_incomplete_card";
      }
    }
    const resolvers = canvasSchemaResolvers(schemas);
    for (const { size } of layouts.filter((item) => item.cardId === card.id)) {
      const compiled = compileCanvasVisualization(
        card.visualization,
        size,
        resolvers.field,
        resolvers.kind,
      );
      if (!compiled.ok) {
        options.visualIssues?.push(
          ...compiled.issues.map((issue) => ({
            ...issue,
            path: ["cards", cardIndex, "visualization", ...issue.path],
          })),
        );
        return "dashboard_incomplete_card";
      }
    }
  }
  return null;
}
