import { systemEventRegistry } from "@insightflare/sdk-core/registry";

import { eventKey } from "@/lib/edge/analytics/contract/event-identity";
import {
  analyticsFilterRegistry,
  isLegacyFilterTarget,
  parseFilterDsl,
} from "@/lib/filter-contract";

import { isMergedAnchor, mergePathIds, parseSessionPathAnchor } from "./report";

/**
 * The condition of a funnel step for a page or event. There is no exact one
 * for a merged address: this also selects others with the same start and end.
 */
export function pathNodeFilterDsl(node: string): string {
  const anchor = parseSessionPathAnchor(node);
  if (anchor?.kind === "event")
    return `event.key eq ${JSON.stringify(anchor.eventKey)}`;
  const path = node.slice("page:".length);
  if (!isMergedAnchor(node)) return `page.path eq ${JSON.stringify(path)}`;
  const segments = path.split("/");
  const before = segments.slice(0, segments.indexOf(":id")).join("/");
  const after = segments.slice(segments.lastIndexOf(":id") + 1).join("/");
  return [
    `page.path startsWith ${JSON.stringify(`${before}/`)}`,
    ...(after ? [`page.path endsWith ${JSON.stringify(`/${after}`)}`] : []),
  ].join(" and ");
}

/** Where paths can start to follow a funnel step. Null if its condition is not
 * a single page or event. */
export function funnelStepAnchor(filterDsl: string): string | null {
  let root;
  try {
    ({ root } = parseFilterDsl(filterDsl, analyticsFilterRegistry));
  } catch {
    return null;
  }
  if (
    root?.kind !== "condition" ||
    root.operator !== "eq" ||
    !isLegacyFilterTarget(root.target) ||
    root.target.kind !== "field" ||
    typeof root.value !== "string"
  )
    return null;
  const { value } = root;
  const anchor =
    root.target.field === "page.path"
      ? `page:${value}`
      : root.target.field === "event.key"
        ? `event:${value}`
        : root.target.field === "event.name"
          ? `event:${eventKey(value, Boolean(systemEventRegistry.get(value)))}`
          : "";
  return parseSessionPathAnchor(anchor) ? anchor : null;
}

/** The parameters of the paths page for what follows a funnel step. */
export function pathsAfterFunnelStep(
  step: string,
  steps: readonly string[],
): Record<string, string> | null {
  const start = funnelStepAnchor(step);
  if (start === null) return null;
  return {
    start,
    // Otherwise the next step of the funnel may be missing.
    ...([step, ...steps].some((item) => item.includes("event."))
      ? { nodes: "both" }
      : {}),
    // The step means this address only.
    ...(start.startsWith("page:") && mergePathIds(start) !== start
      ? { ids: "keep" }
      : {}),
  };
}
