import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { LayerManagerProvider } from "@insightflare/ui/layer-manager";
import { TooltipProvider } from "@insightflare/ui/tooltip";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AddCardDialog } from "@/components/dashboard/custom-dashboards/add-card-dialog";
import type { SourceCatalog } from "@/components/dashboard/custom-dashboards/source-catalog";
import type * as dashboardApi from "@/lib/custom-dashboards/client/api";
import {
  createCanvasDashboard,
  DashboardRequestError,
  getCanvasDashboard,
  listDashboards,
  updateCanvasDashboard,
} from "@/lib/custom-dashboards/client/api";
import { DASHBOARD_LIMITS } from "@/lib/custom-dashboards/contract/config";
import {
  type DashboardConfigV2,
  dashboardConfigV2Schema,
} from "@/lib/custom-dashboards/contract/config-v2";
import { cardFitsTeam } from "@/lib/custom-dashboards/editor/copy-card";
import { SOURCES } from "@/lib/custom-dashboards/presets/__tests__/answers";
import { getCardPreset } from "@/lib/custom-dashboards/presets/cards";
import {
  instantiateCardPreset,
  withFreshIds,
} from "@/lib/custom-dashboards/presets/instantiate";
import { getMessages } from "@/lib/i18n/messages";
import { navigateWithTransition } from "@/lib/page-transition";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/page-transition", async (original) => ({
  ...(await original<object>()),
  navigateWithTransition: vi.fn(),
}));
vi.mock("@/lib/router", async (original) => ({
  ...(await original<object>()),
  useRouter: () => ({}),
}));
vi.mock("@/lib/custom-dashboards/client/api", async (original) => {
  const real = await original<typeof dashboardApi>();
  const list = vi.fn();
  return {
    ...real,
    listDashboards: list,
    dashboardListQueryOptions: (userId: string, teamId: string | null) => ({
      queryKey: real.dashboardKeys.list(userId, teamId),
      queryFn: () => list(teamId),
    }),
    getCanvasDashboard: vi.fn(),
    createCanvasDashboard: vi.fn(),
    updateCanvasDashboard: vi.fn(),
  };
});

const messages = getMessages("en");
const copy = messages.customDashboards.addCard;
const card = (source: (typeof SOURCES)[keyof typeof SOURCES]) => {
  const built = instantiateCardPreset(
    getCardPreset("site-comparison")!,
    { source, baseline: { type: "site", siteId: "site-b" } },
    { title: "Mine" },
  );
  if (!built.ok) throw new Error(JSON.stringify(built.issues));
  return built.card;
};
const CARD = card(SOURCES.site);
const catalog: SourceCatalog = {
  teams: [
    { id: "team-a", name: "Team A" },
    { id: "team-z", name: "Team Z" },
  ],
  sites: ["site-a", "site-b"].map((id) => ({
    id,
    name: id,
    domain: `${id}.test`,
    teamId: "team-a",
  })),
  label: () => "",
  loading: false,
};
const config = (count: number): DashboardConfigV2 => {
  const cards = Array.from({ length: count }, () => withFreshIds(CARD));
  return dashboardConfigV2Schema.parse({
    version: 2,
    defaults: {},
    cards,
    layout: {
      baseColumns: 6,
      items: cards.map(({ id }) => ({ cardId: id, size: "fat" })),
    },
  });
};
const summary = (id: string, more: object = {}) => ({
  id,
  name: id,
  canEdit: true,
  ...more,
});

let root: Root | undefined;
beforeEach(() => {
  vi.mocked(listDashboards).mockImplementation(
    async (teamId) =>
      ({
        items:
          teamId === null
            ? [
                summary("here"),
                summary("mine"),
                summary("theirs", { canEdit: false }),
              ]
            : [summary("of-" + teamId)],
      }) as never,
  );
});
afterEach(async () => {
  await act(async () => root?.unmount());
  document.body.replaceChildren();
  vi.clearAllMocks();
});

async function open(cards = [{ card: CARD, size: "fat" as const }]) {
  const onOpenChange = vi.fn();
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
          <TooltipProvider>
            <AddCardDialog
              item={{ cards, name: "Mine" }}
              open
              onOpenChange={onOpenChange}
              userId="user"
              currentId="here"
              catalog={catalog}
              dashboardHref={(id, teamId) => `/${teamId ?? "me"}/${id}`}
              messages={messages}
            />
          </TooltipProvider>
        </LayerManagerProvider>
      </QueryClientProvider>,
    ),
  );
  await vi.waitFor(() => expect(options()).toContain("of-team-a"));
  return onOpenChange;
}
const radios = () =>
  Array.from(
    document.querySelectorAll<HTMLButtonElement>('button[role="radio"]'),
  );
const nameOf = (radio: Element) => radio.closest("label")?.textContent ?? "";
const options = () => radios().map(nameOf);
const choose = (name: string) =>
  act(async () =>
    radios()
      .find((radio) => nameOf(radio) === name)!
      .click(),
  );
const confirm = () =>
  Array.from(document.querySelectorAll("button")).find(
    ({ textContent }) => textContent === copy.confirm,
  )!;

describe("adding a card to another dashboard", () => {
  it("offers the dashboards the viewer edits, and says which cannot take it", async () => {
    await open();
    expect(options()).toEqual([
      copy.newDashboard,
      "mine",
      "of-team-a",
      "of-team-z",
    ]);
    expect(
      radios()
        .filter(({ disabled }) => disabled)
        .map(nameOf),
    ).toEqual(["of-team-z"]);
    expect(document.body.textContent).toContain(copy.outOfTeam);
    expect(confirm().disabled).toBe(true);
  });

  it("saves a copy with ids of its own over the latest revision", async () => {
    const before = config(1);
    vi.mocked(getCanvasDashboard).mockResolvedValue({
      dashboard: { id: "mine", revision: 7, config: before },
    } as never);
    vi.mocked(updateCanvasDashboard).mockResolvedValue({
      dashboard: { id: "mine", name: "Mine", teamId: null },
    } as never);
    const onOpenChange = await open();
    await choose("mine");
    await act(async () => confirm().click());
    await vi.waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    const [id, input] = vi.mocked(updateCanvasDashboard).mock.calls[0]!;
    expect([id, input.expectedRevision]).toEqual(["mine", 7]);
    const saved = dashboardConfigV2Schema.parse(input.config);
    const added = saved.cards.at(-1)!;
    expect(saved.cards[0]).toEqual(before.cards[0]);
    expect(saved.layout.items.at(-1)).toEqual({
      cardId: added.id,
      size: "fat",
    });
    expect(added.title).toBe(CARD.title);
    const ids = (item: typeof CARD) => [
      item.id,
      ...item.queries.map((query) => query.id),
      ...item.transforms.map((step) => step.id),
    ];
    expect(ids(added).filter((each) => ids(CARD).includes(each))).toEqual([]);
    const { action } = vi.mocked(toast.success).mock
      .calls[0]![1] as unknown as {
      action: { onClick: () => void };
    };
    action.onClick();
    expect(navigateWithTransition).toHaveBeenCalledWith({}, "/me/mine");
  });

  it("saves several cards at once, or none", async () => {
    const two = [CARD, { ...CARD, title: "Second" }].map((card) => ({
      card,
      size: "fat" as const,
    }));
    vi.mocked(getCanvasDashboard).mockResolvedValue({
      dashboard: { id: "mine", revision: 7, config: config(1) },
    } as never);
    vi.mocked(updateCanvasDashboard).mockResolvedValue({
      dashboard: { id: "mine", name: "Mine", teamId: null },
    } as never);
    const onOpenChange = await open(two);
    const save = () =>
      Array.from(document.querySelectorAll("button")).find(
        ({ textContent }) => textContent === copy.confirmMany,
      )!;
    await choose("mine");
    await act(async () => save().click());
    await vi.waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    const [, input] = vi.mocked(updateCanvasDashboard).mock.calls[0]!;
    const { cards } = dashboardConfigV2Schema.parse(input.config);
    expect(cards.slice(1).map(({ title }) => title)).toEqual([
      CARD.title,
      "Second",
    ]);
    expect(new Set(cards.map(({ id }) => id)).size).toBe(3);

    vi.mocked(getCanvasDashboard).mockResolvedValue({
      dashboard: {
        id: "mine",
        revision: 8,
        config: {
          ...config(0),
          cards: Array(DASHBOARD_LIMITS.cards - 1).fill(CARD),
        },
      },
    } as never);
    await choose("mine");
    await act(async () => save().click());
    await vi.waitFor(() => expect(toast.error).toHaveBeenCalledWith(copy.full));
    expect(updateCanvasDashboard).toHaveBeenCalledTimes(1);
  });

  it("makes a new dashboard with nothing but the card", async () => {
    vi.mocked(createCanvasDashboard).mockResolvedValue({
      dashboard: { id: "new", name: "Mine", teamId: null },
    } as never);
    const onOpenChange = await open();
    await choose(copy.newDashboard);
    await act(async () => confirm().click());
    await vi.waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    const [input] = vi.mocked(createCanvasDashboard).mock.calls[0]!;
    expect(input).toMatchObject({
      teamId: null,
      name: "Mine",
      visibility: "private",
    });
    expect(dashboardConfigV2Schema.parse(input.config).cards).toHaveLength(1);
    expect(getCanvasDashboard).not.toHaveBeenCalled();
  });

  it.each([
    [
      new DashboardRequestError(409, "dashboard_revision_conflict", 8),
      copy.conflict,
    ],
    [
      new DashboardRequestError(403, "dashboard_source_out_of_scope"),
      messages.customDashboards.toasts.outOfScope,
    ],
    [new Error("offline"), messages.customDashboards.toasts.saveFailed],
  ])("stays open when saving fails: %s", async (error, text) => {
    vi.mocked(getCanvasDashboard).mockResolvedValue({
      dashboard: { id: "mine", revision: 7, config: config(0) },
    } as never);
    vi.mocked(updateCanvasDashboard).mockRejectedValue(error);
    const onOpenChange = await open();
    await choose("mine");
    await act(async () => confirm().click());
    await vi.waitFor(() => expect(toast.error).toHaveBeenCalledWith(text));
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(confirm().disabled).toBe(false);
  });

  it("leaves a full dashboard as it is", async () => {
    vi.mocked(getCanvasDashboard).mockResolvedValue({
      dashboard: {
        id: "mine",
        revision: 7,
        config: {
          ...config(0),
          cards: Array(DASHBOARD_LIMITS.cards).fill(CARD),
        },
      },
    } as never);
    await open();
    await choose("mine");
    await act(async () => confirm().click());
    await vi.waitFor(() => expect(toast.error).toHaveBeenCalledWith(copy.full));
    expect(updateCanvasDashboard).not.toHaveBeenCalled();
  });
});

describe("whether a team's dashboard may hold a card", () => {
  it.each([
    ["site", "team-a", true],
    ["sites", "team-a", true],
    ["team", "team-a", true],
    ["site", "team-z", false],
    ["sites", "team-z", false],
    ["team", "team-z", false],
  ] as const)("reads %s on %s: %s", (kind, teamId, fits) => {
    const query = CARD.queries[0]!;
    const reads = {
      ...CARD,
      queries: [{ ...query, source: SOURCES[kind] } as typeof query],
    };
    expect(cardFitsTeam(reads, teamId, catalog.sites)).toBe(fits);
    // A site the viewer cannot see is not vouched for.
    expect(cardFitsTeam(reads, teamId, [])).toBe(fits && kind === "team");
  });
});
