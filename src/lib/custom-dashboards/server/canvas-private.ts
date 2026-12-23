import { z } from "zod";

import { OBSERVED_FIXED_BAND_RECIPES } from "@/lib/analytics/calculation";
import {
  executeCanvasTransforms,
  executeInternalScopedMetricDag,
} from "@/lib/analytics/canvas-transforms";
import {
  type ColumnRef,
  type DatasetTable,
  datasetValue,
  observedFixedBandColumns,
  observedFixedBandRows,
  pageEventConversionColumns,
} from "@/lib/analytics/dataset";
import { resolveApiV1TimeRange } from "@/lib/api-v1/analytics/time-range";
import {
  SCOPED_EXPLORE_CAPABILITIES,
  scopedExploreEventTarget,
} from "@/lib/api-v1/contract/dto/explore";
import {
  type DashboardCardV2,
  privateCanvasEventSiteRanking,
  privateCanvasHourlyEvent,
  privateCanvasIndependentVisitMetric,
  privateCanvasObservedHistogram,
  type PrivateCanvasObservedQuery,
  privateCanvasPageEventConversion,
  type PrivateCanvasPreviewCard,
  type PrivateCanvasQuery,
  privateCanvasTimeGraph,
  type PrivateScopedDashboardConfig,
  privateScopedDashboardConfigSchema,
} from "@/lib/custom-dashboards/contract/config-v2";
import {
  type PrivateCanvasObservedPreviewRequest,
  type PrivateCanvasObservedPreviewResult,
  privateCanvasObservedSelectionBlocked,
} from "@/lib/custom-dashboards/contract/resource-v2";
import { compileInternalCanvasDemand } from "@/lib/custom-dashboards/query/canvas-card-schema";
import { adaptExploreDatasets } from "@/lib/custom-dashboards/query/canvas-explore-dataset";
import {
  canonicalCanvasQueryKey,
  type CanvasRequestScheduler,
  createCanvasRequestScheduler,
} from "@/lib/custom-dashboards/query/canvas-query-scheduler";
import { isCategoryDimension } from "@/lib/custom-dashboards/query/category";
import { parseBindingFilter } from "@/lib/custom-dashboards/query/effective-filters";
import { AnalyticsProviderDomainError } from "@/lib/edge/analytics/application/errors";
import {
  EVENT_EXPLORE_DEADLINE_MS,
  guardEventExploreExecution,
} from "@/lib/edge/analytics/application/event-explore-policy";
import {
  createD1PrivateEventSiteRankingAdapter,
  createD1TeamQueryRuntime,
  executeD1PrivateVisitPair,
  planD1PrivateRawFixedViews,
} from "@/lib/edge/analytics/composition/d1/create-team-runtime";
import {
  createEdgeSiteAnalyticsRuntime,
  createEdgeTeamAnalyticsRuntime,
  preparePrivateCanvasObservedHistogram,
  preparePrivateCanvasPageEventConversion,
  preparePrivateVisitAlignment,
  readPrivateStoredVisitHours,
} from "@/lib/edge/analytics/composition/edge-runtime";
import { resolveTeamDashboardScope } from "@/lib/edge/analytics/composition/ssr-query-runtime";
import {
  type AnalyticsResult,
  createQueryTime,
  EMPTY_FILTER_DOCUMENT,
  type QueryContext,
  queryPolicyForAudience,
  type QueryTime,
  type SiteId,
  siteQueryContext,
  type TeamId,
  teamQueryContext,
} from "@/lib/edge/analytics/contract";
import { parseEventKey } from "@/lib/edge/analytics/contract/event-identity";
import { previousComparableRange } from "@/lib/edge/analytics/contract/helpers";
import type { VisitExploreQuery } from "@/lib/edge/analytics/contract/operations/explore";
import { prepareScopedQuery } from "@/lib/edge/analytics/contract/scoped-filter";
import {
  createSemanticSubjectDomain,
  semanticSubjectAuthorizationKey,
  type SemanticSubjectDomain,
} from "@/lib/edge/analytics/engine/semantic/subject";
import { semanticTemporalDomainsFromQueryTime } from "@/lib/edge/analytics/engine/semantic/time";
import {
  assertSitesBelongToTeam,
  readSiteSetTeam,
} from "@/lib/edge/auth/member-site-access";
import type { EdgeSessionClaims } from "@/lib/edge/auth/session-auth";
import { resolvePrivateSiteForSession } from "@/lib/edge/auth/site-access";
import { appNow } from "@/lib/edge/runtime/e2e-clock";
import {
  enableRequestReadCache,
  memoizeRequestRead,
} from "@/lib/edge/runtime/request-read-cache";
import type { Env } from "@/lib/edge/types";
import {
  projectRealtimeOnlineTrend,
  REALTIME_ONLINE_TREND_LOOKBACK_MS,
} from "@/lib/realtime/presence";

import {
  canvasExploreExecutor,
  canvasScopedExploreResolver,
  type CanvasScopedExploreSource,
} from "./canvas-host";
import {
  type CanvasCardRead,
  type CanvasCardReadOptions,
  canvasGlobalWindow,
  type CanvasReadableConfig,
  compilePrivateCanvasAlignmentWindow,
  DASHBOARD_CARD_QUERY_LIMIT,
  type DashboardQueryInput,
  type InternalCanvasDemandRead,
  type InternalCanvasPairedDemandRead,
  type InternalFusedVisitMetricRead,
  planPrivateVisitScalarBatch,
  readCanvasCardData,
  readInternalDemandedCanvasCard,
  readInternalFusedVisitMetricDemand,
  readInternalPairedCanvasDemand,
  withoutScopedDifferenceTotals,
} from "./card-data";

const interval = z.enum(["minute", "hour", "day", "week", "month"]);
const resourceId = z.string().min(1).max(120);
const categoryLimit = z.number().int().min(1).max(100);
const categorySort = z.enum(["views", "sessions", "visitors"]);
const ONLINE_TREND_SNAPSHOT_LIMIT = 2000;

function unwrap<T>(result: AnalyticsResult<T>) {
  if (!result.ok) throw new Error(result.error.kind);
  return result;
}

/** Only the private dashboard owner action calls this boundary. Re-resolve
 * the current session's grants, never fabricate an API principal or treat a
 * chooser list/previous preview as authority. */
async function resolvePrivateReportSource(
  request: Request,
  env: Env,
  session: EdgeSessionClaims,
  dashboardTeamId: string,
  input: Pick<PrivateCanvasObservedPreviewRequest, "source" | "timeRange">,
  state?: ScopedViewsRequest,
) {
  const teamId = dashboardTeamId as TeamId;
  const scope = await resolveTeamDashboardScope({
    request,
    env,
    session,
    teamId,
  });
  if (
    scope instanceof Response ||
    scope.teamId !== teamId ||
    (input.source.type === "team" && input.source.teamId !== teamId)
  )
    return null;
  const { allowedSiteIds } = scope;
  const directory =
    allowedSiteIds?.length === 0
      ? []
      : await createEdgeTeamAnalyticsRuntime({
          env,
          teamId,
          allowedSiteIds,
        }).readAuthorizedSiteIds();
  request.signal.throwIfAborted();
  const source =
    input.source.type === "sites"
      ? { ...input.source, siteIds: [...input.source.siteIds].sort() }
      : input.source;
  const ids =
    source.type === "team"
      ? directory
      : source.type === "sites"
        ? source.siteIds
        : [source.siteId];
  const active = new Set(directory);
  if (ids.some((id) => !active.has(id))) return null;
  const subject = createSemanticSubjectDomain({
    origin: source.type,
    teamId,
    siteIds: ids.map((id) => id as SiteId),
  });

  const now = state?.execution.capturedAtMs ?? appNow();
  const report = resolveApiV1TimeRange(input.timeRange, now);
  if (!report)
    throw new AnalyticsProviderDomainError({
      kind: "invalid-input",
      issues: [{ path: "timeRange", code: "invalid_time_range" }],
    });
  const time = semanticTemporalDomainsFromQueryTime(
    createQueryTime(
      Date.parse(report.from),
      Date.parse(report.to),
      report.timeZone,
      now,
    ),
  );
  const verified = teamQueryContext(
    teamId,
    "private-dashboard",
    subject.siteIds,
  );
  const authority: QueryContext = {
    ...verified,
    policy: {
      ...verified.policy,
      revision: verified.policy.revision + ":observed-preview-v1",
      allowedOperations: new Set(["explore"]),
      allowedDimensions: new Set(),
      allowedFilters: new Set(),
      allowedDetails: new Set(),
      cursorPagination: false,
    },
  };
  const execution = {
    signal: request.signal,
    deadlineMs: Date.now() + EVENT_EXPLORE_DEADLINE_MS,
  };
  return { teamId, subject, source, report, time, authority, execution };
}

export async function readPrivateCanvasObservedPreview(
  request: Request,
  env: Env,
  session: EdgeSessionClaims,
  dashboardTeamId: string,
  input: PrivateCanvasObservedPreviewRequest,
  state?: ScopedViewsRequest,
): Promise<{
  readonly source: PrivateCanvasObservedPreviewRequest["source"];
  readonly result: PrivateCanvasObservedPreviewResult;
} | null> {
  const grant = await resolvePrivateReportSource(
    request,
    env,
    session,
    dashboardTeamId,
    input,
    state,
  );
  if (!grant) return null;
  const { teamId, subject, source, report, time, authority, execution } = grant;
  const common = {
    mode: "execute" as const,
    subjectType: source.type,
    timeRange: report,
  };
  async function read<Grain extends "session" | "visitor">(grain: Grain) {
    const run = (signal: AbortSignal) =>
      preparePrivateCanvasObservedHistogram(
        grain,
        env,
        subject,
        authority,
        time,
        {
          ...execution,
          signal,
          deadlineMs: state?.execution.deadlineMs ?? execution.deadlineMs,
        },
        state?.execution,
      ).execute();
    if (!state) return run(execution.signal);
    const key = semanticSubjectAuthorizationKey(subject, authority.policy, [
      "observed-canvas",
      session.userId,
      session.credentialVersion ?? null,
      session.systemRole,
      teamId,
    ]);
    return state.scheduler.request(
      key,
      [
        "observed-fixed-bands",
        grain,
        common.timeRange.from,
        common.timeRange.to,
        common.timeRange.timeZone,
      ],
      run,
      execution.signal,
    );
  }
  if (input.capability === "session.observed_views_histogram") {
    const { observedCount, ...histogram } = await read("session");
    return {
      source,
      result: {
        ...common,
        capability: SCOPED_EXPLORE_CAPABILITIES[input.capability],
        ...(histogram.status === "empty"
          ? { ...histogram, observedSessionCount: 0 as const }
          : { ...histogram, observedSessionCount: observedCount }),
      },
    };
  }
  const { observedCount, ...histogram } = await read("visitor");
  return {
    source,
    result: {
      ...common,
      capability: SCOPED_EXPLORE_CAPABILITIES[input.capability],
      ...(histogram.status === "empty"
        ? { ...histogram, observedVisitorCount: 0 as const }
        : { ...histogram, observedVisitorCount: observedCount }),
    },
  };
}

type PrivateCanvasCardHostInput = {
  readonly session: EdgeSessionClaims;
  readonly dashboardTeamId: string | null;
  readonly config: CanvasReadableConfig;
  readonly storedDefaults?: CanvasReadableConfig["defaults"];
  readonly card: PrivateCanvasPreviewCard;
  /** Only an authenticated route with validated private sources may opt in. */
  readonly allowScopedExplore?: boolean;
  /** Set only by the authorized saved V3 read after graph admission. */
  readonly shareScopedBudget?: boolean;
  /** Private owner preview host only; never derived from a draft field. */
  readonly ownerDraftNativeReads?: boolean;
  /** Views of a stored card; an editor preview needs every result. */
  readonly visibleOnly?: boolean;
  readonly timeRange?: unknown;
  readonly interval?: CanvasCardReadOptions["interval"];
  readonly reference?: CanvasCardReadOptions["reference"];
  readonly factBrush?: CanvasCardReadOptions["factBrush"];
  /** Trusted server prefetch only; never populate from a user request body. */
  readonly nowMs?: number;
  readonly scheduler?: CanvasCardReadOptions["scheduler"];
};

type ScopedViewsRequest = NonNullable<ReturnType<typeof getScopedViewsRequest>>;
type MeteredCanvasProof = {
  readonly kind:
    "exact-views" | "paired-visit" | "scoped-visit" | "exact-event";
  readonly state: ScopedViewsRequest;
};

export function preparePrivateCanvasBatchRead(
  request: Request,
  env: Env,
  input: Omit<PrivateCanvasCardHostInput, "card">,
  cards: readonly PrivateCanvasPreviewCard[],
) {
  if (!cards[0] || !input.dashboardTeamId || !input.allowScopedExplore)
    return undefined;
  const hooks = planPrivateVisitScalarBatch(
    input.config,
    cards,
    privateCanvasCardHost(request, env, { ...input, card: cards[0] }),
  );
  return hooks.size ? hooks : undefined;
}

/** Private Dashboard context must already have authenticated its dashboard
 * resource. Each concrete data source (including legacy operands) is then
 * checked again through the existing site/team authorization gates. */
export function readPrivateCanvasCardData(
  request: Request,
  env: Env,
  input: PrivateCanvasCardHostInput,
  batch?: ReturnType<typeof preparePrivateCanvasBatchRead>,
) {
  const timeGrid = privateCanvasTimeGraph(input.card);
  if (timeGrid) return readSavedTimeGrid(request, env, input, timeGrid);
  const observed =
    privateCanvasObservedHistogram(input.card) ??
    privateCanvasPageEventConversion(input.card);
  if (observed)
    return readSavedObservedHistogram(request, env, input, observed);
  const scoped =
    (input.shareScopedBudget ||
      batch ||
      (input.allowScopedExplore &&
        (privateCanvasEventSiteRanking(input.card) ||
          privateCanvasHourlyEvent(input.card)))) &&
    scopedExploreFamily(input.card);
  const state = scoped ? getScopedViewsRequest(request, env, input) : null;
  if (scoped && !state) throw new Error("inconsistent_scoped_read_context");
  const host =
    scoped && state
      ? privateCanvasCardHost(
          request,
          env,
          {
            ...input,
            scheduler: state.scheduler,
            nowMs: state.execution.capturedAtMs,
          },
          { kind: scoped === "event" ? "exact-event" : "scoped-visit", state },
        )
      : privateCanvasCardHost(request, env, input);
  const fuse = batch?.get(input.card.id);
  const resolve = host.resolveScopedExplore;
  if (!fuse || !resolve)
    return readCanvasCardData(input.config, input.card, host);
  return readCanvasCardData(input.config, input.card, {
    ...host,
    resolveScopedExplore: async (source) => {
      const scope = await resolve(source);
      return !scope
        ? null
        : { ...scope, execute: (...args) => fuse(scope, ...args) };
    },
  });
}

/** A stored time-grid intent is not a proof of input coverage. Mint evidence
 * inside this authenticated request; expose only rows and descriptive metadata. */
async function readSavedTimeGrid(
  request: Request,
  env: Env,
  input: PrivateCanvasCardHostInput,
  graph: NonNullable<ReturnType<typeof privateCanvasTimeGraph>>,
): Promise<CanvasCardRead> {
  const { query, op } = graph;
  const fail = (code: string): CanvasCardRead => ({
    cardId: input.card.id,
    status: "unavailable",
    queries: [{ queryId: query.id, status: "error", code }],
    datasets: [],
    referenceDatasets: [],
    transformIssues: [],
    queriesExecuted: 0,
    queryLimit: DASHBOARD_CARD_QUERY_LIMIT,
  });
  if (
    input.config.version !== 3 ||
    !input.allowScopedExplore ||
    !input.dashboardTeamId
  )
    return fail("capability-denied");
  if (
    input.factBrush ||
    input.reference ||
    privateCanvasObservedSelectionBlocked({}, input.config.defaults) ||
    (input.storedDefaults &&
      privateCanvasObservedSelectionBlocked({}, input.storedDefaults))
  )
    return fail("time_grid_selection_unsupported");
  const state = getScopedViewsRequest(request, env, input);
  if (!state) return fail("capability-denied");
  const host = privateCanvasCardHost(request, env, input);
  const selection =
    query.source.type === "site"
      ? { type: "sites" as const, siteIds: [query.source.siteId] }
      : query.source;
  const scope = await host.resolveScopedSubject(selection);
  if (!scope?.subject.teamId) return fail("capability-denied");
  if (!scope.subject.siteIds.length) return fail("empty_authorized_subject");
  const window = canvasGlobalWindow(input.config, {
    nowMs: state.execution.capturedAtMs,
    privateDashboard: true,
    timeRange: input.timeRange,
    interval: input.interval,
  });
  if (op.kind === "compareStoredPeriods") {
    if (input.config.version !== 3 || !op || query.source.type === "site")
      return fail("period_comparison_source_unsupported");
    // Canonical scalar input of the admitted graph, not a synthetic observation:
    // the paired reader executes the two authorized provider windows itself.
    const scalar: PrivateCanvasPreviewCard = {
      ...input.card,
      queries: [query],
      transforms: [],
      visualization: {
        mode: "preset",
        presetId: "metric",
        presetVersion: 1,
        bindings: { value: [{ datasetId: query.id, fieldId: "views" }] },
        overrides: [],
        options: {},
      },
    };
    const read = await readInternalPairedCanvasDemand(
      input.config,
      scalar,
      privateCanvasCardHost(
        request,
        env,
        {
          ...input,
          card: scalar,
          nowMs: state.execution.capturedAtMs,
          scheduler: state.scheduler,
          allowScopedExplore: true,
          reference: { mode: "previous" },
        },
        { kind: "paired-visit", state },
      ),
      true,
    );
    if (!read.ok) return fail(read.code);
    const estimate = read.periodComparison;
    if (!estimate?.ok)
      return fail(estimate?.code ?? "period_comparison_incomplete");
    const [now, prior] = read.roots;
    if (now.outcome.status !== "success" || prior.outcome.status !== "success")
      return fail("period_comparison_incomplete");
    const current = now.outcome.dataset,
      reference = prior.outcome.dataset;
    return {
      cardId: input.card.id,
      status: "ok",
      queries: [{ queryId: query.id, status: "ok", current, reference }],
      datasets: [current, { ...estimate.dataset, id: op.id }],
      referenceDatasets: [reference],
      transformIssues: [],
      queriesExecuted: read.queriesExecuted,
      queryLimit: DASHBOARD_CARD_QUERY_LIMIT,
    };
  }
  const time = createQueryTime(
    window.from,
    window.to,
    window.timeZone,
    state.execution.capturedAtMs,
  );
  const key = [
    "stored-visit-hours-v1",
    query.source.type,
    window.from,
    window.to,
    window.timeZone,
    state.execution.capturedAtMs,
  ];
  try {
    const proof = await state.scheduler.request(
      scope.identity,
      key,
      (signal) =>
        readPrivateStoredVisitHours(
          env,
          scope.subject,
          {
            context: teamQueryContext(
              scope.subject.teamId!,
              "private-dashboard",
              scope.subject.siteIds,
            ),
            authorizationFingerprint: canonicalCanvasQueryKey(scope.identity),
            time,
          },
          "stored-hours",
          { ...state.execution, signal },
          state.execution,
        ),
      request.signal,
    );
    guardEventExploreExecution(state.execution);
    const raw = proof.table;
    // Both operations reference the original immutable input; never chain a
    // certificate through a projected or previously filled set of rows.
    const node =
      op.kind === "fillTimeGaps"
        ? {
            id: "time-result",
            kind: "zeroFill" as const,
            inputs: [raw.id],
            params: { mode: "confirmed-stored-absence" as const },
          }
        : op.kind === "runningHourlyMean"
          ? {
              id: "time-result",
              kind: "cumulativeMean" as const,
              inputs: [raw.id],
              params: {
                order: "utc-ascending" as const,
                partition: "authorized-subject" as const,
                frame: "prefix" as const,
                basis: "actual-hour-buckets" as const,
                missing: "confirmed-stored-absence" as const,
              },
            }
          : {
              id: "time-result",
              kind: "resample" as const,
              inputs: [raw.id],
              params: {
                from: "hour" as const,
                to: "local-day" as const,
                mode: "sum-stored-views" as const,
              },
            };
    const current = { ...raw, id: query.id };
    const partial = (
      issue: CanvasCardRead["transformIssues"][number]["issue"],
    ): CanvasCardRead => ({
      cardId: input.card.id,
      status: "partial",
      queries: [{ queryId: query.id, status: "ok", current }],
      datasets: [current],
      referenceDatasets: [],
      queriesExecuted: 1,
      queryLimit: DASHBOARD_CARD_QUERY_LIMIT,
      transformIssues: [{ side: "current", issue }],
    });
    if (op.kind === "resampleTime" && !proof.localDaysFor(raw))
      return partial({
        code: "incomplete_data",
        path: ["transforms", 0, "inputs"],
        message:
          "Resampling requires complete local days; the original hourly observations remain available.",
      });
    const result = executeInternalScopedMetricDag(
      proof,
      [node],
      request.signal,
    );
    if (!result.ok) return partial(result.issue);
    const output = result.datasets.get(node.id);
    if (output?.kind !== "table") return fail("data-unavailable");
    return {
      cardId: input.card.id,
      status: "ok",
      queries: [{ queryId: query.id, status: "ok", current }],
      datasets: [current, { ...output, id: op.id }],
      referenceDatasets: [],
      transformIssues: [],
      queriesExecuted: 1,
      queryLimit: DASHBOARD_CARD_QUERY_LIMIT,
    };
  } catch (error) {
    if (request.signal.aborted) return fail("request-cancelled");
    if (error instanceof AnalyticsProviderDomainError) {
      const reason = error.domainError;
      return fail(
        reason.kind === "invalid-input"
          ? (reason.issues[0]?.code ?? reason.kind)
          : reason.kind,
      );
    }
    throw error;
  }
}

async function readSavedObservedHistogram(
  request: Request,
  env: Env,
  input: PrivateCanvasCardHostInput,
  query:
    | PrivateCanvasObservedQuery
    | NonNullable<ReturnType<typeof privateCanvasPageEventConversion>>,
): Promise<CanvasCardRead> {
  const fail = (code: string): CanvasCardRead => ({
    cardId: input.card.id,
    status: "unavailable",
    queries: [{ queryId: query.id, status: "error", code }],
    datasets: [],
    referenceDatasets: [],
    transformIssues: [],
    queriesExecuted: 0,
    queryLimit: DASHBOARD_CARD_QUERY_LIMIT,
  });
  if (
    input.config.version !== 3 ||
    !input.allowScopedExplore ||
    !input.dashboardTeamId
  )
    return fail("capability-denied");
  const defaults = input.config.defaults;
  if (
    input.factBrush ||
    input.reference ||
    privateCanvasObservedSelectionBlocked({}, defaults) ||
    (input.storedDefaults &&
      privateCanvasObservedSelectionBlocked({}, input.storedDefaults))
  )
    return fail(
      "eventKey" in query.definition
        ? "dashboard_conversion_incompatible"
        : "dashboard_observed_preview_incompatible",
    );
  const state = getScopedViewsRequest(request, env, input);
  if (!state) return fail("capability-denied");
  const window = canvasGlobalWindow(input.config, {
    nowMs: state.execution.capturedAtMs,
    privateDashboard: true,
    interval: input.interval,
    timeRange: input.timeRange,
  });
  const timeRange = {
    kind: "absolute" as const,
    from: new Date(window.from).toISOString(),
    to: new Date(window.to).toISOString(),
    timeZone: window.timeZone,
  };
  try {
    let current: DatasetTable;
    if ("eventKey" in query.definition) {
      const target = scopedExploreEventTarget(query.definition.eventKey);
      if (!target) return fail("invalid_event_key");
      const grant = await resolvePrivateReportSource(
        request,
        env,
        input.session,
        input.dashboardTeamId,
        { source: query.source, timeRange },
        state,
      );
      if (!grant) return fail("capability-denied");
      const { subject, authority, time, teamId } = grant;
      const key = semanticSubjectAuthorizationKey(subject, authority.policy, [
        "page-event-conversion",
        input.session.userId,
        input.session.credentialVersion ?? null,
        input.session.systemRole,
        teamId,
      ]);
      const summary = await state.scheduler.request(
        key,
        [
          "visitor.page_event_conversion",
          query.definition.eventKey,
          window.from,
          window.to,
          window.timeZone,
        ],
        (signal) =>
          preparePrivateCanvasPageEventConversion(
            env,
            subject,
            authority,
            time,
            state.execution,
            target,
            { ...state.execution, signal },
          ).execute(),
        request.signal,
      );
      const {
        status,
        eventCount,
        observedPageVisitors,
        convertedPageVisitors,
        conversionRate,
        countsPrecision,
        ratePrecision,
      } = summary;
      current = {
        id: query.id,
        kind: "table",
        columns: pageEventConversionColumns(),
        rows:
          status === "empty-subject"
            ? []
            : [
                {
                  key: [],
                  values: {
                    eventCount: datasetValue(eventCount),
                    observedPageVisitors: datasetValue(observedPageVisitors),
                    convertedPageVisitors: datasetValue(convertedPageVisitors),
                    conversionRate: datasetValue(conversionRate),
                  },
                },
              ],
        metadata: {
          factSource: "fixed",
          precision: ratePrecision === "binary64" ? "approximate" : "exact",
          completeness: "complete",
          provenance: "raw",
          grain: "report",
          window: {
            fromMs: window.from,
            toMs: window.to,
            timeZone: window.timeZone,
          },
          provider: {
            basis: "page-event-site-local-intersection",
            facts: ["visit", "event"],
            status,
            eventKey: query.definition.eventKey,
            countsPrecision,
            ratePrecision,
          },
        },
      };
    } else {
      const result = await readPrivateCanvasObservedPreview(
        request,
        env,
        input.session,
        input.dashboardTeamId,
        {
          source: query.source,
          capability: query.definition.capability,
          timeRange,
        },
        state,
      );
      if (!result) return fail("capability-denied");
      const grain = query.definition.source,
        summary = result.result;
      const field = OBSERVED_FIXED_BAND_RECIPES[grain].fieldId;
      current = {
        id: query.id,
        kind: "table",
        columns: observedFixedBandColumns(grain, field),
        rows: observedFixedBandRows(grain, summary.buckets, field),
        metadata: {
          factSource: "visit",
          precision: "exact",
          completeness: "complete",
          provenance: "raw",
          grain: "fixed-" + grain + "-band",
          window: {
            fromMs: window.from,
            toMs: window.to,
            timeZone: window.timeZone,
          },
          provider: {
            basis: "report-only",
            status: summary.status,
            ...(summary.status === "empty" ? { reason: summary.reason } : {}),
          },
        },
      };
    }
    return {
      cardId: input.card.id,
      status: "ok",
      queries: [{ queryId: query.id, status: "ok", current }],
      datasets: [current],
      referenceDatasets: [],
      transformIssues: [],
      queriesExecuted: 1,
      queryLimit: DASHBOARD_CARD_QUERY_LIMIT,
    };
  } catch (error) {
    if (request.signal.aborted) return fail("request-cancelled");
    if (
      error instanceof AnalyticsProviderDomainError &&
      error.domainError.kind === "invalid-input" &&
      error.domainError.issues.some((i) => i.code === "unknown_event_target")
    )
      return fail("unknown_event_target");
    if (error instanceof AnalyticsProviderDomainError)
      return fail(error.domainError.kind);
    throw error;
  }
}

function scopedExploreFamily(card: PrivateCanvasPreviewCard) {
  const leaf = card.queries.find(
    (q) => q.kind === "explore" && q.source.type !== "site",
  );
  return leaf?.kind === "explore" ? leaf.definition.source : undefined;
}

/** Internal proof entry only, with the same authenticated private host
 * prerequisite as the full-card reader. No request field supplies the roots. */
export async function readPrivateCanvasDemandProof(
  request: Request,
  env: Env,
  input: Omit<PrivateCanvasCardHostInput, "card" | "allowScopedExplore"> & {
    readonly card: DashboardCardV2;
  },
  roots: readonly ColumnRef[],
): Promise<InternalCanvasDemandRead> {
  const compiled = compileInternalCanvasDemand(input.card, roots);
  if (!compiled.ok) return compiled;
  if (compiled.plan.nativeScalar && input.dashboardTeamId === null)
    return {
      ok: false,
      issue: {
        code: "unsupported_shape",
        path: ["queries"],
        message: "Demanded Align requires a private team dashboard",
      },
    };
  return readInternalDemandedCanvasCard(
    input.config,
    compiled.plan,
    privateCanvasCardHost(request, env, {
      ...input,
      card: compiled.plan.card,
      allowScopedExplore: false,
    }),
  );
}

// This internal demand surface still reads one selected comparison pair.
// Its D1 reservation now belongs to the shared request meter; other admitted
// card shapes can use the remaining statements.
const requestedCanvasPairs = new WeakSet<Request>();

/** Internal proof only. Same precondition as the ordinary private reader:
 * the host has already authenticated the dashboard and its stored configuration.
 * Only its single selected original card can be read, not an authored pair. */
export async function readPrivateCanvasPairedDemandProof(
  request: Request,
  env: Env,
  input: Omit<
    PrivateCanvasCardHostInput,
    "card" | "config" | "allowScopedExplore"
  > & {
    readonly config: PrivateScopedDashboardConfig;
    readonly cardId: string;
    readonly includePeriodComparison?: true;
  },
): Promise<InternalCanvasPairedDemandRead> {
  const parsed = privateScopedDashboardConfigSchema.safeParse(input.config);
  if (!parsed.success || input.dashboardTeamId === null)
    return { ok: false, code: "demand_pair_unavailable" };
  const config = parsed.data;
  const card = config.cards.find(({ id }) => id === input.cardId);
  if (!card) return { ok: false, code: "demand_pair_unavailable" };
  if (requestedCanvasPairs.has(request))
    return { ok: false, code: "demand_pair_request_limit" };
  const state = getScopedViewsRequest(request, env, input);
  if (!state) return { ok: false, code: "demand_pair_unavailable" };
  requestedCanvasPairs.add(request);
  return readInternalPairedCanvasDemand(
    config,
    card,
    privateCanvasCardHost(
      request,
      env,
      {
        ...input,
        config,
        card,
        nowMs: state.execution.capturedAtMs,
        scheduler: state.scheduler,
        allowScopedExplore: true,
      },
      { kind: "paired-visit", state },
    ),
    input.includePeriodComparison,
  );
}

const visitFusionSchedulers = new WeakMap<
  Request,
  ReturnType<typeof createCanvasRequestScheduler>
>();

/** Experimental closed L2 proof; only already authenticated/stored cards,
 * no product route, request JSON toggle, or alternate authorization. */
export async function readPrivateCanvasFusedVisitMetricDemandProof(
  request: Request,
  env: Env,
  input: Omit<
    PrivateCanvasCardHostInput,
    "card" | "config" | "allowScopedExplore"
  > & {
    readonly config: PrivateScopedDashboardConfig;
    readonly cardIds: readonly string[];
  },
): Promise<InternalFusedVisitMetricRead> {
  const parsed = privateScopedDashboardConfigSchema.safeParse(input.config);
  const rejected = { ok: false, code: "visit_fusion_incompatible" } as const;
  if (
    !parsed.success ||
    input.dashboardTeamId === null ||
    input.cardIds.length !== 3
  )
    return rejected;
  const config = parsed.data;
  const cards = [];
  for (const id of input.cardIds) {
    const card = config.cards.find((candidate) => candidate.id === id);
    if (!card) return rejected;
    cards.push(card);
  }
  let scheduler = visitFusionSchedulers.get(request);
  if (!scheduler) {
    scheduler = createCanvasRequestScheduler({ retainSettled: true });
    visitFusionSchedulers.set(request, scheduler);
  }
  return readInternalFusedVisitMetricDemand(
    config,
    cards,
    privateCanvasCardHost(request, env, {
      ...input,
      config,
      card: cards[0]!,
      allowScopedExplore: true,
      scheduler,
    }),
  );
}

const alignmentRequests = new WeakMap<
  Request,
  {
    readonly env: Env;
    readonly execution: {
      readonly signal: AbortSignal;
      readonly capturedAtMs: number;
      readonly deadlineMs: number;
    };
    readonly scheduler: CanvasRequestScheduler;
  }
>();

function getScopedViewsRequest(
  request: Request,
  env: Env,
  input: Pick<PrivateCanvasCardHostInput, "nowMs" | "scheduler">,
) {
  let state = alignmentRequests.get(request);
  if (!state) {
    state = {
      env,
      execution: {
        signal: request.signal,
        capturedAtMs: input.nowMs ?? appNow(),
        deadlineMs: Date.now() + EVENT_EXPLORE_DEADLINE_MS,
      },
      scheduler:
        input.scheduler ??
        createCanvasRequestScheduler({ retainSettled: true }),
    };
    alignmentRequests.set(request, state);
  }
  return env === state.env &&
    (!input.scheduler || input.scheduler === state.scheduler) &&
    (input.nowMs === undefined || input.nowMs === state.execution.capturedAtMs)
    ? state
    : null;
}

function scopedViewsOperation(time: QueryTime) {
  return [
    "private-current-visit-views-v1",
    "raw",
    "exact",
    time.range,
    time.reportingTimeZone,
    time.capturedAtMs,
  ] as const;
}

type MeteredCardProofInput = Omit<
  PrivateCanvasCardHostInput,
  "card" | "config" | "allowScopedExplore" | "ownerDraftNativeReads"
> & {
  readonly config: PrivateScopedDashboardConfig;
  readonly cardId: string;
};

/** Internal proof of the ordinary saved-card reader on the shared raw
 * meter. No request field selects these execution modes. */
export function readPrivateCanvasMeteredVisitViewsProof(
  request: Request,
  env: Env,
  input: MeteredCardProofInput,
) {
  return readMeteredCardProof(request, env, input, true);
}

export function readPrivateCanvasMeteredScopedCard(
  request: Request,
  env: Env,
  input: MeteredCardProofInput,
) {
  return readMeteredCardProof(request, env, input);
}

async function readMeteredCardProof(
  request: Request,
  env: Env,
  input: MeteredCardProofInput,
  exactViewsOnly = false,
) {
  const parsed = privateScopedDashboardConfigSchema.safeParse(input.config);
  if (!parsed.success || !input.dashboardTeamId) return null;
  const config = parsed.data;
  const card = config.cards.find(({ id }) => id === input.cardId);
  if (!card) return null;
  const scoped = scopedExploreFamily(card);
  if (scoped !== "visit" && scoped !== "event") return null;

  // The stored schema admits a scoped Event only as a single direct count.
  // Scoped Visits can share a card with site/fixed leaves; the latter keep
  // their original executors, independent of query order.
  const kind =
    !input.factBrush && privateCanvasIndependentVisitMetric(card) === "views"
      ? "exact-views"
      : scoped === "event"
        ? "exact-event"
        : "scoped-visit";
  if (
    (exactViewsOnly && kind !== "exact-views") ||
    (kind === "exact-event" && input.factBrush)
  )
    return null;
  const state = getScopedViewsRequest(request, env, input);
  if (!state) return null;
  const host = privateCanvasCardHost(
    request,
    env,
    {
      ...input,
      config,
      card,
      nowMs: state.execution.capturedAtMs,
      scheduler: state.scheduler,
      allowScopedExplore: true,
    },
    { kind, state },
  );
  return readCanvasCardData(config, card, host);
}

/** Internal staged read only. The caller must already have the authenticated
 * owner's stored V3 config, as for the other private Canvas proofs. Never
 * publish half an alignment, or mistake an unavailable input for zero. */
export async function readPrivateCanvasVisitAlignmentProof(
  request: Request,
  env: Env,
  input: Omit<
    PrivateCanvasCardHostInput,
    "card" | "config" | "allowScopedExplore"
  > & {
    readonly config: PrivateScopedDashboardConfig;
    readonly cardId: string;
  },
) {
  const parsed = privateScopedDashboardConfigSchema.safeParse(input.config);
  const card = parsed.success
    ? parsed.data.cards.find(({ id }) => id === input.cardId)
    : undefined;
  if (
    !parsed.success ||
    !card ||
    !input.dashboardTeamId ||
    input.reference ||
    input.factBrush
  )
    return { ok: false, code: "scoped_alignment_unavailable" } as const;
  const state = getScopedViewsRequest(request, env, input);
  if (!state)
    return { ok: false, code: "scoped_alignment_unavailable" } as const;
  const { execution, scheduler } = state;
  const config = parsed.data;
  const host = privateCanvasCardHost(request, env, {
    ...input,
    config,
    card,
    nowMs: execution.capturedAtMs,
    scheduler,
  });
  try {
    guardEventExploreExecution(execution);
    const compiled = compilePrivateCanvasAlignmentWindow(config, card, host);
    if (!compiled.ok) return compiled;
    const { plan } = compiled;
    const { fromMs, toMs, timeZone } = plan.window;
    const time = createQueryTime(fromMs, toMs, timeZone, host.nowMs);
    const timeRange = {
      kind: "absolute" as const,
      from: new Date(fromMs).toISOString(),
      to: new Date(toMs).toISOString(),
      timeZone: time.reportingTimeZone,
    };
    async function resolve(query: PrivateCanvasQuery) {
      if (
        query.kind !== "explore" ||
        query.source.type === "site" ||
        query.definition.source !== "visit"
      )
        return null;
      const scoped = await host.resolveScopedSubject(query.source);
      guardEventExploreExecution(execution);
      const teamId = scoped?.subject.teamId;
      if (
        !scoped ||
        teamId !== input.dashboardTeamId ||
        !scoped.subject.siteIds.length
      )
        return null;
      const definition = query.definition;
      // Field aliases belong to the graph, not to the physical raw read.
      const physicalId = "views";
      const scalar: VisitExploreQuery = {
        ...definition,
        measures: [{ id: physicalId, operation: "metric", metric: "views" }],
        grain: "visit",
        context: teamQueryContext(
          teamId,
          "private-dashboard",
          scoped.subject.siteIds,
        ),
        scopePreference: "auto",
        filters: EMPTY_FILTER_DOCUMENT,
        time,
      };
      // Use the ordinary Explore planner for both the physical input and the
      // public provenance. An empty filter still resolves the auto scope.
      const prepared = prepareScopedQuery("explore", scalar);
      const operation = scopedViewsOperation(time);
      return {
        id: query.id,
        physicalId,
        key: canonicalCanvasQueryKey([scoped.identity, operation]),
        operation,
        subject: scoped.subject,
        identity: scoped.identity,
        query: prepared,
        selection: { ...definition, timeRange },
      };
    }
    const [left, right] = await Promise.all(plan.card.queries.map(resolve));
    if (!left || !right)
      return { ok: false, code: "capability-denied" } as const;
    const pair = preparePrivateVisitAlignment(env, [left, right], execution);
    async function read(
      leaf: NonNullable<Awaited<ReturnType<typeof resolve>>>,
      index: 0 | 1,
    ) {
      const result = await scheduler.request(
        leaf.identity,
        leaf.operation,
        async (signal) => pair.read(index, { signal }),
        execution.signal,
      );
      const data = result.value;
      const [column] = data.columns;
      const [row] = data.rows;
      const value = row?.measures[leaf.physicalId];
      if (
        result.source !== "raw" ||
        data.comparison ||
        data.pagination.hasMore ||
        data.pagination.nextCursor ||
        !column ||
        !row ||
        typeof value !== "number"
      )
        throw new AnalyticsProviderDomainError({
          kind: "data-unavailable",
          retryable: false,
        });
      const id = leaf.selection.measures[0]!.id;
      return adaptExploreDatasets(
        leaf.id,
        leaf.selection,
        {
          ...data,
          columns: [{ ...column, id }],
          rows: [{ ...row, measures: { [id]: value } }],
        },
        {
          source: "raw",
          time,
          approximateVisitors: false,
          ...(leaf.query.scopePlan
            ? {
                filterScope: {
                  requested: leaf.query.scopePreference ?? "auto",
                  resolved: leaf.query.scopePlan.scope,
                },
              }
            : {}),
        },
      ).current;
    }
    // Settle both request subscriptions before combining rows. Cancellation
    // guards stop additional fact statements; an in-flight D1 call may still
    // finish but cannot enter this result or reset the request budget.
    const results = await Promise.allSettled([read(left, 0), read(right, 1)]);
    const datasets = results.map((result) => {
      if (result.status === "rejected") throw result.reason;
      return result.value;
    });
    guardEventExploreExecution(execution);
    const transformed = executeCanvasTransforms(
      datasets,
      plan.card.transforms,
      execution.signal,
    );
    if (!transformed.ok) return transformed;
    const output = transformed.datasets.get(plan.roots[0].datasetId);
    if (
      output?.kind !== "table" ||
      output.rows.length !== 1 ||
      output.rows[0]?.key.length
    )
      return { ok: false, code: "data-unavailable" } as const;
    const published = [...transformed.datasets.values()];
    if (plan.roots.length === 1) {
      const cell = output.rows[0]?.values[plan.roots[0].fieldId];
      if (
        transformed.issues.length ||
        output.metadata.completeness !== "complete" ||
        output.metadata.precision !== "exact" ||
        cell?.kind !== "value" ||
        typeof cell.value !== "number" ||
        !Number.isSafeInteger(cell.value)
      )
        return { ok: false, code: "data-unavailable" } as const;
      // A displayed difference is one signed scalar, not a population total.
      published[published.indexOf(output)] =
        withoutScopedDifferenceTotals(output);
    }
    return {
      ok: true,
      window: plan.window,
      roots: plan.roots,
      queriesAdmitted: pair.queriesAdmitted,
      plannedFactStatements: pair.plannedFactStatements,
      datasets: published,
    } as const;
  } catch (error) {
    if (request.signal.aborted)
      return { ok: false, code: "request-cancelled" } as const;
    if (error instanceof AnalyticsProviderDomainError)
      return { ok: false, code: error.domainError.kind } as const;
    throw error;
  }
}

function privateCanvasCardHost(
  request: Request,
  env: Env,
  input: PrivateCanvasCardHostInput,
  metered?: MeteredCanvasProof,
): CanvasCardReadOptions & {
  readonly resolveScopedSubject: (
    source: CanvasScopedExploreSource,
  ) => Promise<{
    readonly subject: SemanticSubjectDomain;
    readonly identity: readonly unknown[];
  } | null>;
} {
  const { session, dashboardTeamId, timeRange } = input;
  const scopedViews =
    metered?.kind === "exact-views" ? metered.state : undefined;
  const visitRequest =
    metered?.kind === "paired-visit" || metered?.kind === "scoped-visit"
      ? metered.state.execution
      : undefined;
  const eventRequest =
    metered?.kind === "exact-event" ? metered.state.execution : undefined;
  const nowMs = input.nowMs ?? appNow();
  // Sibling cards and their reference reads must use the same actual site
  // membership. This cache is enabled only on the authenticated request.
  enableRequestReadCache(request);
  const audience = "private-dashboard";
  const policy = queryPolicyForAudience(audience);
  const authority = [
    "private-canvas-v1",
    session.userId,
    session.credentialVersion ?? null,
    session.systemRole,
    dashboardTeamId,
  ];
  const memo = <T>(key: readonly unknown[], read: () => Promise<T>) =>
    memoizeRequestRead(request, JSON.stringify([...authority, ...key]), read);
  const dashboardTenant = dashboardTeamId as TeamId | null;

  function readSite(siteId: string) {
    return memo(["site", siteId], async () => {
      const url = new URL(request.url);
      url.searchParams.set("siteId", siteId);
      const site = await resolvePrivateSiteForSession(
        request,
        env,
        url,
        session,
      );
      if (site instanceof Response || site.id !== siteId) return null;
      if (
        dashboardTeamId &&
        !(await assertSitesBelongToTeam(env, dashboardTeamId, [siteId]))
      )
        return null;
      return {
        id: site.id,
        canManage: site.canManage ?? false,
      };
    });
  }

  function readTeam(teamId: string) {
    return memo(["team", teamId], async () => {
      if (dashboardTeamId !== null && dashboardTeamId !== teamId) return null;
      const scope = await resolveTeamDashboardScope({
        request,
        env,
        session,
        teamId,
      });
      if (scope instanceof Response || scope.teamId !== teamId) return null;
      const { allowedSiteIds } = scope;
      const actualSiteIds =
        allowedSiteIds?.length === 0
          ? []
          : await createEdgeTeamAnalyticsRuntime({
              env,
              teamId,
              allowedSiteIds,
            }).readAuthorizedSiteIds();
      const subject = createSemanticSubjectDomain({
        origin: "team",
        teamId: teamId as TeamId,
        siteIds: actualSiteIds as readonly SiteId[],
      });
      return {
        teamId,
        subject,
        identity: semanticSubjectAuthorizationKey(subject, policy, [
          ...authority,
          allowedSiteIds === undefined ? "whole-team" : "restricted-team",
        ]),
      };
    });
  }

  function siteAuthority(
    site: NonNullable<Awaited<ReturnType<typeof readSite>>>,
  ) {
    const subject = createSemanticSubjectDomain({
      origin: "site",
      siteIds: [site.id as SiteId],
      ...(dashboardTenant ? { teamId: dashboardTenant } : {}),
    });
    return semanticSubjectAuthorizationKey(subject, policy, [
      ...authority,
      site.canManage,
    ]);
  }

  function readSiteSet(siteIds: readonly string[]) {
    const subject = createSemanticSubjectDomain({
      origin: "sites",
      siteIds: siteIds as readonly SiteId[],
      ...(dashboardTenant ? { teamId: dashboardTenant } : {}),
    });
    return memo(["sites", subject.siteIds], async () => {
      const permissions = [];
      for (const siteId of subject.siteIds) {
        request.signal.throwIfAborted();
        const site = await readSite(siteId);
        if (!site) return null;
        permissions.push([site.id, site.canManage] as const);
      }
      return {
        subject,
        identity: semanticSubjectAuthorizationKey(subject, policy, [
          ...authority,
          permissions,
        ]),
      };
    });
  }

  const authorizeSiteSet: CanvasCardReadOptions["authorizeSiteSet"] = async (
    siteIds,
  ) => (await readSiteSet(siteIds))?.identity ?? null;

  const resolveRawFixedViews: CanvasCardReadOptions["resolveRawFixedViews"] =
    dashboardTenant
      ? async ({ siteIds, timeRange, scopePreference }, signal) => {
          const scoped = await readSiteSet(siteIds);
          if (!scoped) throw new Error("capability-denied");
          const { subject } = scoped;
          signal?.throwIfAborted();
          const planned = await memo(
            [
              "raw-fixed-views-admission",
              scoped.identity,
              timeRange,
              scopePreference,
              nowMs,
            ],
            () =>
              planD1PrivateRawFixedViews(
                { env },
                {
                  snapshot: subject,
                  context: teamQueryContext(
                    dashboardTenant,
                    audience,
                    subject.siteIds,
                  ),
                  time: createQueryTime(
                    Date.parse(timeRange.from),
                    Date.parse(timeRange.to),
                    timeRange.timeZone,
                    nowMs,
                  ),
                  scopePreference,
                },
                request.signal,
              ),
          );
          signal?.throwIfAborted();
          return planned;
        }
      : undefined;
  const authorize: CanvasCardReadOptions["authorize"] = async (intent) => {
    if (intent.kind === "explore" || intent.input.subject.type === "site") {
      const siteId =
        intent.kind === "explore" ? intent.siteId : intent.input.subject.id;
      const site = await readSite(siteId);
      return site ? siteAuthority(site) : null;
    }
    // Only legacy team-level traffic reports are valid fixed team sources.
    if (!["overview", "timeseries", "team_sites"].includes(intent.input.type))
      return null;
    return (await readTeam(intent.input.subject.id))?.identity ?? null;
  };
  const executeExplore = canvasExploreExecutor(async (siteId) => {
    const site = await readSite(siteId);
    return site
      ? {
          context: siteQueryContext(site.id, audience),
          identity: [...authority, "site", site.id, site.canManage],
          executor: createEdgeSiteAnalyticsRuntime({ env, siteId: site.id }),
          secrets: env,
        }
      : null;
  }, nowMs);

  async function resolveScopedSubject(source: CanvasScopedExploreSource) {
    if (source.type === "team") return readTeam(source.teamId);
    if (dashboardTenant) return readSiteSet(source.siteIds);
    // A personal dashboard has no tenant of its own. The set must resolve to
    // one team this viewer can read; sites of two teams are never joined.
    const teamId = await memo(
      ["site-set-team", [...source.siteIds].sort()],
      () => readSiteSetTeam(env, source.siteIds),
    );
    const team = teamId ? await readTeam(teamId) : null;
    if (!team) return null;
    const requested = new Set<string>(source.siteIds);
    const siteIds = team.subject.siteIds.filter((id) => requested.has(id));
    if (siteIds.length !== requested.size) return null;
    const subject = createSemanticSubjectDomain({
      origin: "sites",
      teamId: teamId as TeamId,
      siteIds,
    });
    return {
      subject,
      identity: semanticSubjectAuthorizationKey(subject, policy, [
        ...team.identity,
        "personal-site-set",
      ]),
    };
  }

  const resolveScopedExplore = input.allowScopedExplore
    ? canvasScopedExploreResolver(async (source) => {
        const rank = Boolean(privateCanvasEventSiteRanking(input.card));
        const hourly = Boolean(privateCanvasHourlyEvent(input.card));
        // Resolve all explicit sites against one authenticated membership snapshot;
        // do not issue N per-site ACL or fact queries, or silently shrink a selection.
        const scoped =
          (rank || hourly) && source.type === "sites" && dashboardTenant
            ? await (async () => {
                const team = await readTeam(dashboardTenant);
                if (!team) return null;
                const requested = new Set<string>(source.siteIds);
                const siteIds = team.subject.siteIds.filter((id) =>
                  requested.has(id),
                );
                if (siteIds.length !== source.siteIds.length) return null;
                const subject = createSemanticSubjectDomain({
                  origin: "sites",
                  teamId: dashboardTenant,
                  siteIds,
                });
                return {
                  subject,
                  identity: semanticSubjectAuthorizationKey(subject, policy, [
                    ...team.identity,
                    hourly
                      ? "explicit-event-hour-sites"
                      : "explicit-ranked-sites",
                  ]),
                };
              })()
            : await resolveScopedSubject(source);
        const teamId = scoped?.subject.teamId;
        if (!scoped || !teamId) return null;
        const { siteIds } = scoped.subject;
        return {
          snapshot: scoped.subject,
          context: teamQueryContext(teamId, audience, siteIds),
          identity: scoped.identity,
          ...(rank && eventRequest
            ? {
                rank: createD1PrivateEventSiteRankingAdapter({
                  env,
                  privateSharedEventRequest: eventRequest,
                }),
              }
            : {}),
          executor: scopedViews
            ? createD1TeamQueryRuntime({
                env,
                privateCurrentVisitViews: async (query, subscriber) => {
                  guardEventExploreExecution(subscriber);
                  const key = canonicalCanvasQueryKey([
                    scoped.identity,
                    scopedViewsOperation(query.time),
                  ]);
                  // The normal card owns its scheduler slot already. Join
                  // the D1 permit directly instead of re-entering that queue.
                  const plan = preparePrivateVisitAlignment(
                    env,
                    [{ key, subject: scoped.subject, query }],
                    scopedViews.execution,
                  );
                  return plan.read(0, subscriber);
                },
              })
            : visitRequest || eventRequest
              ? createD1TeamQueryRuntime({
                  env,
                  privateSharedVisitRequest: visitRequest,
                  privateSharedEventRequest: eventRequest,
                })
              : createEdgeTeamAnalyticsRuntime({
                  env,
                  teamId,
                  allowedSiteIds: siteIds,
                }),
          secrets: env,
          ...(scopedViews || eventRequest
            ? {}
            : {
                executePair: (run) =>
                  executeD1PrivateVisitPair(
                    { env, privateSharedVisitRequest: visitRequest },
                    run,
                  ),
              }),
        };
      }, nowMs)
    : undefined;

  async function executeFixed(query: DashboardQueryInput, signal: AbortSignal) {
    const site =
      query.subject.type === "site" ? await readSite(query.subject.id) : null;
    const team =
      query.subject.type === "team" ? await readTeam(query.subject.id) : null;
    if (!site && !team) throw new Error("capability-denied");
    const time = createQueryTime(
      Date.parse(query.timeRange.from),
      Date.parse(query.timeRange.to),
      query.timeRange.timeZone,
      nowMs,
    );
    const filters = parseBindingFilter(query.filter?.expression ?? "");
    if (!filters) throw new Error("invalid_filter");
    const scopePreference = query.scope ?? "auto";
    const params = query.params ?? {};
    const execution = { signal, capturedAtMs: nowMs };
    if (team) {
      const { teamId } = team;
      const allowedSiteIds = team.subject.siteIds;
      const context = teamQueryContext(teamId, audience, allowedSiteIds);
      const runtime = createEdgeTeamAnalyticsRuntime({
        env,
        teamId,
        allowedSiteIds,
      });
      const base = {
        context,
        time,
        filters,
        scopePreference,
        teamId,
        allowedSiteIds,
      };
      if (query.type === "overview")
        return unwrap(await runtime.execute("overview", base, execution));
      if (query.type === "team_sites") {
        const limit = categoryLimit.parse(params.limit);
        return unwrap(
          await runtime.execute(
            "team-sites",
            { ...base, page: { limit } },
            execution,
          ),
        );
      }
      if (query.type === "timeseries")
        return unwrap(
          await runtime.execute(
            "trend",
            { ...base, interval: interval.parse(params.interval) },
            execution,
          ),
        );
      throw new Error("capability-denied");
    }
    if (!site) throw new Error("capability-denied");
    const siteId = site.id;
    const context = siteQueryContext(siteId, audience);
    const runtime = createEdgeSiteAnalyticsRuntime({ env, siteId });
    const base = { context, time, filters, scopePreference };
    switch (query.type) {
      case "team_sites":
        throw new Error("capability-denied");
      case "overview":
        return unwrap(await runtime.execute("overview", base, execution));
      case "timeseries":
        return unwrap(
          await runtime.execute(
            "trend",
            { ...base, interval: interval.parse(params.interval) },
            execution,
          ),
        );
      case "goal_summary":
        return unwrap(
          await runtime.execute(
            "goal-summary",
            { ...base, goalId: resourceId.parse(params.goalId) },
            execution,
          ),
        );
      case "goal_timeseries":
        return unwrap(
          await runtime.execute(
            "goal-timeseries",
            {
              ...base,
              goalId: resourceId.parse(params.goalId),
              interval: interval.parse(params.interval),
            },
            execution,
          ),
        );
      case "funnel":
        return unwrap(
          await runtime.execute(
            "funnel-analysis",
            {
              ...base,
              funnelId: resourceId.parse(params.funnelId),
            },
            execution,
          ),
        );
      case "events": {
        const result = unwrap(
          await runtime.execute(
            "event-summary",
            {
              ...base,
              siteId,
              includeContext: false,
              includeBreakdowns: false,
            },
            execution,
          ),
        );
        return { ...result, data: result.data.summary };
      }
      case "event_trend":
        return unwrap(
          await runtime.execute(
            "event-trend",
            { ...base, siteId, interval: interval.parse(params.interval) },
            execution,
          ),
        );
      case "event_types":
        return unwrap(
          await runtime.execute(
            "event-types",
            { ...base, siteId, limit: categoryLimit.parse(params.limit) },
            execution,
          ),
        );
      case "realtime": {
        if (params.includeOnlineTrend === true) {
          const timeZone = query.timeRange.timeZone;
          const snapshot = await runtime.execute(
            "realtime",
            {
              ...base,
              siteId,
              mode: "snapshot",
              time: createQueryTime(
                Math.max(0, nowMs - REALTIME_ONLINE_TREND_LOOKBACK_MS),
                nowMs,
                timeZone,
                nowMs,
              ),
              limit: ONLINE_TREND_SNAPSHOT_LIMIT,
            },
            execution,
          );
          signal.throwIfAborted();
          if (snapshot.ok && "events" in snapshot.data) {
            const { activeNow, events } = snapshot.data;
            return {
              ...snapshot,
              data: {
                activeNow,
                asOf: nowMs,
                realtimeOnlineTrend: {
                  timeZone,
                  points: projectRealtimeOnlineTrend(
                    events,
                    nowMs,
                    activeNow,
                    ONLINE_TREND_SNAPSHOT_LIMIT,
                  ),
                },
              },
            };
          }
        }
        const result = unwrap(
          await runtime.execute(
            "realtime",
            { ...base, siteId, mode: "active-visitors" },
            execution,
          ),
        );
        if (!("activeNow" in result.data))
          throw new Error("invalid_realtime_result");
        return {
          ...result,
          data: { activeNow: result.data.activeNow, asOf: nowMs },
        };
      }
      case "performance":
        return unwrap(
          await runtime.execute(
            "performance",
            params.mode === "timeseries"
              ? {
                  ...base,
                  mode: "timeseries",
                  interval: interval.parse(params.interval ?? "day"),
                }
              : { ...base, mode: "summary" },
            execution,
          ),
        );
      case "retention":
        return unwrap(
          await runtime.execute(
            "retention",
            {
              ...base,
              granularity: z.enum(["day", "week"]).parse(params.granularity),
              startEvent: retentionEventKey(params.startEvent),
              returnEvent: retentionEventKey(params.returnEvent),
            },
            execution,
          ),
        );
      case "breakdown": {
        const limit = categoryLimit.parse(params.limit);
        if (params.dashboardCategory === true) {
          const tab = params.dimension;
          if (!isCategoryDimension(tab)) throw new Error("capability-denied");
          const query = {
            ...base,
            mode: "overview-tab" as const,
            limit,
            sort: categorySort.parse(params.sort),
            direction: "desc" as const,
            includeTotalViews: params.includeTotalViews === true,
          };
          // The original private event-name table is a two-window report even
          // when chips only show current counts. Preserve its union/ranking
          // rather than substituting the event inventory endpoint.
          const comparison =
            tab === "event.name"
              ? {
                  current: { time, filters },
                  reference: {
                    time: {
                      ...time,
                      range: previousComparableRange(time.range),
                    },
                    filters,
                  },
                  metric: "views" as const,
                  sortBy: "current" as const,
                  direction: "desc" as const,
                }
              : undefined;
          const result =
            tab === "source.channel"
              ? unwrap(
                  await runtime.execute(
                    "channels",
                    { ...query, tab },
                    execution,
                  ),
                )
              : unwrap(
                  await runtime.execute(
                    "dimension",
                    {
                      ...query,
                      tab,
                      ...(comparison
                        ? {
                            comparison,
                            current: comparison.current,
                            reference: comparison.reference,
                          }
                        : {}),
                    },
                    execution,
                  ),
                );
          if (!("data" in result.data))
            throw new Error("invalid_category_result");
          return { ...result.data, meta: result.meta };
        }
        return unwrap(
          await runtime.execute(
            "dimension",
            {
              ...base,
              mode: "breakdown",
              dimension: resourceId.parse(params.dimension),
              limit,
              page: { limit },
            },
            execution,
          ),
        );
      }
    }
  }

  return {
    nowMs,
    privateDashboard: true,
    ownerDraftNativeReads: input.ownerDraftNativeReads,
    visibleOnly: input.visibleOnly,
    scheduler: input.scheduler,
    timeRange,
    interval: input.interval,
    reference: input.reference,
    factBrush: input.factBrush,
    authorize,
    authorizeSiteSet,
    resolveScopedSubject,
    ...(resolveRawFixedViews ? { resolveRawFixedViews } : {}),
    executeFixed,
    executeExplore,
    ...(resolveScopedExplore ? { resolveScopedExplore } : {}),
    signal: request.signal,
  };
}

/** Retention start/return events travel as event keys; anything else is ignored. */
function retentionEventKey(value: unknown): string | undefined {
  return typeof value === "string" && parseEventKey(value) ? value : undefined;
}
