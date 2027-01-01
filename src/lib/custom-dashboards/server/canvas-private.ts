import { type ColumnRef } from "@/lib/analytics/dataset";
import { type DashboardCardV2 } from "@/lib/custom-dashboards/contract/config-v2";
import { compileInternalCanvasDemand } from "@/lib/custom-dashboards/query/canvas-card-schema";
import { planD1PrivateRawFixedViews } from "@/lib/edge/analytics/composition/d1/create-team-runtime";
import {
  createEdgeSiteAnalyticsRuntime,
  createEdgeTeamAnalyticsRuntime,
} from "@/lib/edge/analytics/composition/edge-runtime";
import { resolveTeamDashboardScope } from "@/lib/edge/analytics/composition/ssr-query-runtime";
import {
  createQueryTime,
  queryPolicyForAudience,
  type SiteId,
  siteQueryContext,
  type TeamId,
  teamQueryContext,
} from "@/lib/edge/analytics/contract";
import {
  createSemanticSubjectDomain,
  semanticSubjectAuthorizationKey,
} from "@/lib/edge/analytics/engine/semantic/subject";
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

import { executeCanvasFixed, mergeCanvasFixed } from "./canvas-fixed";
import {
  canvasExploreExecutor,
  type CanvasProjectPolicy,
  canvasScopedExploreResolver,
  type CanvasScopedExploreSource,
  restrictCanvasProjectQueries,
} from "./canvas-host";
import {
  type CanvasCardReadOptions,
  type CanvasReadableConfig,
  type DashboardQueryInput,
  type InternalCanvasDemandRead,
  readCanvasCardData,
  readInternalDemandedCanvasCard,
} from "./card-data";

type PrivateCanvasCardHostInput = {
  readonly session: EdgeSessionClaims;
  readonly dashboardTeamId: string | null;
  readonly project?: Extract<CanvasProjectPolicy, { kind: "site" }>;
  readonly config: CanvasReadableConfig;
  readonly storedDefaults?: CanvasReadableConfig["defaults"];
  readonly card: DashboardCardV2;
  /** Only an authenticated route with validated private sources may opt in. */
  readonly allowScopedExplore?: boolean;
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

/** Private Dashboard context must already have authenticated its dashboard
 * resource. Each concrete data source (including legacy operands) is then
 * checked again through the existing site/team authorization gates. */
export function readPrivateCanvasCardData(
  request: Request,
  env: Env,
  input: PrivateCanvasCardHostInput,
) {
  return readCanvasCardData(
    input.config,
    input.card,
    privateCanvasCardHost(request, env, input),
  );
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

function privateCanvasCardHost(
  request: Request,
  env: Env,
  input: PrivateCanvasCardHostInput,
): CanvasCardReadOptions {
  const { session, dashboardTeamId, timeRange } = input;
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
    ...(input.project
      ? ["custom-analysis", input.project.siteId, input.project.revision]
      : []),
  ];
  const memo = <T>(key: readonly unknown[], read: () => Promise<T>) =>
    memoizeRequestRead(request, JSON.stringify([...authority, ...key]), read);
  const dashboardTenant = dashboardTeamId as TeamId | null;

  function readSite(siteId: string) {
    if (input.project && siteId !== input.project.siteId)
      return Promise.resolve(null);
    return memo(["site", siteId], async () => {
      const url = new URL(request.url);
      url.searchParams.set("siteId", siteId);
      const [site, inTeam] = await Promise.all([
        resolvePrivateSiteForSession(request, env, url, session),
        !dashboardTeamId ||
          assertSitesBelongToTeam(env, dashboardTeamId, [siteId]),
      ]);
      if (site instanceof Response || site.id !== siteId || !inTeam)
        return null;
      return {
        id: site.id,
        canManage: site.canManage ?? false,
      };
    });
  }

  function readTeam(teamId: string) {
    if (input.project) return Promise.resolve(null);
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
  ) =>
    input.project ? null : ((await readSiteSet(siteIds))?.identity ?? null);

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

  const resolveScopedExplore =
    !input.project && input.allowScopedExplore
      ? canvasScopedExploreResolver(async (source) => {
          const scoped = await resolveScopedSubject(source);
          const teamId = scoped?.subject.teamId;
          if (!scoped || !teamId) return null;
          const { siteIds } = scoped.subject;
          return {
            snapshot: scoped.subject,
            context: teamQueryContext(teamId, audience, siteIds),
            identity: scoped.identity,
            executor: createEdgeTeamAnalyticsRuntime({
              env,
              teamId,
              allowedSiteIds: siteIds,
            }),
            secrets: env,
          };
        }, nowMs)
      : undefined;

  async function executeFixed(query: DashboardQueryInput, signal: AbortSignal) {
    const { subject } = query;
    const site = subject.type === "site" ? await readSite(subject.id) : null;
    const team = subject.type === "team" ? await readTeam(subject.id) : null;
    if (!site && !team) throw new Error("capability-denied");
    return executeCanvasFixed(
      env,
      team
        ? teamQueryContext(team.teamId, audience, team.subject.siteIds)
        : siteQueryContext(site!.id, audience),
      query,
      { signal, nowMs },
    );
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
    authorize: input.project
      ? restrictCanvasProjectQueries(input.project, authorize)
      : authorize,
    authorizeSiteSet,
    ...(resolveRawFixedViews ? { resolveRawFixedViews } : {}),
    executeFixed,
    mergeFixed: mergeCanvasFixed(audience, request.signal),
    executeExplore,
    ...(resolveScopedExplore ? { resolveScopedExplore } : {}),
    signal: request.signal,
  };
}
