import {
  type CanvasCardSelection,
  DashboardRequestError,
  previewPrivateCanvasCardSource,
  previewPrivateCanvasDraft,
  previewPrivateCanvasVisitProject,
  readCanvasCard,
  readCanvasCardBatch,
  readPrivateScopedCanvasCardBatch,
} from "@/lib/custom-dashboards/client/api";
import { createCanvasCardBatcher } from "@/lib/custom-dashboards/client/canvas-card-batcher";
import type { DataSource } from "@/lib/custom-dashboards/contract/config";
import {
  type DashboardConfigV2,
  privateCanvasObservedHistogram,
  privateCanvasPageEventConversion,
  type PrivateCanvasPreviewCard,
  privateCanvasTimeGraph,
  type PrivateCanvasVisitProject,
} from "@/lib/custom-dashboards/contract/config-v2";
import type { CanvasCardRead } from "@/lib/custom-dashboards/server/card-data";
import type { PrivateReadTransport } from "@/lib/dashboard/client/data/types";

import { scheduleCardRead } from "./card-data";

/** Display hosts identify cache scope; only the selected backend grants read access. */
export interface CanvasReadHost {
  /** This host schedules its saved reads together; wrapping each card first
   * would split the subscription wave at the client concurrency boundary. */
  readonly coalescesSavedReads?: boolean;
  readonly privateScoped?: boolean;
  readonly cacheScope: readonly [
    host: string,
    viewer: string,
    resource: string,
    revision: number,
  ];
  readonly read: (
    cardId: string,
    selection: CanvasCardSelection,
    options: {
      readonly signal: AbortSignal;
      readonly draft?: DashboardConfigV2;
      readonly transport?: PrivateReadTransport;
    },
  ) => Promise<CanvasCardRead>;
}

/** No draft or deferred V2 transport is valid for the scoped read-only page. */
export function privateScopedDashboardCanvasReadHost(
  viewer: string,
  teamId: string,
  dashboardId: string,
  revision: number,
): CanvasReadHost {
  const readSaved = createCanvasCardBatcher<CanvasCardRead>(
    (ids, selection, signal) =>
      scheduleCardRead(signal, () =>
        readPrivateScopedCanvasCardBatch(dashboardId, ids, selection, signal),
      ),
  );
  return {
    coalescesSavedReads: true,
    privateScoped: true,
    cacheScope: [
      `private-scoped-dashboard:${teamId}`,
      viewer,
      dashboardId,
      revision,
    ],
    read: (cardId, selection, { signal, draft }) =>
      draft
        ? Promise.reject(new DashboardRequestError(422, "invalid_dashboard"))
        : readSaved(cardId, selection, signal),
  };
}

/** The temporary source is part of this card-only cache scope. It cannot
 * populate normal persisted-card caches or be used with an editing draft. */
export function privateScopedCanvasSourcePreviewHost(
  viewer: string,
  teamId: string,
  dashboardId: string,
  revision: number,
  cardId: string,
  source: DataSource,
): CanvasReadHost {
  return {
    privateScoped: true,
    cacheScope: [
      JSON.stringify(["private-scoped-source-preview", teamId, cardId, source]),
      viewer,
      dashboardId,
      revision,
    ],
    read: (id, selection, { signal, draft }) =>
      draft || id !== cardId
        ? Promise.reject(new DashboardRequestError(422, "invalid_dashboard"))
        : previewPrivateCanvasCardSource(
            dashboardId,
            cardId,
            source,
            selection,
            signal,
          ),
  };
}

/** Only this one proven, revision-bound projection may enter the scoped
 * editor cache. It never populates a saved-card cache or carries a V2 draft. */
export function privateScopedCanvasVisitProjectHost(
  viewer: string,
  teamId: string,
  dashboardId: string,
  revision: number,
  cardId: string,
  project: PrivateCanvasVisitProject | null,
): CanvasReadHost {
  return {
    privateScoped: true,
    cacheScope: [
      JSON.stringify(["private-scoped-visit-project", teamId, cardId, project]),
      viewer,
      dashboardId,
      revision,
    ],
    read: (id, selection, { signal, draft }) =>
      draft || id !== cardId
        ? Promise.reject(new DashboardRequestError(422, "invalid_dashboard"))
        : previewPrivateCanvasVisitProject(
            dashboardId,
            cardId,
            revision,
            project,
            selection,
            signal,
          ),
  };
}

/** Never share a saved or portable preview cache with a scoped edit. */
export function privateScopedCanvasDraftHost(
  viewer: string,
  teamId: string,
  dashboardId: string,
  revision: number,
  card: PrivateCanvasPreviewCard,
): CanvasReadHost {
  return {
    privateScoped: true,
    cacheScope: [
      JSON.stringify(["private-scoped-draft", teamId, card]),
      viewer,
      dashboardId,
      revision,
    ],
    read: (cardId, selection, { signal, draft }) =>
      draft || cardId !== card.id
        ? Promise.reject(new DashboardRequestError(422, "invalid_dashboard"))
        : previewPrivateCanvasDraft(
            dashboardId,
            revision,
            card,
            privateCanvasObservedHistogram(card) ||
              privateCanvasPageEventConversion(card) ||
              privateCanvasTimeGraph(card)
              ? selection
              : {
                  timeRange: selection.timeRange,
                  interval: selection.interval,
                },
            signal,
          ),
  };
}

export function dashboardCanvasReadHost(
  viewer: string,
  dashboardId: string,
  revision: number,
): CanvasReadHost {
  // Waves go out as soon as they are collected; the shared card read scheduler
  // keeps at most CARD_READ_CONCURRENCY of them in flight across the page.
  // Each card still settles as its own item arrives.
  const readSaved = createCanvasCardBatcher<CanvasCardRead>(
    (ids, selection, signal, onItem) =>
      scheduleCardRead(signal, () =>
        readCanvasCardBatch(dashboardId, ids, selection, signal, onItem),
      ),
  );
  return {
    coalescesSavedReads: true,
    cacheScope: ["dashboard", viewer, dashboardId, revision],
    read: (cardId, selection, { signal, draft, transport }) => {
      if (draft)
        return readCanvasCard(
          dashboardId,
          cardId,
          selection,
          signal,
          draft,
          transport,
        );
      if (!transport || import.meta.env.VITE_DEMO_MODE === "1")
        return readSaved(cardId, selection, signal);
      return readCanvasCard(
        dashboardId,
        cardId,
        selection,
        signal,
        undefined,
        transport,
        async <T>() =>
          ({ data: await readSaved(cardId, selection, signal) }) as T,
      );
    },
  };
}
