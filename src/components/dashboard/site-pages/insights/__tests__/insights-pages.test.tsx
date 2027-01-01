import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { LayerManagerProvider } from "@insightflare/ui/layer-manager";
import { TooltipProvider } from "@insightflare/ui/tooltip";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SiteAnnotationsProvider } from "@/components/dashboard/annotations/site-annotations-context";
import { InsightsClientPage } from "@/components/dashboard/site-pages/insights/insights-client-page";
import { TeamInsightsClientPage } from "@/components/dashboard/site-pages/insights/team-insights-client-page";
import {
  InsightsSection,
  useInsightSettings,
} from "@/components/dashboard/site-pages/settings/insights-section";
import { TimeZoneProvider } from "@/components/time-zone-provider";
import {
  fetchInsightDetail,
  fetchInsightFeed,
  fetchInsights,
  runInsights,
  saveInsightHandling,
  saveInsightSettings,
} from "@/lib/dashboard/client/data/insights";
import type { Locale } from "@/lib/i18n/config";
import { getMessages } from "@/lib/i18n/messages";
import type { InsightPage, InsightSettings } from "@/lib/insights/api";
import { insightDayAt } from "@/lib/insights/calendar";
import {
  demoInsightDetail,
  demoInsightFeed,
  demoInsightPage,
  requestDemoInsightRun,
  saveDemoInsightHandling,
  saveDemoInsightSettings,
} from "@/lib/insights/demo";
import { navigateWithTransition } from "@/lib/page-transition";
import { createAnnotation } from "@/lib/site-annotations/client/api";

const setCustomRange = vi.hoisted(() => vi.fn());
vi.mock("@/lib/dashboard/client/data/insights", async (original) => ({
  ...(await original<object>()),
  fetchInsights: vi.fn(),
  fetchInsightFeed: vi.fn(),
  saveInsightHandling: vi.fn(),
  fetchInsightDetail: vi.fn(),
  saveInsightSettings: vi.fn(),
  runInsights: vi.fn(),
}));
vi.mock("@/components/dashboard/shell/dashboard-query-provider", () => ({
  useDashboardQueryControls: () => ({ setCustomRange }),
}));
vi.mock("@/lib/router", async (original) => ({
  ...(await original<object>()),
  useRouter: () => ({}),
}));
vi.mock("@/lib/site-annotations/client/api", async (original) => ({
  ...(await original<object>()),
  createAnnotation: vi.fn(async () => ({})),
  listAnnotations: vi.fn(async () => ({ data: [], nextCursor: null })),
}));
vi.mock("@/lib/page-transition", () => ({ navigateWithTransition: vi.fn() }));

const SITE = "demo-site-001";
const OFF_SITE = "demo-site-006";
const messages = getMessages("en");
const copy = messages.insights;
let container: HTMLDivElement;
let root: Root;
let client: QueryClient;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  globalThis.window.history.replaceState(null, "", "/en/app/t/s/insights");
  vi.mocked(fetchInsights).mockImplementation(async (siteId, filters) =>
    demoInsightPage(siteId, filters),
  );
  vi.mocked(fetchInsightDetail).mockImplementation(async (siteId, id) =>
    demoInsightDetail(siteId, id)!,
  );
  vi.mocked(saveInsightSettings).mockImplementation(async (siteId, input) =>
    saveDemoInsightSettings(siteId, input),
  );
  vi.mocked(fetchInsightFeed).mockImplementation(
    async (teamIds, filters, { siteId, current, limit = 30 } = {}) =>
      demoInsightFeed(teamIds, siteId, { ...filters, current, limit }),
  );
  vi.mocked(saveInsightHandling).mockImplementation(
    async (_siteId, { id }, handling) => {
      saveDemoInsightHandling(id, handling);
      return { handling };
    },
  );
  vi.mocked(runInsights).mockImplementation(async (siteId) =>
    requestDemoInsightRun(siteId)!,
  );
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});
afterEach(async () => {
  await act(async () => root.unmount());
  client.clear();
  container.remove();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function render(children: ReactNode) {
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <TimeZoneProvider>
          <LayerManagerProvider>
            <TooltipProvider>{children}</TooltipProvider>
          </LayerManagerProvider>
        </TimeZoneProvider>
      </QueryClientProvider>,
    ),
  );
}
const shows = (text: string) =>
  vi.waitFor(
    async () => {
      await act(async () => {});
      expect(container.textContent).toContain(text);
    },
    { timeout: 5_000 },
  );
const button = (text: string) =>
  Array.from(container.querySelectorAll<HTMLElement>("button")).find((item) =>
    item.textContent?.includes(text),
  )!;
const page = (siteId = SITE, canManage = true) =>
  render(
    <InsightsClientPage
      locale="en"
      messages={messages}
      siteId={siteId}
      sitePath="/en/app/t/s"
      canManage={canManage}
    />,
  );
const settings = (values: Partial<InsightSettings>): InsightSettings => ({
  enabled: true,
  timeZone: "UTC",
  runSlot: 6,
  pending: null,
  lastDay: 20_000,
  lastRunAt: 1,
  failed: false,
  historyDays: 180,
  ...values,
});
/** Answers the list of changes; nothing is new. */
const answer = (values: Partial<InsightPage>) =>
  vi.mocked(fetchInsights).mockImplementation(async (_, { category }) => ({
    settings: settings({}),
    goals: {},
    next: null,
    ...values,
    items: category === "discovery" ? [] : (values.items ?? []),
  }));

describe("the insights page", () => {
  it("lists changes and opens one with its data", async () => {
    await page();
    await shows("Visitors: clearly up");
    expect(container.textContent).toContain("Main sourcereddit.com");
    expect(container.textContent).toContain("+155%");
    expect(container.textContent).toContain(
      "Conversion rate of goal Signup completed: clearly down",
    );
    await act(async () => button("Visitors: clearly up").click());
    await shows(copy.detail.course);
    expect(container.textContent).toContain("Visitors from reddit.com");
    await shows(copy.changes.bigger);
    const views = container.querySelectorAll<HTMLElement>(
      `table [role="button"][aria-label="${copy.detail.view}"]`,
    );
    await act(async () => views[1]!.click());
    expect(navigateWithTransition).toHaveBeenCalledWith(
      expect.anything(),
      "/en/app/t/s?filter[referrer.domain]=reddit.com",
    );
    const [{ from, to }] = setCustomRange.mock.calls[0]!;
    expect(to - from).toBe(86_400_000);

    const causes = container.querySelectorAll<HTMLElement>(
      `dl [role="button"][aria-label="${copy.detail.view}"]`,
    );
    await act(async () => causes[1]!.click());
    expect(navigateWithTransition).toHaveBeenLastCalledWith(
      expect.anything(),
      "/en/app/t/s?filter[page.path]=/blog/company-update",
    );
  });

  it("says when the details cannot be loaded", async () => {
    vi.mocked(fetchInsightDetail).mockRejectedValue(new Error("down"));
    await page();
    await shows("Visitors: clearly up");
    await act(async () => button("Visitors: clearly up").click());
    await shows(copy.detail.loadFailed);
  });

  it("reads an open insight again when an analysis has changed it", async () => {
    const [first] = demoInsightPage(SITE, { category: "traffic" }).items;
    answer({ items: [first!] });
    await page();
    await shows("Visitors: clearly up");
    await act(async () => button("Visitors: clearly up").click());
    await shows(copy.detail.course);
    expect(fetchInsightDetail).toHaveBeenCalledTimes(1);
    answer({ items: [{ ...first!, status: "recovered" }] });
    await act(async () => client.refetchQueries({ stale: true }));
    await shows(copy.status.recovered);
    await vi.waitFor(() =>
      expect(vi.mocked(fetchInsightDetail).mock.calls.length).toBeGreaterThan(
        1,
      ),
    );
  });

  it("reads its filters from the address", async () => {
    globalThis.window.history.replaceState(
      null,
      "",
      "/en/app/t/s/insights?category=event&status=nonsense",
    );
    await page();
    await shows("Count of event");
    expect(fetchInsights).toHaveBeenCalledWith(
      SITE,
      { category: "event" },
      expect.anything(),
    );
    expect(container.textContent).not.toContain("Visitors: clearly up");
  });

  it("lists new sources apart and leads to their visits", async () => {
    await page();
    await shows(copy.discoveries.title);
    expect(container.textContent).toContain("New referrer: perplexity.ai");
    expect(container.textContent).toContain("First seen in 180 days");
    await act(async () =>
      container
        .querySelector<HTMLElement>(
          `[aria-label^="${copy.discoveries.view} · "]`,
        )!
        .click(),
    );
    expect(navigateWithTransition).toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining("perplexity.ai"),
    );
  });

  it("shows only new sources when asked for them", async () => {
    globalThis.window.history.replaceState(
      null,
      "",
      "/en/app/t/s/insights?category=discovery",
    );
    await page();
    await shows("New referrer: perplexity.ai");
    expect(container.querySelector('[role="group"]')).toBeNull();
  });

  it("offers to turn insights on, but only to managers", async () => {
    // Other settings alone do not find anything.
    saveDemoInsightSettings(OFF_SITE, { enabled: false, timeZone: "UTC" });
    await page(OFF_SITE, false);
    await shows(copy.offManagers);
    expect(requestDemoInsightRun(OFF_SITE)).toBeNull();
    expect(button(copy.turnOn)).toBeUndefined();
    await page(OFF_SITE);
    await act(async () => button(copy.turnOn).click());
    expect(saveInsightSettings).toHaveBeenCalledWith(
      OFF_SITE,
      expect.objectContaining({ enabled: true }),
    );
    await shows("Visitors: clearly up");
  });

  it("analyzes on request", async () => {
    await page();
    await shows(copy.analyze);
    await act(async () => button(copy.analyze).click());
    expect(runInsights).toHaveBeenCalledWith(SITE);
    await act(async () => button(copy.openSettings).click());
    expect(navigateWithTransition).toHaveBeenCalledWith(
      expect.anything(),
      "/en/app/t/s/settings?section=insights",
    );
  });

  it.each([
    [{ pending: "history", lastDay: null }, copy.preparing],
    [{ failed: true }, copy.failed],
    [{ failed: true, pending: "history", lastDay: null }, copy.failed],
    [{ historyDays: 30 }, "About 5 more days of data"],
    [{ historyDays: 40 }, copy.short],
    [{ historyDays: 40 }, copy.empty],
    [{}, copy.empty],
  ] as const)("tells about %o", async (values, text) => {
    answer({ settings: settings(values) });
    await page();
    await shows(text);
  });

  it("says that it starts by itself when there is no data yet", async () => {
    answer({ settings: null });
    await page();
    await shows(copy.notStarted);
    await shows(copy.analyze);
    expect(container.textContent).not.toContain(copy.empty);
    expect(button(copy.turnOn)).toBeUndefined();
    expect(button(copy.analyze)).toHaveProperty("disabled", true);
  });

  it("does not claim that nothing happened before it has looked", async () => {
    answer({ settings: settings({ historyDays: 30 }) });
    await page();
    await shows("About 5 more days of data");
    expect(container.textContent).not.toContain(copy.empty);
  });

  it("keeps earlier results after being turned off", async () => {
    const { items } = demoInsightPage(SITE, {});
    answer({ settings: settings({ enabled: false }), items });
    await page();
    await shows(copy.offNote);
    await shows("Visitors: clearly up");
    expect(button(copy.turnOn)).toBeDefined();
  });

  it("waits for a click after a further page has failed", async () => {
    const { items } = demoInsightPage(SITE, {});
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(private readonly notify: (entries: object[]) => void) {}
        observe() {
          this.notify([{ isIntersecting: true }]);
        }
        unobserve() {}
        disconnect() {}
      },
    );
    let isDown = true;
    vi.mocked(fetchInsights).mockImplementation(
      async (_site, _filters, { cursor } = {}) => {
        if (cursor && isDown) throw new Error("down");
        return {
          settings: settings({}),
          items: cursor ? items.slice(1, 2) : items.slice(0, 1),
          goals: {},
          next: cursor ? null : "next",
        };
      },
    );
    await page();
    await shows(copy.loadFailed);
    const calls = vi.mocked(fetchInsights).mock.calls.length;
    await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(fetchInsights).toHaveBeenCalledTimes(calls);
    isDown = false;
    await act(async () => button(messages.notificationCenter.refresh).click());
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(container.textContent).not.toContain(copy.loadFailed);
    });
    expect(fetchInsights).toHaveBeenCalledTimes(calls + 1);
  });

  it("can be read again after a failure", async () => {
    vi.mocked(fetchInsights).mockRejectedValueOnce(new Error("down"));
    await page();
    await shows(copy.loadFailed);
    await act(async () => button(messages.notificationCenter.refresh).click());
    await shows("Visitors: clearly up");
  });
});

describe("the order of insights", () => {
  it("counts days as the site does", async () => {
    const [item] = demoInsightPage(SITE, { category: "traffic" }).items;
    // At any time, the date of one of them is not that of UTC.
    const ago = (id: string, timeZone: string, days: number) => ({
      ...item!,
      id,
      timeZone,
      status: "recovered" as const,
      lastDay: insightDayAt(Date.now(), timeZone) - days,
    });
    answer({
      items: [
        ago("a", "Pacific/Pago_Pago", 7),
        {
          ...ago("b", "Pacific/Kiritimati", 8),
          signals: [{ ...item!.signals[0]!, metric: "bounceRate" as const }],
        },
      ],
    });
    await page();
    await shows(copy.groups.week);
    expect(
      Array.from(container.querySelectorAll("section[aria-labelledby]")).map(
        (section) => [
          section.querySelector("h2")!.textContent,
          Array.from(
            section.querySelectorAll('[role="group"]'),
            (card) =>
              card.querySelector('[data-slot="card-title"]')?.textContent,
          ),
        ],
      ),
    ).toEqual([
      [copy.groups.week, ["Visitors: clearly up"]],
      [copy.groups.month, ["Bounce rate: clearly up"]],
    ]);
  });

  it("starts with what is going on and leaves the rest to the time", async () => {
    await page();
    await shows("Visitors: clearly up");
    const groups = () =>
      Array.from(container.querySelectorAll("section[aria-labelledby]"))
        .map((section) => [
          section.querySelector("h2")!.textContent,
          section.querySelectorAll('[role="group"]').length,
        ])
        .filter(([title]) => title !== copy.discoveries.title);
    const { items } = demoInsightPage(SITE, {});
    const before = groups();
    expect(before.map(([title]) => title)).toEqual([
      copy.groups.open,
      copy.groups.week,
      copy.groups.month,
    ]);
    expect(before.reduce((sum, [, count]) => sum + Number(count), 0)).toBe(
      items.length,
    );
    // A decision leaves the card where it is.
    answer({
      items: items.map((item) => ({ ...item, handling: "ignored" as const })),
    });
    await act(async () => client.refetchQueries({ stale: true }));
    await shows(copy.handling.ignored);
    expect(groups()).toEqual(before);
  });
});

describe("insights that are read later", () => {
  it("have placeholders where they will be", async () => {
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(private readonly tell: (entries: object[]) => void) {}
        observe(target: Element) {
          const boundingClientRect = target.getBoundingClientRect();
          queueMicrotask(() =>
            this.tell([{ target, isIntersecting: true, boundingClientRect }]),
          );
        }
        disconnect() {}
      },
    );
    const { items } = demoInsightPage(SITE, {});
    let more: (() => void) | undefined;
    vi.mocked(fetchInsights).mockImplementation(
      async (_siteId, _filters, { cursor } = {}) => {
        if (cursor) await new Promise<void>((resolve) => (more = resolve));
        return {
          settings: settings({}),
          items: cursor ? items.slice(3) : items.slice(0, 3),
          goals: {},
          next: cursor ? null : "1.a",
        };
      },
    );
    await page();
    await shows("Visitors: clearly up");
    const cards = () => container.querySelectorAll('[role="group"]').length;
    const placeholders = () =>
      container.querySelectorAll('[data-slot="card"][aria-hidden="true"]');
    const settle = (check: () => void) =>
      vi.waitFor(
        async () => {
          await act(async () => {});
          check();
        },
        { timeout: 5_000 },
      );
    await settle(() => expect(placeholders().length).toBeGreaterThan(0));
    expect(cards()).toBe(3);
    // They also fill up the last row of the last group.
    const sections = container.querySelectorAll("section[aria-labelledby]");
    const last = sections[sections.length - 1]!;
    expect(last.contains(placeholders()[0]!)).toBe(true);
    expect(last.querySelectorAll('[data-slot="card"]').length % 2).toBe(0);

    await act(async () => more!());
    await settle(() => expect(cards()).toBe(items.length));
    expect(placeholders()).toHaveLength(0);
  });
});

describe("decisions about an insight", () => {
  it("are made and taken back by managers", async () => {
    await page();
    await shows("Visitors: clearly up");
    await act(async () => button("Visitors: clearly up").click());
    await shows(copy.handling.markNormal);
    await act(async () => button(copy.handling.markNormal).click());
    expect(saveInsightHandling).toHaveBeenCalledWith(
      SITE,
      expect.objectContaining({ updatedAt: expect.any(Number) }),
      "normal",
    );
    await shows("Demo User marked this change as normal");
    await act(async () => button(copy.handling.undo).click());
    await shows(copy.handling.markNormal);

    const failed = vi.spyOn(toast, "error");
    vi.mocked(fetchInsights).mockClear();
    vi.mocked(saveInsightHandling).mockRejectedValueOnce(
      new Error("Request failed (409 /api/private/insights): changed"),
    );
    // Somebody else has decided in the meantime.
    const [item] = demoInsightPage(SITE, { category: "traffic" }).items;
    answer({
      items: [
        {
          ...item!,
          handling: "ignored",
          handledAt: Date.now(),
          handledBy: "Ada",
        },
      ],
    });
    await act(async () => button(copy.handling.ignore).click());
    await vi.waitFor(() =>
      expect(failed).toHaveBeenCalledWith(copy.handling.outdated),
    );
    expect(fetchInsights).toHaveBeenCalled();
    await shows("Ada ignored this change");
    expect(button(copy.handling.undo)).toBeDefined();
    expect(button(copy.handling.ignore)).toBeUndefined();
  });

  it("do not offer to call a new usual level normal", async () => {
    const [item] = demoInsightPage(SITE, { category: "traffic" }).items;
    answer({ items: [{ ...item!, status: "level", handling: null }] });
    await page();
    await shows("Visitors: clearly up");
    await act(async () => button("Visitors: clearly up").click());
    await shows(copy.handling.ignore);
    expect(button(copy.handling.markNormal)).toBeUndefined();
  });

  it("are only shown to others", async () => {
    const [item] = demoInsightPage(SITE, { category: "traffic" }).items;
    answer({
      items: [{ ...item!, handling: "ignored", handledAt: 1, handledBy: null }],
    });
    await page(SITE, false);
    await shows(copy.handling.ignored);
    await act(async () => button("Visitors: clearly up").click());
    await shows("A team member ignored this change");
    expect(button(copy.handling.undo)).toBeUndefined();
    expect(container.textContent).not.toContain(copy.handling.reason);
  });

  it("save the reason as an annotation of the first day", async () => {
    await render(
      <SiteAnnotationsProvider siteId={SITE} userId="user-1">
        <InsightsClientPage
          locale="en"
          messages={messages}
          siteId={SITE}
          sitePath="/en/app/t/s"
          canManage
        />
      </SiteAnnotationsProvider>,
    );
    await shows("Visitors: clearly up");
    await act(async () => button("Visitors: clearly up").click());
    await shows(copy.handling.reason);
    const input = container.querySelector<HTMLInputElement>(
      `input[placeholder="${copy.handling.reasonPlaceholder}"]`,
    )!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )!.set!.call(input, " New article ");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => button(copy.handling.reasonSave).click());
    const { startDay } = demoInsightPage(SITE, { category: "traffic" })
      .items[0]!;
    expect(createAnnotation).toHaveBeenCalledWith(SITE, {
      title: "New article",
      occurredAt: (startDay + 0.5) * 86_400_000,
    });
    await vi.waitFor(
      async () => {
        await act(async () => {});
        expect(input.value).toBe("");
      },
      { timeout: 5_000 },
    );
  });
});

describe("something that goes on right now", () => {
  it("is shown by the hour and as not over yet", async () => {
    await page("demo-site-003");
    await shows("Visitors: sudden rise");
    expect(container.textContent).toContain(copy.status.live);
    expect(container.textContent).toContain("Actual (last 3 h)");
    expect(container.textContent).toContain("Main sourcereddit.com");
    await act(async () => button("Visitors: sudden rise").click());
    await shows(copy.changes.live);
  });

  it("stands next to what the day before has found", async () => {
    const { items } = demoInsightPage("demo-site-003", {});
    const { hourly: _hourly, ...live } = items.find(({ live }) => live)!;
    const daily = demoInsightPage(SITE, { category: "traffic" }).items[0]!;
    answer({
      items: [{ ...daily, live: { ...live.live!, source: "lobste.rs" } }],
    });
    await page();
    await shows(copy.detail.now);
    expect(container.textContent).toContain(" · lobste.rs");
    expect(container.textContent).toContain(copy.status.live);
  });
});

describe("the insights of a team", () => {
  const sites = [
    { id: SITE, name: "Shop", slug: "shop" },
    { id: OFF_SITE, name: "Blog", slug: "blog" },
  ];
  const team = (canManage = true) =>
    render(
      <TeamInsightsClientPage
        locale="en"
        messages={messages}
        teamId="demo-team-001"
        teamPath="/en/app/t"
        sites={sites}
        canManage={canManage}
      />,
    );

  it("name the site and lead to its data", async () => {
    await team();
    await shows("Shop · ");
    await act(async () => button("Shop · ").click());
    await shows(copy.detail.course);
    await act(async () =>
      container
        .querySelector<HTMLElement>(
          `[role="button"][aria-label="${copy.detail.view}"]`,
        )!
        .click(),
    );
    expect(navigateWithTransition).toHaveBeenCalledWith(
      expect.anything(),
      expect.stringMatching(/^\/en\/app\/t\/shop/u),
    );
  });

  it("can be turned on and off for many sites together", async () => {
    saveDemoInsightSettings(OFF_SITE, { enabled: false, timeZone: "UTC" });
    await team();
    await shows(copy.team.manage);
    await act(async () => button(copy.team.manage).click());
    const find = (text: string) =>
      Array.from(document.querySelectorAll<HTMLElement>("button")).find(
        (item) => item.textContent === text,
      )!;
    await vi.waitFor(() => expect(find(copy.team.allOn)).toBeDefined());
    expect(find(copy.team.save)).toHaveProperty("disabled", true);
    await act(async () => find(copy.team.allOn).click());
    await act(async () => find(copy.team.save).click());
    // The other one was on already.
    await vi.waitFor(() =>
      expect(vi.mocked(saveInsightSettings).mock.calls).toEqual([
        [
          OFF_SITE,
          { enabled: true, timeZone: expect.any(String), onlySwitch: true },
        ],
      ]),
    );
  });

  it("cannot be managed by members, and a failure can be tried again", async () => {
    vi.mocked(fetchInsightFeed).mockRejectedValueOnce(new Error("down"));
    await team(false);
    await shows(copy.loadFailed);
    await act(async () => button(messages.notificationCenter.refresh).click());
    await shows("Shop · ");
    expect(button(copy.team.manage)).toBeUndefined();
  });

  it("say that there is nothing", async () => {
    vi.mocked(fetchInsightFeed).mockResolvedValue({
      sites: [],
      items: [],
      goals: {},
      next: null,
    });
    await team();
    await shows(copy.team.empty);
  });
});

describe("the insight settings of a site", () => {
  let state: ReturnType<typeof useInsightSettings>;
  function Settings({ siteId }: { siteId: string }) {
    state = useInsightSettings(siteId, messages);
    return state.status === "ready" ? (
      <InsightsSection
        state={state}
        disabled={false}
        locale="en"
        messages={messages}
      />
    ) : null;
  }

  it("keeps edits until they are saved or discarded", async () => {
    await render(<Settings siteId={SITE} />);
    await shows(copy.settings.enable);
    expect(state.dirty).toBe(false);
    await act(async () =>
      container.querySelector<HTMLElement>("#insights-enabled")!.click(),
    );
    expect(state.draft.enabled).toBe(false);
    expect(state.dirty).toBe(true);
    await act(async () => state.discard());
    expect(state.dirty).toBe(false);

    await act(async () => state.edit({ runSlot: 20 }));
    await act(async () => state.save());
    expect(saveInsightSettings).toHaveBeenCalledWith(SITE, {
      enabled: true,
      timeZone: "UTC",
      runSlot: 20,
    });
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(state.dirty).toBe(false);
    });
    expect(state.draft.runSlot).toBe(20);
    expect(container.textContent).toContain("10:00");
  });

  it("starts without settings and keeps edits when saving fails", async () => {
    answer({ settings: null });
    vi.mocked(saveInsightSettings).mockRejectedValue(new Error("down"));
    await render(<Settings siteId="site-1" />);
    await shows(copy.settings.notAnalyzed);
    expect(state.draft).toMatchObject({ enabled: true, runSlot: undefined });
    expect(state.dirty).toBe(false);
    await act(async () => state.edit({ enabled: false }));
    await act(async () => state.save());
    expect(state.dirty).toBe(true);
  });

  it.each([
    ["en", "Schedule", "Time of analysis", "(UTC)"],
    ["zh", "分析计划", "分析时间", "（UTC）"],
    ["zh-tw", "分析排程", "分析時間", "（UTC）"],
    ["ja", "スケジュール", "分析時刻", "（UTC）"],
  ] as const)(
    "localizes schedule headings and time zone parentheses in %s",
    async (locale, scheduleTitle, timeLabel, expectedZone) => {
      const localeMessages = getMessages(locale);
      function LocalizedSettings() {
        const localState = useInsightSettings(SITE, localeMessages);
        return localState.status === "ready" ? (
          <InsightsSection
            state={localState}
            disabled={false}
            locale={locale}
            messages={localeMessages}
          />
        ) : null;
      }
      await render(<LocalizedSettings />);
      await shows(scheduleTitle);
      expect(container.textContent).toContain(timeLabel);
      expect(scheduleTitle).not.toBe(timeLabel);
      expect(container.textContent).toContain(expectedZone);
      if (locale !== "en") {
        expect(container.textContent).not.toContain("(UTC)");
      }
    },
  );
});

describe("insights localization edge cases", () => {
  it("avoids honorific on generic fallback in ja", async () => {
    const base = demoInsightPage(SITE, { category: "traffic" }).items[0]!;
    answer({
      items: [
        {
          ...base,
          handling: "ignored",
          handledBy: null,
          handledAt: Date.UTC(2026, 5, 10, 12),
        },
      ],
    });
    const jaMessages = getMessages("ja");
    await render(
      <InsightsClientPage
        locale="ja"
        messages={jaMessages}
        siteId={SITE}
        sitePath="/ja/app/t/s"
        canManage
      />,
    );
    await shows(jaMessages.insights.detail.show);
    await act(async () => button(jaMessages.insights.detail.show).click());
    await shows("チームメンバーが");
    expect(container.textContent).not.toContain("チームメンバーさん");
  });

  it.each([
    ["zh", "Alice 于 "],
    ["zh-tw", "Alice 於 "],
  ] as const)(
    "uses symmetric spacing around handledBy in %s",
    async (locale, expected) => {
      const base = demoInsightPage(SITE, { category: "traffic" }).items[0]!;
      answer({
        items: [
          {
            ...base,
            handling: "ignored",
            handledBy: "Alice",
            handledAt: Date.UTC(2026, 5, 10, 12),
          },
        ],
      });
      const localeMessages = getMessages(locale);
      await render(
        <InsightsClientPage
          locale={locale}
          messages={localeMessages}
          siteId={SITE}
          sitePath={`/${locale}/app/t/s`}
          canManage
        />,
      );
      await shows(localeMessages.insights.detail.show);
      await act(async () =>
        button(localeMessages.insights.detail.show).click(),
      );
      await shows(expected);
    },
  );

  it("shows before header when every signal uses the month window", async () => {
    const base = demoInsightPage(SITE, { category: "traffic" }).items[0]!;
    const monthSignal = {
      ...base.signals[0]!,
      window: "month" as const,
    };
    answer({
      items: [{ ...base, status: "trend", signals: [monthSignal] }],
    });
    await page();
    await shows(copy.detail.show);
    await act(async () => button(copy.detail.show).click());
    await shows(copy.detail.signals);
    const monthHeaders = Array.from(container.querySelectorAll("th")).map(
      (th) => th.textContent,
    );
    expect(monthHeaders).toContain(copy.detail.before);
    expect(monthHeaders).not.toContain(copy.detail.expected);
  });

  it("falls back to expected header for mixed-window signals", async () => {
    const base = demoInsightPage(SITE, { category: "traffic" }).items[0]!;
    const monthSignal = {
      ...base.signals[0]!,
      window: "month" as const,
    };
    const daySignal = {
      ...base.signals[0]!,
      metric: "page" as const,
      name: "/pricing",
      window: "day" as const,
    };
    answer({
      items: [{ ...base, status: "trend", signals: [monthSignal, daySignal] }],
    });
    await page();
    await shows(copy.detail.show);
    await act(async () => button(copy.detail.show).click());
    await shows(copy.detail.signals);
    const mixedHeaders = Array.from(container.querySelectorAll("th")).map(
      (th) => th.textContent,
    );
    expect(mixedHeaders).toContain(copy.detail.expected);
    expect(mixedHeaders).not.toContain(copy.detail.before);
  });
});
