import type { QueryClient } from "@tanstack/react-query";

import {
  createCanvasDashboard,
  dashboardKeys,
} from "@/lib/custom-dashboards/client/api";
import type {
  DashboardCardV2,
  DashboardConfigV2,
} from "@/lib/custom-dashboards/contract/config-v2";
import { DASHBOARD_NAME_MAX } from "@/lib/custom-dashboards/contract/resource";
import type { CardSize } from "@/lib/custom-dashboards/contract/sizes";
import { withCardCopy } from "@/lib/custom-dashboards/editor/copy-card";
import {
  DASHBOARD_PRESETS,
  instantiateDashboardPreset,
} from "@/lib/custom-dashboards/presets/dashboards";

export interface AddCardItem {
  readonly cards: readonly {
    readonly card: DashboardCardV2;
    readonly size: CardSize;
  }[];
  /** What they show, as it is titled where they come from. */
  readonly name: string;
}

/** What saves cards on a dashboard, also after its dialog was closed. */
export const ADD_CARDS_KEY = ["custom-dashboard", "add-cards"];

/** Null when they do not fit in. */
export const withCopies = (config: DashboardConfigV2, { cards }: AddCardItem) =>
  cards.reduce<DashboardConfigV2 | null>(
    (to, { card, size }) => to && withCardCopy(to, card, size),
    config,
  );

/** A new personal dashboard with copies of the cards. */
export async function createDashboardWithCards(
  item: AddCardItem,
  defaultName: string,
) {
  const blank = instantiateDashboardPreset(
    DASHBOARD_PRESETS[0]!,
    {},
    { cards: {}, titles: {} },
  );
  const config = blank.ok && withCopies(blank.config, item);
  if (!config) throw new Error("A new dashboard could not be made");
  return createCanvasDashboard({
    teamId: null,
    name: (item.name.trim() || defaultName).slice(0, DASHBOARD_NAME_MAX),
    description: "",
    visibility: "private",
    config,
  });
}

/** So that the dashboard opens at once, and the lists have it. */
export function cacheSavedDashboard(
  queryClient: QueryClient,
  userId: string,
  dashboard: Awaited<ReturnType<typeof createCanvasDashboard>>["dashboard"],
): void {
  queryClient.setQueryData(dashboardKeys.canvasDetail(userId, dashboard.id), {
    dashboard,
  });
  void queryClient.invalidateQueries({
    queryKey: [...dashboardKeys.all(userId), "list"],
  });
}
