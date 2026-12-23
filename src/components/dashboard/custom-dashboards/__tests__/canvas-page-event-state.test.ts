import { describe, expect, it } from "vitest";

import { canvasDefaultTitle } from "@/components/dashboard/custom-dashboards/canvas-card-heading";
import { exploreColumnLabels } from "@/components/dashboard/custom-dashboards/canvas-column-labels";
import { buildPrivateCanvasPageEventConversionCard } from "@/lib/custom-dashboards/contract/config-v2";
import { getMessages } from "@/lib/i18n/messages";

const messages = getMessages("en");
const copy = messages.customDashboards.canvas.editor;
describe("Page and event overlap on a card", () => {
  it("names the figures and an untitled card in words", () => {
    const card = buildPrivateCanvasPageEventConversionCard(
      "c",
      "",
      { type: "team", teamId: "team" },
      "custom:checkout",
    );
    const query = card?.queries[0];
    if (!card || query?.kind !== "explore") throw new Error("Expected a card");
    expect(exploreColumnLabels(query, "en")).toEqual({
      eventCount: copy.pageEventOccurrences,
      observedPageVisitors: copy.pageEventPopulation,
      convertedPageVisitors: copy.pageEventIntersectionCount,
      conversionRate: copy.pageEventFraction,
    });
    expect(canvasDefaultTitle(card, messages)).toBe(copy.pageEventIntersection);
    expect(canvasDefaultTitle({ ...card, title: "Mine" }, messages)).toBe(
      "Mine",
    );
  });
});
