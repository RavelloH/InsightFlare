import {
  executeAuthorizedExplore,
  executePrivateEntitySubjectExplore,
  executePrivateEventSubjectExplore,
  executePrivateVisitSubjectExplore,
  matchesPrivateVisitExploreSubject,
} from "@/lib/api-v1/analytics/explore";
import type { SiteExploreQueryDto } from "@/lib/api-v1/contract/dto/explore";
import type { DataSource } from "@/lib/custom-dashboards/contract/config";
import { parseBindingFilter } from "@/lib/custom-dashboards/query/effective-filters";
import { exploreProjectionDenied } from "@/lib/edge/analytics/application/event-explore-policy";
import { validateTypedQueryInput } from "@/lib/edge/analytics/application/query-validation";
import type { AnalyticsQueryExecutor } from "@/lib/edge/analytics/composition/query-runtime";
import type { QueryOperation } from "@/lib/edge/analytics/contract";
import type {
  FilterDocument,
  QueryContext,
} from "@/lib/edge/analytics/contract";
import { siteQueryContext } from "@/lib/edge/analytics/contract";
import {
  eventTargetKey,
  parseEventKey,
} from "@/lib/edge/analytics/contract/event-identity";
import {
  isEntityExplore,
  normalizeExploreEventTarget,
} from "@/lib/edge/analytics/contract/operations/explore";
import type { ExploreFactBrush } from "@/lib/edge/analytics/contract/operations/explore-fact-brush";
import type { SemanticSubjectDomain } from "@/lib/edge/analytics/engine/semantic/subject";
import type { FilterExpression } from "@/lib/filter-contract";
import type { SecretSource } from "@/lib/secrets";

import {
  canvasDomainRequestAllowed,
  isCanvasDomainOperation,
} from "./canvas-domain";
import type {
  CanvasCardReadOptions,
  CanvasExploreResult,
  CanvasQueryIntent,
  DashboardQueryInput,
} from "./card-data";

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
  return async (siteId, input, filters, signal, factBrush, pageSeriesLimit) => {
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
      canvasGroups: true,
      pageSeriesLimit,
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

export type CanvasScopedExploreSource = Exclude<DataSource, { type: "site" }>;

export interface AuthorizedCanvasScopedExplore extends AuthorizedCanvasExploreSite {
  readonly snapshot: SemanticSubjectDomain;
}

export type CanvasExplorePage = {
  readonly input: SiteExploreQueryDto;
  readonly filters: FilterDocument;
  readonly factBrush?: ExploreFactBrush;
};

export interface ResolvedCanvasScopedExplore {
  readonly identity: readonly unknown[];
  readonly execute: (
    input: SiteExploreQueryDto,
    filters: FilterDocument,
    signal: AbortSignal,
    factBrush?: ExploreFactBrush,
  ) => Promise<CanvasExploreResult>;
}

/** Only the authenticated private host supplies this resolver. The resolved
 * executor owns the exact subject and authority for every page and window;
 * the saved source selection or DTO cannot substitute either of them. */
export function canvasScopedExploreResolver(
  resolve: (
    source: CanvasScopedExploreSource,
  ) => Promise<AuthorizedCanvasScopedExplore | null>,
  nowMs: number,
): (
  source: CanvasScopedExploreSource,
) => Promise<ResolvedCanvasScopedExplore | null> {
  return async (source) => {
    const authority = await resolve(source);
    if (
      !authority?.identity.length ||
      !matchesPrivateVisitExploreSubject(authority.context, authority.snapshot)
    )
      return null;

    const { snapshot, context, executor, secrets } = authority;
    const matchesRequest =
      source.type === "team"
        ? snapshot.origin === "team" && snapshot.teamId === source.teamId
        : snapshot.origin === "sites" &&
          snapshot.siteIds.length === source.siteIds.length &&
          [...source.siteIds]
            .sort()
            .every((id, index) => id === snapshot.siteIds[index]);
    if (!matchesRequest) return null;

    const identity = [
      "private-canvas-explore-subject-v1",
      snapshot,
      authority.identity,
    ];
    return {
      identity,
      execute: (input, filters, signal, factBrush) => {
        const options = {
          input,
          filters,
          factBrush,
          snapshot,
          context,
          authorizationIdentity: identity,
          signal,
          nowMs,
          executor,
          secrets,
        };
        if (isEntityExplore(input))
          return executePrivateEntitySubjectExplore({
            ...options,
            canvasGroups: true,
          });
        return input.source === "visit"
          ? executePrivateVisitSubjectExplore({
              ...options,
              canvasGroups: true,
            })
          : executePrivateEventSubjectExplore(options);
      },
    };
  };
}

interface CanvasEventSetPolicy {
  readonly siteId: string;
  readonly eventKeys: readonly string[];
  readonly allowVisit?: boolean;
  readonly revision: string;
}

/** A host-issued policy. Event targets in a saved analysis are query inputs. */
export type CanvasProjectPolicy =
  | CanvasEventSetPolicy
  | {
      readonly kind: "site";
      readonly siteId: string;
      readonly revision: string;
    };

export const fixedSiteOperations = {
  overview: "overview",
  timeseries: "trend",
  goal_summary: "goal-summary",
  goal_timeseries: "goal-timeseries",
  funnel: "funnel-analysis",
  events: "event-summary",
  event_trend: "event-trend",
  realtime: "realtime",
  performance: "performance",
  retention: "retention",
  breakdown: "dimension",
  event_types: "event-types",
  revenue_report: "revenue-report",
  revenue_currency_breakdown: "revenue-currency-breakdown",
  attribution_report: "attribution-report",
  session_paths: "session-paths",
} as const satisfies Partial<
  Record<DashboardQueryInput["type"], QueryOperation>
>;

export const fixedCanvasDomainOperations = [
  fixedSiteOperations.revenue_report,
  fixedSiteOperations.revenue_currency_breakdown,
  fixedSiteOperations.attribution_report,
  fixedSiteOperations.session_paths,
] as const;

function restrictSiteQueries(
  policy: Extract<CanvasProjectPolicy, { kind: "site" }>,
  authorize: CanvasCardReadOptions["authorize"],
): CanvasCardReadOptions["authorize"] {
  const context = siteQueryContext(policy.siteId, "private-dashboard");
  return async (intent) => {
    if (intent.kind === "explore") {
      if (
        intent.siteId !== policy.siteId ||
        exploreProjectionDenied(context, intent.input) ||
        validateTypedQueryInput("explore", { context, filters: intent.filters })
      )
        return null;
    } else {
      const { subject, type, filter } = intent.input;
      const filters = parseBindingFilter(filter?.expression ?? "");
      if (
        subject.type !== "site" ||
        subject.id !== policy.siteId ||
        type === "team_sites" ||
        !filters ||
        (isCanvasDomainOperation(type) &&
          !canvasDomainRequestAllowed(intent.input, context)) ||
        validateTypedQueryInput(fixedSiteOperations[type], { context, filters })
      )
        return null;
    }
    const identity = await authorize(intent);
    return identity?.length
      ? [...identity, "custom-analysis-host-v1", policy.siteId, policy.revision]
      : null;
  };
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
  if ("kind" in policy) return restrictSiteQueries(policy, authorize);
  const eventKeys = new Set(
    policy.eventKeys.filter((key) => parseEventKey(key)),
  );
  return async (intent: CanvasQueryIntent) => {
    if (intent.kind !== "explore" || intent.siteId !== policy.siteId)
      return null;
    const { input, filters } = intent;
    // Whole Sessions and Visitors span facts outside a project's own events.
    if (isEntityExplore(input)) return null;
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
