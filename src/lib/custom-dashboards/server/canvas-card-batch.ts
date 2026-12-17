import type { CanvasCardBatchItem } from "@/lib/custom-dashboards/contract/canvas-http";
import type {
  DashboardCardV2,
  DashboardConfigV2,
} from "@/lib/custom-dashboards/contract/config-v2";
import {
  type CanvasRequestScheduler,
  createCanvasRequestScheduler,
} from "@/lib/custom-dashboards/query/canvas-query-scheduler";

import { type CanvasCardRead, CanvasRequestWindowError } from "./card-data";

/** The caller must authorize the dashboard before entering this batch. Each
 * read still authorizes its actual site/team/policy before using the scheduler. */
export async function readCanvasCardBatch(
  config: DashboardConfigV2,
  cardIds: readonly string[],
  read: (
    card: DashboardCardV2,
    scheduler: CanvasRequestScheduler,
  ) => Promise<CanvasCardRead>,
  onExecute?: () => void,
): Promise<CanvasCardBatchItem<CanvasCardRead>[]> {
  const scheduler = createCanvasRequestScheduler({
    retainSettled: true,
    onExecute,
  });
  const cards = new Map(config.cards.map((card) => [card.id, card]));
  return Promise.all(
    cardIds.map(
      async (cardId): Promise<CanvasCardBatchItem<CanvasCardRead>> => {
        const card = cards.get(cardId);
        if (!card)
          return {
            cardId,
            error: { status: 404, code: "dashboard_not_found" },
          };
        try {
          return { cardId, data: await read(card, scheduler) };
        } catch (error) {
          if (error instanceof CanvasRequestWindowError)
            return { cardId, error: { status: 400, code: error.code } };
          throw error;
        }
      },
    ),
  );
}
