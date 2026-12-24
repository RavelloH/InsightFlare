import {
  DASHBOARD_LIMITS,
  type DataSource,
} from "@/lib/custom-dashboards/contract/config";
import type {
  DashboardCardV2,
  DashboardConfigV2,
} from "@/lib/custom-dashboards/contract/config-v2";
import {
  BASE_LAYOUT_COLUMNS,
  type CardSize,
} from "@/lib/custom-dashboards/contract/sizes";
import { putCanvasCard } from "@/lib/custom-dashboards/editor/canvas-draft";
import { withFreshIds } from "@/lib/custom-dashboards/presets/instantiate";

/**
 * Whether a team's dashboard may hold the card: it reads that team's sites
 * only. A site missing from the list is one the viewer cannot vouch for. The
 * server checks again when the dashboard is saved.
 */
export function cardFitsTeam(
  card: DashboardCardV2,
  teamId: string,
  sites: readonly { readonly id: string; readonly teamId: string }[],
): boolean {
  const own = new Set(
    sites.filter((site) => site.teamId === teamId).map(({ id }) => id),
  );
  const fits = (source: DataSource) =>
    source.type === "team"
      ? source.teamId === teamId
      : source.type === "sites"
        ? source.siteIds.every((id) => own.has(id))
        : own.has(source.siteId);
  return card.queries.every(({ source }) => fits(source));
}

/**
 * The dashboard with its own copy of the card at the end, or null when it
 * has no room left. The copy shares no id with the original, so editing one
 * never touches the other.
 */
export function withCardCopy(
  config: DashboardConfigV2,
  card: DashboardCardV2,
  size: CardSize,
): DashboardConfigV2 | null {
  return config.cards.length < DASHBOARD_LIMITS.cards
    ? putCanvasCard(config, withFreshIds(card), size, BASE_LAYOUT_COLUMNS)
    : null;
}
