import {
  type CanvasExploreQueryDto,
  CanvasExploreQueryDtoSchema,
} from "@/lib/api-v1/contract/dto/explore";
import {
  type DashboardConfigV2,
  dashboardConfigV2Schema,
} from "@/lib/custom-dashboards/contract/config-v2";
import { canvasConfigProblem } from "@/lib/custom-dashboards/query/canvas-config-validation";
import {
  effectiveBindingFilters,
  parseBindingFilter,
} from "@/lib/custom-dashboards/query/effective-filters";
import { exploreProjectionDenied } from "@/lib/edge/analytics/application/event-explore-policy";
import { validateTypedQueryInput } from "@/lib/edge/analytics/application/query-validation";
import {
  type QueryOperation,
  siteQueryContext,
} from "@/lib/edge/analytics/contract";
import {
  eventTargetKey,
  parseEventKey,
} from "@/lib/edge/analytics/contract/event-identity";
import {
  isEntityExplore,
  normalizeExploreEventTarget,
} from "@/lib/edge/analytics/contract/operations/explore";
import type { FilterExpression } from "@/lib/filter-contract";
import { filterScopePreferenceFromDocument } from "@/lib/filter-contract";

import {
  canvasDomainRequest,
  canvasDomainRequestAllowed,
  isCanvasDomainOperation,
} from "./canvas-domain";
import type {
  CanvasCardReadOptions,
  CanvasQueryIntent,
  DashboardQueryInput,
} from "./card-data";

type PrincipalGate = CanvasCardReadOptions["authorize"];
type HostIssue = {
  readonly path: readonly (string | number)[];
  readonly code: "invalid_config" | "invalid_filter" | "host_denied";
};
type ProjectConfigResult =
  | { readonly ok: true; readonly config: DashboardConfigV2 }
  | { readonly ok: false; readonly issues: readonly HostIssue[] };

// A policy-only probe supplies the DTO's required time window but never
// executes it. All resource and fact fields come from the same persisted query
// the executor validates again; time never confers authority on this host.
const policyProbeRange = {
  kind: "absolute",
  from: "2026-01-01T00:00:00Z",
  to: "2026-01-02T00:00:00Z",
  timeZone: "UTC",
} as const satisfies CanvasExploreQueryDto["timeRange"];

/** Apply the authenticated host scope to every query, including operands
 * that are currently unused by the visualization. */
export async function validateProjectCanvasConfig(
  input: unknown,
  policy: CanvasProjectPolicy,
  principalGate: PrincipalGate,
  options: {
    preview?: boolean;
    /** Limit host authorization to the cards about to be read. */
    cardIds?: ReadonlySet<string>;
  } = {},
): Promise<ProjectConfigResult> {
  const parsed = dashboardConfigV2Schema.safeParse(input);
  if (!parsed.success)
    return {
      ok: false,
      issues: parsed.error.issues.map((issue) => ({
        path: issue.path.map((part) =>
          typeof part === "symbol" ? String(part) : part,
        ),
        code: "invalid_config",
      })),
    };

  const config = parsed.data;
  const global = parseBindingFilter(config.defaults.filterDsl);
  if (!global)
    return {
      ok: false,
      issues: [{ path: ["defaults", "filterDsl"], code: "invalid_filter" }],
    };
  const allow = restrictCanvasProjectQueries(policy, principalGate);
  const isSiteHost = "kind" in policy;
  if (isSiteHost && canvasConfigProblem(config, undefined, options))
    return { ok: false, issues: [{ path: ["cards"], code: "invalid_config" }] };
  const issues: HostIssue[] = [];
  for (const [cardIndex, card] of config.cards.entries())
    for (const [queryIndex, query] of card.queries.entries()) {
      if (options.cardIds && !options.cardIds.has(card.id)) continue;
      const path = ["cards", cardIndex, "queries", queryIndex] as const;
      // A project host names one site; a wider source is outside its scope.
      if (
        query.source.type !== "site" ||
        (!isSiteHost && query.kind !== "explore")
      ) {
        issues.push({ path: [...path, "kind"], code: "host_denied" });
        continue;
      }
      if (query.source.siteId !== policy.siteId) {
        issues.push({ path, code: "host_denied" });
        continue;
      }
      if (query.kind !== "explore" && (query.kind !== "fixed" || !query.domain))
        continue;

      const ownFilters = [
        query.context.filterDsl,
        query.context.operandFilterDsl,
      ].filter((dsl) => dsl?.trim());
      const effective = effectiveBindingFilters(
        global,
        config.defaults.scopePreference,
        {
          ...query.context,
          filterDsl:
            ownFilters.length > 1
              ? ownFilters.map((dsl) => "(" + dsl + ")").join(" AND ")
              : (ownFilters[0] ?? ""),
        },
      );
      if (!effective.ok) {
        issues.push({ path: [...path, "context"], code: "invalid_filter" });
        continue;
      }
      if (query.kind === "fixed") {
        const input = canvasDomainRequest(
          query,
          policyProbeRange,
          "day",
          effective.filters,
        );
        if (!input || !(await allow({ kind: "fixed", input })))
          issues.push({ path, code: "host_denied" });
        continue;
      }
      const dto = CanvasExploreQueryDtoSchema.safeParse({
        ...query.definition,
        scope: filterScopePreferenceFromDocument(effective.filters) ?? "auto",
        timeRange: policyProbeRange,
      });
      if (
        !dto.success ||
        !(await allow({
          kind: "explore",
          siteId: query.source.siteId,
          input: dto.data,
          filters: effective.filters,
        }))
      )
        issues.push({ path, code: "host_denied" });
    }
  return issues.length ? { ok: false, issues } : { ok: true, config };
}

/** Discovery may not enumerate another project/event's fields. The same
 * runtime restriction and underlying principal gate authorize this probe. */
export function authorizeProjectCanvasEventFields(
  policy: CanvasProjectPolicy,
  principalGate: PrincipalGate,
  siteId: string,
  eventKey: string,
): Promise<readonly unknown[] | null> {
  const query = CanvasExploreQueryDtoSchema.safeParse({
    source: "event",
    grain: "event",
    measures: [{ id: "count", operation: "count", entity: "event" }],
    eventTargets: [eventKey],
    timeRange: policyProbeRange,
  });
  const filters = parseBindingFilter("");
  if (!query.success || !filters) return Promise.resolve(null);
  return restrictCanvasProjectQueries(
    policy,
    principalGate,
  )({
    kind: "explore",
    siteId,
    input: query.data,
    filters,
  });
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
