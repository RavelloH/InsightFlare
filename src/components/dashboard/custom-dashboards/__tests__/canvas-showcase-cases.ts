import {
  type DashboardCardV2,
  type DashboardConfigV2,
  migrateDashboardConfigV1,
} from "@/lib/custom-dashboards/contract/config-v2";
import type { CardSize } from "@/lib/custom-dashboards/contract/sizes";
import { isCanvasUiTestDashboard } from "@/lib/custom-dashboards/demo/canvas-dev-fixtures";
import { demoCanvasShowcases } from "@/lib/custom-dashboards/demo/canvas-showcases";
import { demoShowcaseDashboards } from "@/lib/custom-dashboards/demo/showcase";

export interface ShowcaseCardCase {
  /** Card id in its showcase; option variants keep their own ids. */
  readonly id: string;
  readonly card: DashboardCardV2;
  readonly config: DashboardConfigV2;
  readonly size: CardSize;
}

/**
 * Every distinct showcase card (the presets and their option variants),
 * each with the dashboard it lives in. Size-only duplicates are dropped:
 * a card is identified by everything except its id.
 */
export function showcaseCardCases(): ShowcaseCardCase[] {
  const seen = new Set<string>();
  const cases: ShowcaseCardCase[] = [];
  // V1 is live: its dashboards reach the editor through the V1 → V2
  // migration, so the migrated cards are cases too (prefixed "v1:").
  const migrated = demoShowcaseDashboards().map((showcase) => ({
    prefix: "v1:" + showcase.name + ":",
    config: migrateDashboardConfigV1(showcase.config),
  }));
  // TEMPORARY: the dev pages break cards on purpose and repeat every preset.
  const canvas = demoCanvasShowcases()
    .filter(
      ({ name }) =>
        !name.startsWith("TEMP · ") && !isCanvasUiTestDashboard(name),
    )
    .map((showcase) => ({ prefix: "", config: showcase.config }));
  for (const showcase of [...canvas, ...migrated]) {
    for (const card of showcase.config.cards) {
      const { id: _id, ...rest } = card;
      const identity = JSON.stringify(rest);
      if (seen.has(identity)) continue;
      seen.add(identity);
      const size = showcase.config.layout.items.find(
        (item) => item.cardId === card.id,
      )?.size;
      if (!size) continue;
      cases.push({
        // V1 template cards get random ids: name them by position instead.
        id: showcase.prefix
          ? `${showcase.prefix}${showcase.config.cards.indexOf(card)}:${
              card.visualization.mode === "preset"
                ? card.visualization.presetId
                : "spec"
            }`
          : card.id,
        card,
        config: showcase.config,
        size,
      });
    }
  }
  return cases;
}
