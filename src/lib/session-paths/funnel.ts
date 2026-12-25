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
 * for merged numbers: this also selects others with the same start and end.
 */
export function pathNodeFilterDsl(node: string): string {
  const anchor = parseSessionPathAnchor(node);
  if (anchor?.kind === "event")
    return `event.key eq ${JSON.stringify(anchor.eventKey)}`;
  const path = node.slice("page:".length);
  const directory = path.endsWith("/*") ? path.slice(0, -1) : null;
  if (directory !== null && !isMergedAnchor(node))
    // The directory itself is a page of its own.
    return `page.path startsWith ${JSON.stringify(directory)} and page.path neq ${JSON.stringify(directory)}`;
  if (!isMergedAnchor(node)) return `page.path eq ${JSON.stringify(path)}`;
  const segments = path.split("/");
  const before = segments.slice(0, segments.indexOf(":id")).join("/");
  const after = segments
    .slice(segments.lastIndexOf(":id") + 1, directory === null ? undefined : -1)
    .join("/");
  return [
    `page.path startsWith ${JSON.stringify(`${before}/`)}`,
    ...(after
      ? [
          directory === null
            ? `page.path endsWith ${JSON.stringify(`/${after}`)}`
            : `page.path contains ${JSON.stringify(`/${after}/`)}`,
        ]
      : []),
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

/** The parameters of the paths page for what follows a funnel step. With the
 * step that comes next, only for the sessions that do not reach that one. */
export function pathsAfterFunnelStep(
  step: string,
  steps: readonly string[],
  missedStep?: string,
): Record<string, string> | null {
  const start = funnelStepAnchor(step);
  const end = missedStep === undefined ? null : funnelStepAnchor(missedStep);
  if (start === null || (missedStep !== undefined && end === null)) return null;
  return {
    start,
    ...(end === null ? {} : { end, missed: "1" }),
    // Otherwise the next step of the funnel may be missing.
    ...([step, ...steps].some((item) => item.includes("event."))
      ? { nodes: "both" }
      : {}),
    // The steps mean these addresses only.
    ...([start, end].some(
      (anchor) =>
        anchor?.startsWith("page:") && mergePathIds(anchor) !== anchor,
    )
      ? { ids: "keep" }
      : {}),
  };
}
