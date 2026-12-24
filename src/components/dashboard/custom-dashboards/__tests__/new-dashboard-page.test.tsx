import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { LayerManagerProvider } from "@insightflare/ui/layer-manager";
import { TooltipProvider } from "@insightflare/ui/tooltip";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";

import { NewDashboardPage } from "@/components/dashboard/custom-dashboards/new-dashboard-page";
import type { SourceCatalog } from "@/components/dashboard/custom-dashboards/source-catalog";
import { createCanvasDashboard } from "@/lib/custom-dashboards/client/api";
import { dashboardConfigV2Schema } from "@/lib/custom-dashboards/contract/config-v2";
import { DASHBOARD_PRESETS } from "@/lib/custom-dashboards/presets/dashboards";
import { getMessages } from "@/lib/i18n/messages";
import { navigateWithTransition } from "@/lib/page-transition";

const { catalog } = vi.hoisted(() => ({
  catalog: { current: undefined as unknown },
}));
vi.mock(
  "@/components/dashboard/custom-dashboards/source-catalog",
  async (original) => ({
    ...(await original<object>()),
    useSourceCatalog: () => catalog.current,
  }),
);
vi.mock("@/lib/custom-dashboards/client/api", async (original) => ({
  ...(await original<object>()),
  createCanvasDashboard: vi.fn(),
}));
vi.mock("@/lib/page-transition", async (original) => ({
  ...(await original<object>()),
  navigateWithTransition: vi.fn(),
}));
vi.mock("@/lib/router", async (original) => ({
  ...(await original<object>()),
  useRouter: () => ({}),
}));

const messages = getMessages("en");
const copy = messages.customDashboards;
const sources = (ids: readonly string[]): SourceCatalog => ({
  teams: [{ id: "team", name: "Team" }],
  sites: ids.map((id) => ({
    id,
    name: id,
    domain: `${id}.test`,
    teamId: "team",
  })),
  label: (source) => (source.type === "site" ? source.siteId : source.type),
  loading: false,
});

let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  document.body.replaceChildren();
  vi.clearAllMocks();
});
async function render(sites: readonly string[]) {
  catalog.current = sources(sites);
  const host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () =>
    root!.render(
      <QueryClientProvider client={new QueryClient()}>
        <LayerManagerProvider>
          <TooltipProvider>
            <NewDashboardPage
              userId="user"
              teamId={null}
              teams={[{ id: "team", name: "Team" }]}
              locale="en"
              messages={messages}
              links={
                {
                  dashboard: (id: string) => `/dashboards/${id}`,
                } as Parameters<typeof NewDashboardPage>[0]["links"]
              }
            />
          </TooltipProvider>
        </LayerManagerProvider>
      </QueryClientProvider>,
    ),
  );
  const choose = (id: string) =>
    act(async () =>
      host
        .querySelectorAll<HTMLElement>('[role="radio"][aria-checked]')
        [DASHBOARD_PRESETS.findIndex((preset) => preset.id === id)]!.click(),
    );
  const create = Array.from(host.querySelectorAll("button")).find(
    ({ textContent }) => textContent?.trim() === copy.create.create,
  )!;
  return { host, choose, create };
}

describe("new dashboard page", () => {
  it("creates the chosen preset on the only site there is", async () => {
    vi.mocked(createCanvasDashboard).mockResolvedValue({
      dashboard: { id: "made" },
    } as never);
    const { choose, create } = await render(["one"]);
    await choose("web-vitals");
    await act(async () => create.click());
    expect(createCanvasDashboard).toHaveBeenCalledOnce();
    const [{ name, config }] = vi.mocked(createCanvasDashboard).mock
      .calls[0] as unknown as [{ name: string; config: unknown }];
    expect(name).toBe(copy.templates["web-vitals"]);
    const { cards } = dashboardConfigV2Schema.parse(config);
    expect(cards).toHaveLength(
      DASHBOARD_PRESETS.find(({ id }) => id === "web-vitals")!.cards.length,
    );
    for (const { queries } of cards)
      for (const { source } of queries)
        expect(source).toEqual({ type: "site", siteId: "one" });
    await vi.waitFor(() =>
      expect(navigateWithTransition).toHaveBeenCalledWith(
        {},
        "/dashboards/made?edit=1",
      ),
    );
  });

  it("does not guess among several sites", async () => {
    const { host, choose, create } = await render(["one", "two"]);
    expect(create.disabled).toBe(true);
    expect(host.textContent).toContain(copy.create.sourcesRequired);
    // A blank dashboard reads nothing, so it needs no source.
    await choose("blank");
    expect(create.disabled).toBe(false);
  });
});
