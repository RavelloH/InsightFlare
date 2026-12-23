import {
  type ExploreFactBrush,
  validExploreFactBrush,
} from "@/lib/edge/analytics/contract/operations/explore-fact-brush";
import {
  analyticsFilterRegistry,
  type FilterExpression,
  formatFilterDsl,
  parseFilterDsl,
} from "@/lib/filter-contract";

import { parseBindingFilter } from "./effective-filters";

/** Accept the generated source-local brush only on Canvas read ingress. All
 * other filter nodes go back through the unchanged audience+semantic parser. */
export function parseCanvasFactBrushSelection(dsl: string | undefined): {
  readonly filterDsl?: string;
  readonly factBrush?: ExploreFactBrush;
} | null {
  if (dsl === undefined || parseBindingFilter(dsl)) return { filterDsl: dsl };
  try {
    const doc = parseFilterDsl(dsl, analyticsFilterRegistry, {
      audience: "private-dashboard",
      validateSemantics: false,
    });
    if (doc.root?.kind !== "and") return null;
    const leaves: FilterExpression[] = [];
    const topAnd = (item: FilterExpression) => {
      if (item.kind === "and") item.children.forEach(topAnd);
      else leaves.push(item);
    };
    topAnd(doc.root);
    let fromMs: number | undefined;
    let toMs: number | undefined;
    let source: ExploreFactBrush["source"] | undefined;
    const residual: FilterExpression[] = [];
    for (const item of leaves) {
      if (
        item.kind !== "condition" ||
        item.target.kind !== "occurrence-time" ||
        item.target.input.kind !== "entity-root"
      ) {
        residual.push(item);
        continue;
      }
      const entity = item.target.input.entity;
      if (
        (entity !== "page" && entity !== "event") ||
        (item.operator !== "gte" && item.operator !== "lt") ||
        typeof item.value !== "string"
      )
        return null;
      const kind = entity === "page" ? "visit" : "event";
      if (source && source !== kind) return null;
      source = kind;
      const millis = Date.parse(item.value);
      if (
        !Number.isSafeInteger(millis) ||
        new Date(millis).toISOString() !== item.value
      )
        return null;
      if (item.operator === "gte") {
        if (fromMs !== undefined) return null;
        fromMs = millis;
      } else {
        if (toMs !== undefined) return null;
        toMs = millis;
      }
    }
    if (fromMs === undefined || toMs === undefined || !source) return null;
    const factBrush = { fromMs, toMs, source };
    if (!validExploreFactBrush(factBrush)) return null;
    const root =
      residual.length === 0
        ? null
        : residual.length === 1
          ? residual[0]!
          : { kind: "and" as const, children: residual };
    const filterDsl = formatFilterDsl({ ...doc, root });
    return parseBindingFilter(filterDsl) ? { filterDsl, factBrush } : null;
  } catch {
    return null;
  }
}
