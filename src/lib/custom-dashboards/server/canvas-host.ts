import {
  executeAuthorizedExplore,
  executePrivateEntitySubjectExplore,
  executePrivateEventSubjectExplore,
  executePrivateVisitSubjectExplore,
  matchesPrivateVisitExploreSubject,
} from "@/lib/api-v1/analytics/explore";
import type { CanvasExploreQueryDto } from "@/lib/api-v1/contract/dto/explore";
import type { DataSource } from "@/lib/custom-dashboards/contract/config";
import type { AnalyticsQueryExecutor } from "@/lib/edge/analytics/composition/query-runtime";
import type {
  FilterDocument,
  QueryContext,
} from "@/lib/edge/analytics/contract";
import { isEntityExplore } from "@/lib/edge/analytics/contract/operations/explore";
import type { ExploreFactBrush } from "@/lib/edge/analytics/contract/operations/explore-fact-brush";
import type { SemanticSubjectDomain } from "@/lib/edge/analytics/engine/semantic/subject";
import type { SecretSource } from "@/lib/secrets";

import type { CanvasCardReadOptions, CanvasExploreResult } from "./card-data";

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
  readonly input: CanvasExploreQueryDto;
  readonly filters: FilterDocument;
  readonly factBrush?: ExploreFactBrush;
};

export interface ResolvedCanvasScopedExplore {
  readonly identity: readonly unknown[];
  readonly execute: (
    input: CanvasExploreQueryDto,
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

export {
  type CanvasProjectPolicy,
  fixedCanvasDomainOperations,
  fixedSiteOperations,
  restrictCanvasProjectQueries,
} from "./canvas-project-config";
