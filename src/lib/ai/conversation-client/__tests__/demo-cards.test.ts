import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  type DemoCard,
  demoCardInput,
  readDemoCard,
} from "@/lib/ai/conversation-client/demo-cards";
import type * as api from "@/lib/custom-dashboards/client/api";
import {
  listDashboards,
  readCanvasCard,
} from "@/lib/custom-dashboards/client/api";
import { checkCanvasCard } from "@/lib/custom-dashboards/presets/instantiate";
import { buildCard } from "@/lib/edge/ai/agent/card-build";
import type { CardLookup } from "@/lib/edge/ai/agent/card-query";

vi.mock("@/lib/custom-dashboards/client/api", async (original) => ({
  ...(await original<typeof api>()),
  listDashboards: vi.fn(),
  readCanvasCard: vi.fn(),
}));

const labels = { title: "Trend", measure: "Views" };
const site = { id: "demo-site-002", name: "Shop" };
const page = {
  siteId: site.id,
  from: 0,
  to: 86_400_000,
  filter: null,
  place: null,
  timeZone: "UTC",
};

beforeEach(() => {
  vi.mocked(listDashboards).mockResolvedValue({
    items: [{ id: "d1" }],
  } as never);
  vi.mocked(readCanvasCard).mockResolvedValue({
    datasets: [{ id: "q" }],
    referenceDatasets: [{ id: "before" }],
  } as never);
});

describe("cards of the preset answers", () => {
  it.each([
    ["compare", "line", "fat"],
    ["sources", "category-bar", "fat"],
    ["pages", "category-bar", "fat"],
    ["views", "metric", "cube"],
    ["bounceRate", "metric", "cube"],
    ["channels", "donut", "cube"],
    ["devices", "donut", "cube"],
  ] as const)(
    "reads %s like a card of a dashboard",
    async (id, chart, size) => {
      const card = await readDemoCard(id, labels, site, {
        ...page,
        filter: 'geo.country eq "US"',
      });
      expect(card).toMatchObject({
        id,
        size,
        card: { title: "Trend", visualization: { presetId: chart } },
        window: { from: 0, to: 86_400_000, timeZone: "UTC", interval: "hour" },
        sites: [site],
        datasets: [{ id: "q" }],
        reference: [{ id: "before" }],
      });
      const [dashboard, cardId, context, , draft] =
        vi.mocked(readCanvasCard).mock.lastCall!;
      expect([dashboard, cardId]).toEqual(["d1", card.card.id]);
      expect(context).toMatchObject({ filterDsl: 'geo.country eq "US"' });
      expect(draft!.cards).toEqual([card.card]);
      expect(checkCanvasCard(card.card, size)).toEqual([]);
    },
  );

  it("asks for them in a way that the agent could", async () => {
    const ids: DemoCard[] = [
      "views",
      "compare",
      "channels",
      "devices",
      "pages",
      "sources",
    ];
    const specs = JSON.parse(
      demoCardInput(
        Object.fromEntries(ids.map((id) => [id, ["Trend", "V"]])),
        "hour",
      ),
    ) as { id: string; chart: string; size: string }[];
    expect(specs.map(({ id }) => id)).toEqual(ids);
    const lookup = {
      source: () => ({ type: "site", siteId: site.id }),
      filter: async () => "",
      range: () => ({ from: page.from, to: page.to }),
    } as unknown as CardLookup;
    for (const spec of specs) {
      const { card, size, notes } = await buildCard({ ...spec }, lookup);
      expect({ size, notes }).toEqual({ size: spec.size, notes: [] });
      expect(checkCanvasCard(card, size)).toEqual([]);
      expect(JSON.stringify(card.visualization)).toContain('"label":"V"');
    }
  });

  it("needs a dashboard to read from", async () => {
    vi.mocked(listDashboards).mockResolvedValue({ items: [] } as never);
    await expect(readDemoCard("pages", labels, site, page)).rejects.toThrow();
  });
});
