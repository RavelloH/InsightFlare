import type { DashboardCardV2 } from "@/lib/custom-dashboards/contract/config-v2";

/** A text card draws no data, even when queries are left from another chart. */
export function canvasCardReads(card: DashboardCardV2): boolean {
  const { visualization } = card;
  return (
    card.queries.length > 0 &&
    !(visualization.mode === "preset" && visualization.presetId === "text")
  );
}

/** Live visitors cannot be filtered, so such a card asks for no data. */
export function canvasRealtimeFiltered(
  card: DashboardCardV2,
  filterDsl: string | undefined,
): boolean {
  return card.queries.some(
    ({ kind, context }) =>
      kind === "realtime" &&
      Boolean(
        context.filterDsl?.trim() ||
        (context.filterMode === "inherit" && filterDsl?.trim()),
      ),
  );
}
