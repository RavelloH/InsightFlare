import {
  type SiteExploreQueryDto,
  SiteExploreQueryDtoSchema,
} from "@/lib/api-v1/contract/dto/explore";
import {
  type DashboardConfigV2,
  dashboardConfigV2Schema,
} from "@/lib/custom-dashboards/contract/config-v2";
import {
  effectiveBindingFilters,
  parseBindingFilter,
} from "@/lib/custom-dashboards/query/effective-filters";
import { canvasConfigProblem } from "@/lib/custom-dashboards/server/dashboards";
import { filterScopePreferenceFromDocument } from "@/lib/filter-contract";

import { canvasDomainRequest } from "./canvas-domain";
import {
  type CanvasProjectPolicy,
  restrictCanvasProjectQueries,
} from "./canvas-host";
import type { CanvasCardReadOptions } from "./card-data";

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
} as const satisfies SiteExploreQueryDto["timeRange"];

/** Apply the authenticated host scope to every query, including operands
 * that are currently unused by the visualization. */
export async function validateProjectCanvasConfig(
  input: unknown,
  policy: CanvasProjectPolicy,
  principalGate: PrincipalGate,
  options: { preview?: boolean } = {},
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
      const dto = SiteExploreQueryDtoSchema.safeParse({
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
  const query = SiteExploreQueryDtoSchema.safeParse({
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
