import {
  type CanvasCardSelection,
  readCanvasCard,
} from "@/lib/custom-dashboards/client/api";
import type { DashboardConfigV2 } from "@/lib/custom-dashboards/contract/config-v2";
import type { CanvasCardRead } from "@/lib/custom-dashboards/server/card-data";
import type { PrivateReadTransport } from "@/lib/dashboard/client/data/types";

/** Display hosts identify cache scope; only the selected backend grants read access. */
export interface CanvasReadHost {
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

export function dashboardCanvasReadHost(
  viewer: string,
  dashboardId: string,
  revision: number,
): CanvasReadHost {
  return {
    cacheScope: ["dashboard", viewer, dashboardId, revision],
    read: (cardId, selection, { signal, draft, transport }) =>
      readCanvasCard(dashboardId, cardId, selection, signal, draft, transport),
  };
}
