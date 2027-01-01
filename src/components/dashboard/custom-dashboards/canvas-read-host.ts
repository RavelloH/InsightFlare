import {
  type CanvasCardSelection,
  readCanvasCard,
  readCanvasCardBatch,
} from "@/lib/custom-dashboards/client/api";
import { createCanvasCardBatcher } from "@/lib/custom-dashboards/client/canvas-card-batcher";
import {
  readCustomAnalysisCardBatch,
  readCustomAnalysisDraft,
} from "@/lib/custom-dashboards/client/custom-analyses";
import { projectSavedCardRequest } from "@/lib/custom-dashboards/contract/canvas-http";
import { type DashboardConfigV2 } from "@/lib/custom-dashboards/contract/config-v2";
import type { CanvasCardRead } from "@/lib/custom-dashboards/server/card-data";
import type { PrivateReadTransport } from "@/lib/dashboard/client/data/types";
import type { Locale } from "@/lib/i18n/config";

import { scheduleCardRead } from "./card-data";

/** Display hosts identify cache scope; only the selected backend grants read access. */
export interface CanvasReadHost {
  /** This host schedules its saved reads together; wrapping each card first
   * would split the subscription wave at the client concurrency boundary. */
  readonly coalescesSavedReads?: boolean;
  readonly cacheScope: readonly [
    host: string,
    viewer: string,
    resource: string,
    revision: number | string,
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

/** Cards of an analysis that is not saved yet are read by what they ask for,
 * so the draft shows what its preview has read already. */
export const draftCacheScope = (viewer: string, siteId: string) =>
  ["project-draft", viewer, siteId, "draft"] as const;

export function projectCanvasReadHost(
  viewer: string,
  siteId: string,
  analysisId: string,
  version: string,
  official?: { locale: Locale; config: DashboardConfigV2 },
): CanvasReadHost {
  const readSaved = createCanvasCardBatcher<CanvasCardRead>(
    (ids, selection, signal, onItem) =>
      scheduleCardRead(signal, () =>
        readCustomAnalysisCardBatch(
          siteId,
          analysisId,
          ids,
          selection,
          signal,
          onItem,
          official,
        ),
      ),
  );
  return {
    coalescesSavedReads: true,
    cacheScope: [
      official ? "official-analysis" : "project-analysis",
      viewer,
      siteId + ":" + analysisId,
      version,
    ],
    read: async (cardId, selection, { signal, draft, transport }) => {
      if (draft)
        return readCustomAnalysisDraft(
          siteId,
          cardId,
          selection,
          draft,
          signal,
        );
      if (official || !transport || import.meta.env.VITE_DEMO_MODE === "1")
        return readSaved(cardId, selection, signal);
      const { path, params } = projectSavedCardRequest(
        siteId,
        analysisId,
        cardId,
        selection,
      );
      const result = await transport<{ data: CanvasCardRead }>(path, params, {
        signal,
        cache: "no-store",
        deferredFallback: async <T>() =>
          ({ data: await readSaved(cardId, selection, signal) }) as T,
      });
      return result.data;
    },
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
