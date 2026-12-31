import type { z } from "zod";

import {
  explorePrincipalContext,
  explorePrincipalIdentity,
} from "@/lib/api-v1/analytics/explore";
import { createApiV1SiteQueryContext } from "@/lib/api-v1/analytics/query-context";
import { resolveApiV1TimeRange } from "@/lib/api-v1/analytics/time-range";
import type { AnalyticsTimeRangeInputDto } from "@/lib/api-v1/contract/dto/analytics";
import type { DashboardConfigV2 } from "@/lib/custom-dashboards/contract/config-v2";
import type {
  customAnalysisCardReadSchema,
  generationCatalogSchema,
  prepareCustomAnalysisSchema,
} from "@/lib/custom-dashboards/contract/custom-analysis-interfaces";
import {
  applyCanvasCardSelection,
  parseCanvasCardReference,
} from "@/lib/custom-dashboards/contract/resource-v2";
import {
  ANALYSIS_PRESET_LIMITS,
  type AnalysisGenerationInput,
  generateAnalysisFromEvents,
  instantiateAnalysisPreset,
} from "@/lib/custom-dashboards/presets/analyses";
import { parseBindingFilter } from "@/lib/custom-dashboards/query/effective-filters";
import { createDatabaseRuntime } from "@/lib/db";
import { exploreProjectionDenied } from "@/lib/edge/analytics/application/event-explore-policy";
import { validateTypedQueryInput } from "@/lib/edge/analytics/application/query-validation";
import { createEdgeSiteAnalyticsRuntime } from "@/lib/edge/analytics/composition";
import {
  createQueryTime,
  type QueryContext,
  type QueryOperation,
  type QueryTime,
} from "@/lib/edge/analytics/contract";
import {
  analyticsFilterFieldsForPrincipal,
  assertAnalyticsFilterAccess,
} from "@/lib/edge/analytics/contract/filter-access";
import type { AnalyticsPrincipal } from "@/lib/edge/auth/principal";
import { includesSite, siteAccess } from "@/lib/edge/auth/principal";
import { appNow } from "@/lib/edge/runtime/e2e-clock";
import type { Env } from "@/lib/edge/types";

import { readCanvasCardBatch } from "./canvas-card-batch";
import {
  canvasDomainRequestAllowed,
  isCanvasDomainOperation,
} from "./canvas-domain";
import { executeCanvasFixed, mergeCanvasFixed } from "./canvas-fixed";
import {
  canvasExploreExecutor,
  fixedCanvasDomainOperations,
  fixedSiteOperations,
  restrictCanvasProjectQueries,
} from "./canvas-host";
import { validateProjectCanvasConfig } from "./canvas-project-config";
import { type CanvasCardReadOptions, readCanvasCardData } from "./card-data";
import { categoryField } from "./card-data-capabilities";

/** Resolve the current principal to exactly one real project before reading
 * its definitions or executing a Canvas query. */
export async function resolvePrincipalAnalysisProject(
  env: Env,
  principal: AnalyticsPrincipal,
  siteId: string,
  mcpAllowedOperations?: ReadonlySet<QueryOperation>,
) {
  if (
    siteId.startsWith("public:") ||
    !includesSite(siteAccess(principal), siteId) ||
    (!("kind" in principal) && (principal.status ?? "active") !== "active")
  )
    return null;
  const site = await createDatabaseRuntime(env.DB).first<{
    id: string;
    name: string;
    domain: string | null;
  }>({
    sql: "SELECT id, name, domain FROM sites WHERE id = ? AND team_id = ? LIMIT 1",
    bindings: [siteId, principal.teamId],
    tag: "custom-analysis.authorize-project",
  });
  if (!site) return null;
  const sitePolicy = createApiV1SiteQueryContext(principal, siteId);
  const explore = explorePrincipalContext(principal, siteId);
  const credentials = {
    kind: "kind" in principal ? ("oauth" as const) : ("apiKey" as const),
    scopes: principal.scopes,
  };
  const fixedFields = analyticsFilterFieldsForPrincipal(credentials);
  // The MCP dispatcher derives this authority from its existing standalone
  // query registry. Only the four site aggregate operations used by these
  // cards can cross from that policy into project Canvas.
  const mcpDomainOperations = fixedCanvasDomainOperations.filter((operation) =>
    mcpAllowedOperations?.has(operation),
  );
  const fixed = sitePolicy.ok
    ? {
        ok: true as const,
        context: {
          ...sitePolicy.context,
          policy: {
            ...sitePolicy.context.policy,
            revision: mcpDomainOperations.length
              ? sitePolicy.context.policy.revision + ":mcp-canvas-domain-v1"
              : sitePolicy.context.policy.revision,
            allowedFilters: fixedFields,
            allowedOperations: new Set([
              ...sitePolicy.context.policy.allowedOperations,
              ...mcpDomainOperations,
            ]),
          },
        },
      }
    : sitePolicy;
  const identity = [
    ...explorePrincipalIdentity(principal),
    mcpDomainOperations,
  ];
  const authorizeQuery: CanvasCardReadOptions["authorize"] = async (intent) => {
    if (intent.kind === "explore") {
      if (
        !explore.ok ||
        intent.siteId !== siteId ||
        exploreProjectionDenied(explore.context, intent.input) ||
        validateTypedQueryInput("explore", {
          context: explore.context,
          filters: intent.filters,
        })
      )
        return null;
    } else {
      const { subject, type, filter, params } = intent.input;
      const filters = parseBindingFilter(filter?.expression ?? "");
      if (
        !fixed.ok ||
        subject.type !== "site" ||
        subject.id !== siteId ||
        type === "team_sites" ||
        !fixed.context.policy.allowedOperations.has(
          fixedSiteOperations[type],
        ) ||
        (isCanvasDomainOperation(type) &&
          !canvasDomainRequestAllowed(intent.input, fixed.context)) ||
        (type === "breakdown" &&
          !fixedFields.has(categoryField(String(params?.dimension)))) ||
        !filters
      )
        return null;
      try {
        assertAnalyticsFilterAccess(filters, credentials);
      } catch {
        return null;
      }
    }
    return identity;
  };
  function authorizeConfig(config: DashboardConfigV2) {
    const canUseFilter = (dsl: string, mode?: "explore") => {
      const document = parseBindingFilter(dsl);
      if (!document) return false;
      try {
        assertAnalyticsFilterAccess(document, credentials, mode);
        return true;
      } catch {
        return false;
      }
    };
    return (
      canUseFilter(config.defaults.filterDsl, "explore") &&
      config.cards.every(({ queries }) =>
        queries.every(({ context, kind }) => {
          const mode = kind === "explore" ? "explore" : undefined;
          return (
            canUseFilter(context.filterDsl, mode) &&
            canUseFilter(context.operandFilterDsl ?? "", mode) &&
            (context.filterMode === "independent" ||
              canUseFilter(config.defaults.filterDsl, mode))
          );
        }),
      )
    );
  }
  return {
    site: {
      ...site,
      domain: site.domain ?? "",
      canManage: principal.scopes.includes("analysis:write"),
    },
    principal,
    identity,
    creationPrincipal:
      "kind" in principal
        ? { grantId: principal.grantId }
        : { apiKeyId: principal.keyId },
    authorizeConfig,
    authorizeQuery,
    explore,
    fixed,
  };
}

export type PrincipalAnalysisProject = NonNullable<
  Awaited<ReturnType<typeof resolvePrincipalAnalysisProject>>
>;

type GenerationCatalogEntry = z.output<typeof generationCatalogSchema>[number];
type GenerationFields = NonNullable<
  AnalysisGenerationInput["fieldsByEvent"]
>[string];

export function resolveAnalysisCatalogTime(
  timeRange?: AnalyticsTimeRangeInputDto,
  nowMs = appNow(),
): QueryTime | null {
  const range = resolveApiV1TimeRange(
    timeRange ?? { kind: "preset", preset: "last_30_days" },
    nowMs,
  );
  const start = range ? Date.parse(range.from) : NaN;
  const end = range ? Date.parse(range.to) : NaN;
  return !range || end - start > 31 * 86_400_000
    ? null
    : createQueryTime(start, end, range.timeZone, nowMs);
}

/** The field reads this authority may make, or null without payload access. */
export function eventCatalog(env: Env, authority: QueryContext | null) {
  if (
    !authority ||
    authority.subject.kind !== "site" ||
    authority.policy.audience === "public-share" ||
    !authority.policy.allowedDetails.has("event.payload") ||
    !authority.policy.allowedFilters.has("event.payload")
  )
    return null;
  return {
    context: {
      ...authority,
      policy: {
        ...authority.policy,
        allowedOperations: new Set(["event-fields"] as const),
      },
    },
    runtime: createEdgeSiteAnalyticsRuntime({
      env,
      siteId: authority.subject.siteId,
    }),
  };
}

export async function readAnalysisGenerationCatalog(
  env: Env,
  authority: QueryContext | null,
  eventKeys: readonly string[],
  time: QueryTime,
  signal: AbortSignal,
) {
  const outcome = (
    eventKey: string,
    status: GenerationCatalogEntry["status"],
    fields: GenerationFields = [],
    truncated = false,
  ) => ({
    entry: { eventKey, status, fields: fields.length, truncated },
    fields,
  });
  signal.throwIfAborted();
  const catalog = eventCatalog(env, authority);
  if (!catalog)
    return eventKeys.map((key) => outcome(key, "permission_denied"));
  const { context, runtime } = catalog;
  const deadlineMs = Date.now() + 5_000;
  return Promise.all(
    eventKeys.map(async (eventKey) => {
      const result = await runtime.execute(
        "event-fields",
        {
          context,
          time,
          eventKey,
          page: { limit: ANALYSIS_PRESET_LIMITS.fieldsPerEvent },
          catalogMode: "analysis-generation",
        },
        { signal, deadlineMs, capturedAtMs: time.capturedAtMs },
      );
      signal.throwIfAborted();
      if (!result.ok)
        return outcome(
          eventKey,
          result.error.kind === "query-cost-exceeded"
            ? "budget_exceeded"
            : "unavailable",
        );
      const { items, pagination } = result.data.data;
      return outcome(
        eventKey,
        items.length ? "available" : "empty",
        items.map(({ path, valueType, events }) => ({
          path,
          valueType,
          events,
        })),
        pagination.hasMore,
      );
    }),
  );
}

export async function preparePrincipalCustomAnalysis(
  env: Env,
  access: PrincipalAnalysisProject,
  input: z.output<typeof prepareCustomAnalysisSchema>,
  signal: AbortSignal,
) {
  const context = { siteId: access.site.id, eventKeys: input.eventKeys };
  signal.throwIfAborted();
  let catalog: GenerationCatalogEntry[] | undefined;
  let prepared;
  if (input.kind === "preset") {
    prepared = instantiateAnalysisPreset(input.preset, {
      ...context,
      values: input.values,
    });
  } else {
    const time = resolveAnalysisCatalogTime(input.timeRange);
    if (!time)
      return {
        ok: false as const,
        issues: [{ code: "invalid_catalog_range" }],
      };
    const authority =
      access.explore.ok && access.principal.scopes.includes("analysis:read")
        ? access.explore.context
        : null;
    const fields = await readAnalysisGenerationCatalog(
      env,
      authority,
      [...input.eventKeys].sort(),
      time,
      signal,
    );
    catalog = fields.map(({ entry }) => entry);
    prepared = generateAnalysisFromEvents({
      ...context,
      fieldsByEvent: Object.fromEntries(
        fields.map(({ entry, fields }) => [entry.eventKey, fields]),
      ),
    });
  }
  if (!prepared.ok) return prepared;
  if (!access.authorizeConfig(prepared.config))
    return { ok: false as const, issues: [{ code: "host_denied" }] };
  const validated = await validateProjectCanvasConfig(
    prepared.config,
    {
      kind: "site",
      siteId: access.site.id,
      revision: "preset",
    },
    access.authorizeQuery,
  );
  return validated.ok
    ? { ...prepared, ...(catalog ? { catalog } : {}) }
    : validated;
}

export async function readPrincipalAnalysisCards(
  env: Env,
  access: PrincipalAnalysisProject,
  config: DashboardConfigV2,
  revision: string,
  selection: z.output<typeof customAnalysisCardReadSchema>,
  signal: AbortSignal,
) {
  if (
    !access.explore.ok ||
    !access.fixed.ok ||
    !access.principal.scopes.includes("analysis:read")
  )
    return { ok: false, code: "forbidden" } as const;
  const nowMs = appNow();
  const siteId = access.site.id;
  const project = { kind: "site", siteId, revision } as const;
  const context = access.explore.context;
  const fixedContext = access.fixed.context;
  const current = applyCanvasCardSelection(config, selection);
  const reference = parseCanvasCardReference(selection.reference);
  // Only the requested cards are read, so only they can fail the request.
  const cardIds = new Set<string>(selection.cardIds);
  const requested = current.cards.filter(({ id }) => cardIds.has(id));
  if (
    reference === null ||
    !access.authorizeConfig({ ...current, cards: requested })
  )
    return { ok: false, code: "invalid_config" } as const;
  const validation = await validateProjectCanvasConfig(
    current,
    project,
    access.authorizeQuery,
    { preview: true, cardIds },
  );
  if (!validation.ok) return { ok: false, code: "invalid_config" } as const;
  const cards = await readCanvasCardBatch(
    validation.config,
    selection.cardIds,
    (card, scheduler) =>
      readCanvasCardData(validation.config, card, {
        // The same reads as on the page.
        privateDashboard: true,
        authorize: restrictCanvasProjectQueries(project, access.authorizeQuery),
        executeExplore: canvasExploreExecutor(
          async (targetId) =>
            targetId === siteId
              ? {
                  context,
                  identity: access.identity,
                  executor: createEdgeSiteAnalyticsRuntime({ env, siteId }),
                  secrets: env,
                }
              : null,
          nowMs,
        ),
        executeFixed: (input, querySignal) =>
          executeCanvasFixed(env, fixedContext, input, {
            signal: querySignal,
            nowMs,
          }),
        mergeFixed: mergeCanvasFixed("api-v1", signal),
        nowMs,
        scheduler,
        signal,
        timeRange: selection.timeRange,
        interval: selection.interval,
        reference,
      }),
  );
  return { ok: true as const, data: { cards } };
}
