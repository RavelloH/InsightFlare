import { executeAuthorizedExplore } from "@/lib/api-v1/analytics/explore";
import type { AnalyticsQueryExecutor } from "@/lib/edge/analytics/composition/query-runtime";
import type { QueryContext } from "@/lib/edge/analytics/contract";
import {
  eventTargetKey,
  parseEventKey,
} from "@/lib/edge/analytics/contract/event-identity";
import { normalizeExploreEventTarget } from "@/lib/edge/analytics/contract/operations/explore";
import type { FilterExpression } from "@/lib/filter-contract";
import type { SecretSource } from "@/lib/secrets";

import type { CanvasCardReadOptions, CanvasQueryIntent } from "./card-data";

export interface AuthorizedCanvasExploreSite {
  readonly context: QueryContext;
  readonly identity: readonly unknown[];
  readonly executor: AnalyticsQueryExecutor;
  readonly secrets: SecretSource;
}

/** Called only after authenticated server-side site/host lookup, not from a
 * config-authored principal. The existing P2 authority validates projections,
 * filters, scope, runtime budgets, and pagination for the resulting query. */
export function canvasExploreExecutor(
  resolveSite: (siteId: string) => Promise<AuthorizedCanvasExploreSite | null>,
  nowMs: number,
): NonNullable<CanvasCardReadOptions["executeExplore"]> {
  return async (siteId, input, filters, signal, factBrush) => {
    if (signal.aborted)
      return { ok: false, error: { kind: "request-cancelled" } };
    const authority = await resolveSite(siteId);
    if (
      !authority ||
      authority.context.subject.kind !== "site" ||
      authority.context.subject.siteId !== siteId
    )
      return { ok: false, error: { kind: "not-found", resource: "site" } };
    return executeAuthorizedExplore({
      input,
      filters,
      factBrush,
      signal,
      nowMs,
      context: authority.context,
      authorizationIdentity: authority.identity,
      executor: authority.executor,
      secrets: authority.secrets,
    });
  };
}

export interface CanvasProjectPolicy {
  readonly siteId: string;
  readonly eventKeys: readonly string[];
  readonly allowVisit?: boolean;
  readonly revision: string;
}

const sameEventFields = new Set([
  "event.key",
  "event.name",
  "event.kind",
  "event.source",
]);

/** Prove filters stay in the current fact. Entity collections, contextual
 * matchers and temporal/history expressions require a future explicit grant.
 * The project's fact constraint cannot be widened by independent filters. */
function projectFilterAllowed(
  root: FilterExpression | null,
  source: "visit" | "event",
): boolean {
  if (!root) return true;
  switch (root.kind) {
    case "and":
    case "or":
      return root.children.every((child) =>
        projectFilterAllowed(child, source),
      );
    case "not":
      return projectFilterAllowed(root.child, source);
    case "condition": {
      const { value, target } = root;
      const values = Array.isArray(value) ? value : [value];
      if (values.some((item) => item && typeof item === "object")) return false;
      if (source === "event") {
        return (
          target.kind === "event-payload" ||
          (target.kind === "field" && sameEventFields.has(target.field))
        );
      }
      return (
        target.kind === "field" &&
        /^(page|geo|client|utm|referrer)\./.test(target.field)
      );
    }
  }
}

/** Restrict an already authenticated host. It never grants authority; the
 * original gate still validates the underlying data access for each request.
 * Dashboard host continues to use the original fixed/Explore capabilities. */
export function restrictCanvasProjectQueries(
  policy: CanvasProjectPolicy,
  authorize: CanvasCardReadOptions["authorize"],
): CanvasCardReadOptions["authorize"] {
  const eventKeys = new Set(
    policy.eventKeys.filter((key) => parseEventKey(key)),
  );
  return async (intent: CanvasQueryIntent) => {
    if (intent.kind !== "explore" || intent.siteId !== policy.siteId)
      return null;
    const { input, filters } = intent;
    if (!projectFilterAllowed(filters.root, input.source)) return null;
    if (input.source === "visit") {
      if (
        !policy.allowVisit ||
        (input.scope !== undefined && input.scope !== "auto")
      )
        return null;
    } else {
      if (
        input.grain !== "event" ||
        !input.eventTargets?.length ||
        (input.scope !== undefined &&
          input.scope !== "auto" &&
          input.scope !== "event")
      )
        return null;
      for (const target of input.eventTargets) {
        const normalized = normalizeExploreEventTarget(target);
        if (normalized === null || !eventKeys.has(eventTargetKey(normalized)))
          return null;
      }
    }
    const identity = await authorize(intent);
    return identity?.length
      ? [
          ...identity,
          "project-host-v1",
          policy.siteId,
          policy.revision,
          [...eventKeys].sort(),
          !!policy.allowVisit,
        ]
      : null;
  };
}
