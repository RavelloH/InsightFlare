import { act, type ReactNode, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { LayerManagerProvider } from "@insightflare/ui/layer-manager";
import { TooltipProvider } from "@insightflare/ui/tooltip";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";

import { changePresetValue } from "@/components/dashboard/custom-dashboards/card-preset-form";
import {
  CardPresetGallery,
  cardPresetText,
} from "@/components/dashboard/custom-dashboards/card-preset-gallery";
import { CardPresetPreview } from "@/components/dashboard/custom-dashboards/card-preset-preview";
import type { SourceCatalog } from "@/components/dashboard/custom-dashboards/source-catalog";
import {
  type DashboardCardV2,
  dashboardCardV2Schema,
} from "@/lib/custom-dashboards/contract/config-v2";
import type { CardSize } from "@/lib/custom-dashboards/contract/sizes";
import { getCanvasPreset } from "@/lib/custom-dashboards/contract/visualization-v2";
import {
  CARD_PRESETS,
  getCardPreset,
} from "@/lib/custom-dashboards/presets/cards";
import { instantiateCardPreset } from "@/lib/custom-dashboards/presets/instantiate";
import { samplePresetAnswers } from "@/lib/custom-dashboards/presets/sample";
import { fetchFunnels } from "@/lib/dashboard/client/data";
import { getMessages } from "@/lib/i18n/messages";

vi.mock("@/lib/dashboard/client/data", async (original) => ({
  ...(await original<object>()),
  fetchFunnels: vi.fn(),
}));
vi.mock("@insightflare/ui/auto-transition", () => ({
  AutoTransition: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

const messages = getMessages("en");
const copy = messages.customDashboards.presets;
const site = (id: string) => ({
  id,
  name: id.toUpperCase(),
  domain: `${id}.test`,
  teamId: "team",
});
const catalog: SourceCatalog = {
  teams: [{ id: "team", name: "Team" }],
  sites: [site("one"), site("two"), site("three")],
  label: (source) => (source.type === "site" ? source.siteId : source.type),
  loading: false,
};
const title = (id: string) => cardPresetText(id, messages).title;

let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  vi.clearAllMocks();
});
async function render(node: ReactNode) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () =>
    root!.render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <LayerManagerProvider>
          <TooltipProvider>{node}</TooltipProvider>
        </LayerManagerProvider>
      </QueryClientProvider>,
    ),
  );
  return host;
}
const button = (name: string) =>
  Array.from(document.querySelectorAll("button")).find(
    ({ textContent }) => textContent?.trim() === name,
  );
const click = (element: Element | null | undefined) => {
  if (!element) throw new Error("Nothing to click");
  return act(async () => (element as HTMLElement).click());
};
const tiles = () =>
  Array.from(document.querySelectorAll<HTMLElement>("[data-card-preset]")).map(
    ({ dataset }) => dataset.cardPreset,
  );
const pick = (id: string) =>
  click(document.querySelector(`[data-card-preset="${id}"]`));
const escape = () =>
  act(async () => {
    (document.activeElement ?? document.body).dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      }),
    );
  });
async function type(text: string) {
  const input = document.querySelector<HTMLInputElement>(
    'input[type="search"]',
  )!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function gallery({ replaces = false, start = "one" } = {}) {
  const onUse = vi.fn<(card: DashboardCardV2, size: CardSize) => void>();
  function Host() {
    const [open, setOpen] = useState(false);
    return (
      <>
        <button type="button" onClick={() => setOpen(true)}>
          opener
        </button>
        <CardPresetGallery
          open={open}
          onOpenChange={setOpen}
          catalog={catalog}
          selection={{}}
          site={start}
          replaces={replaces}
          locale="en"
          messages={messages}
          onUse={onUse}
        />
      </>
    );
  }
  await render(<Host />);
  button("opener")!.focus();
  await click(button("opener"));
  return onUse;
}

describe("card preset previews", () => {
  it.each(CARD_PRESETS.map((preset) => [preset.id, preset] as const))(
    "%s draws something",
    async (id, preset) => {
      const built = instantiateCardPreset(preset, samplePresetAnswers(preset), {
        title: id,
      });
      if (!built.ok) throw new Error(JSON.stringify(built.issues));
      const host = await render(
        <CardPresetPreview
          card={built.card}
          size={built.size}
          name={id}
          locale="en"
          messages={messages}
        />,
      );
      // Charts are loaded on first use.
      await vi.waitFor(
        async () => {
          await act(async () => undefined);
          const plot = host.querySelector("[data-canvas-plot]");
          expect(plot?.querySelector('[role="status"]')).toBeNull();
          expect(plot?.childElementCount).toBeGreaterThan(0);
          expect(host.querySelector('[role="alert"]')).toBeNull();
        },
        { timeout: 10_000 },
      );
      expect(host.querySelector("[inert]")).not.toBeNull();
    },
    15_000,
  );
});

describe("card preset gallery", () => {
  it("narrows by topic, and searches across all of them", async () => {
    await gallery();
    expect(tiles()).toEqual(
      CARD_PRESETS.filter(({ featured }) => featured).map(({ id }) => id),
    );
    await type(title("traffic-kpi"));
    expect(tiles()).toContain("traffic-kpi");
    await type("no such preset");
    expect(tiles()).toEqual([]);
    await click(button(copy.clearSearch));
    expect(tiles().length).toBeGreaterThan(0);
  });

  it("hands over an ordinary card of the site in use", async () => {
    const onUse = await gallery();
    await pick("traffic-kpi");
    await click(button(copy.use));
    expect(onUse).toHaveBeenCalledOnce();
    const [card, size] = onUse.mock.calls[0]!;
    expect(dashboardCardV2Schema.safeParse(card).success).toBe(true);
    expect(size).toBe(getCardPreset("traffic-kpi")!.size);
    expect(card.queries[0]).toMatchObject({
      source: { type: "site", siteId: "one" },
    });
    expect(tiles()).toEqual([]);
    await vi.waitFor(() =>
      expect(document.activeElement).toBe(button("opener")),
    );
  });

  it("takes another size, among those the chart has", async () => {
    const onUse = await gallery();
    await pick("traffic-trend");
    const { sizes } = messages.customDashboards;
    const sizeOf = (radio: Element) => radio.closest("label")?.textContent;
    const radios = () =>
      Array.from(document.querySelectorAll('[role="radio"]'));
    const { allowedSizes } = getCanvasPreset(
      getCardPreset("traffic-trend")!.chart,
    )!;
    expect(radios().map(sizeOf)).toEqual(
      allowedSizes.map((size) => sizes[size]),
    );
    await click(radios().find((radio) => sizeOf(radio) === sizes.bigCube));
    await click(button(copy.use));
    expect(onUse.mock.calls[0]![1]).toBe("bigCube");
  });

  it("goes back one step on Escape before it closes", async () => {
    const onUse = await gallery();
    await pick("traffic-kpi");
    expect(document.activeElement?.textContent).toBe(copy.back);
    await escape();
    expect(button(copy.use)).toBeUndefined();
    expect((document.activeElement as HTMLElement).dataset.cardPreset).toBe(
      "traffic-kpi",
    );
    await escape();
    expect(tiles()).toEqual([]);
    expect(onUse).not.toHaveBeenCalled();
  });

  it("asks before it discards a card", async () => {
    const onUse = await gallery({ replaces: true });
    await pick("traffic-kpi");
    await click(button(copy.use));
    expect(onUse).not.toHaveBeenCalled();
    await click(button(messages.customDashboards.actions.cancel));
    expect(onUse).not.toHaveBeenCalled();
    await click(button(copy.use));
    await click(button(copy.replaceConfirm));
    expect(onUse).toHaveBeenCalledOnce();
  });

  it("waits for what only the user can answer", async () => {
    await gallery({ start: "" });
    await pick("traffic-kpi");
    expect(button(copy.use)!.disabled).toBe(true);
    expect(document.body.textContent).toContain(copy.missing);
  });

  it("offers a failed list again, and says when it is empty", async () => {
    const list = vi.mocked(fetchFunnels);
    list.mockRejectedValueOnce(new Error("offline"));
    list.mockResolvedValue({ data: { items: [] } } as never);
    await gallery();
    const funnel = CARD_PRESETS.find(({ params }) =>
      params.some(({ kind }) => kind === "funnel"),
    )!;
    await type(title(funnel.id));
    await pick(funnel.id);
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain(copy.loadFailed),
    );
    await click(button(copy.retry));
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain(copy.emptyFunnels),
    );
    expect(button(copy.use)!.disabled).toBe(true);
  });
});

describe("changing an answer", () => {
  it("forgets what belonged to the earlier source or event", () => {
    const preset = CARD_PRESETS.find(({ params }) =>
      params.some(({ kind }) => kind === "property"),
    )!;
    const property = preset.params.find(({ kind }) => kind === "property")!;
    if (property.kind !== "property") throw new Error("No property");
    const values = samplePresetAnswers(preset);
    const other = changePresetValue(
      preset,
      values,
      property.event,
      "custom:other",
    );
    expect(other[property.event]).toBe("custom:other");
    expect(other[property.id]).toBeUndefined();
    const moved = changePresetValue(preset, values, property.source, {
      type: "site",
      siteId: "two",
    });
    expect(moved[property.event]).toBeUndefined();
    expect(moved[property.id]).toBeUndefined();
  });
});
