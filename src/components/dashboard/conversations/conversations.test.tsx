import { act, Fragment, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { LayerManagerProvider } from "@insightflare/ui/layer-manager";
import { TooltipProvider } from "@insightflare/ui/tooltip";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { GlobalPerceptionSearch } from "@/components/dashboard/search/global-search";
import type { ConversationListener } from "@/lib/ai/conversation-client/backend";
import type {
  AnswerCard,
  ConversationDetail,
  ConversationPage,
  ConversationTurn,
  ProposedChange,
} from "@/lib/ai/conversations";
import { getCardPreset } from "@/lib/custom-dashboards/presets/cards";
import { instantiateCardPreset } from "@/lib/custom-dashboards/presets/instantiate";
import { getMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";
import { registerPageTransitionHandler } from "@/lib/page-transition";

import { AnswerMarkdown } from "./answer-markdown";
import ConversationPanel from "./conversation-panel";
import { ConversationsPage } from "./conversations-page";
import {
  ConversationsProvider,
  useConversations,
} from "./conversations-provider";

const { backend, route, router } = vi.hoisted(() => ({
  backend: {
    list: vi.fn(),
    detail: vi.fn(),
    create: vi.fn(),
    act: vi.fn(),
    remove: vi.fn(),
    output: vi.fn(),
    listen: vi.fn(),
  },
  route: { pathname: "", search: "" },
  router: { push: vi.fn(), replace: vi.fn() },
}));
vi.mock("@/lib/ai/conversation-client/server-backend", () => ({
  serverConversations: backend,
}));
vi.mock("@/lib/dashboard-api/client/edge", async (original) => ({
  ...(await original<object>()),
  fetchAdminSites: vi.fn(async () => [
    { id: "site-1", name: "Shop", domain: "shop.test", projectSlug: "shop" },
    { id: "site-2", name: "Docs", domain: "docs.test" },
  ]),
}));
const saving = vi.hoisted(() => ({
  createGoal: vi.fn(),
  createFunnel: vi.fn(),
  createAnnotation: vi.fn(),
  createCanvasDashboard: vi.fn(),
}));
vi.mock("@/lib/dashboard/client/data/goals", async (original) => ({
  ...(await original<object>()),
  createGoal: saving.createGoal,
}));
vi.mock("@/lib/dashboard/client/data/funnels", async (original) => ({
  ...(await original<object>()),
  createFunnel: saving.createFunnel,
}));
vi.mock("@/lib/site-annotations/client/api", async (original) => ({
  ...(await original<object>()),
  createAnnotation: saving.createAnnotation,
}));
vi.mock("@/lib/custom-dashboards/client/api", async (original) => ({
  ...(await original<object>()),
  createCanvasDashboard: saving.createCanvasDashboard,
}));
vi.mock("@/lib/router", () => ({
  default: ({
    href,
    children,
    onClick,
    className,
  }: {
    href: string;
    children: ReactNode;
    onClick?: () => void;
    className?: string;
  }) => (
    <a
      href={href}
      className={className}
      onClick={(event) => {
        event.preventDefault();
        onClick?.();
      }}
    >
      {children}
    </a>
  ),
  usePathname: () => route.pathname,
  useRouter: () => router,
}));
vi.mock("@/lib/dashboard/client/history", async (original) => ({
  ...(await original<object>()),
  useLiveSearchParams: () => new URLSearchParams(route.search),
}));
vi.mock("@/components/dashboard/shell/dashboard-query-provider", () => {
  const window = {
    preset: "7d",
    from: Date.UTC(2026, 11, 21),
    to: Date.UTC(2026, 11, 28),
    interval: "day",
    timeZone: "UTC",
  };
  const filters = { version: 1, root: null };
  return {
    useDashboardTimeWindow: () => window,
    useDashboardQuery: () => ({ filters }),
    useDashboardTimeQuery: () => ({ range: "7d", window }),
  };
});
// Exit animations never finish without a real layout.
vi.mock("@insightflare/ui/auto-transition", () => ({
  AutoTransition: ({
    as,
    transitionKey,
    children,
  }: {
    as?: string;
    transitionKey?: string | number;
    children: ReactNode;
  }) =>
    as === "li" ? (
      <li>{children}</li>
    ) : (
      <Fragment key={transitionKey}>{children}</Fragment>
    ),
}));

const messages = getMessages("en");
const copy = messages.conversations;
const SITE = "site-1";

const conversation = {
  id: "c1",
  title: "How is traffic?",
  createdAt: 1,
  askedAt: 1,
  running: true,
  unread: false,
  siteId: SITE,
};
const turn: ConversationTurn = {
  id: 1,
  question: "How is traffic?",
  page: {
    siteId: SITE,
    from: 0,
    to: 86_400_000,
    filter: null,
    place: null,
    timeZone: "UTC",
  },
  status: "running",
  failure: null,
  cut: false,
  steps: [],
  text: "",
  cards: [],
  proposals: [],
  createdAt: 1,
  finishedAt: null,
  inputTokens: 0,
  cachedTokens: 0,
  outputTokens: 0,
};
const done: ConversationTurn = {
  ...turn,
  status: "done",
  text: "**Fine.**",
  steps: [
    {
      id: "s1",
      tool: "cli",
      why: "Look at the traffic",
      input: "traffic",
      state: "done",
    },
  ],
  inputTokens: 1_000,
  cachedTokens: 800,
  outputTokens: 50,
};

let root: Root, host: HTMLDivElement, client: QueryClient;
let listener: ConversationListener;
let stored: ConversationDetail | null;

function Panel() {
  const { panel, opened, begin } = useConversations();
  return (
    <>
      <button type="button" onClick={() => begin("How is traffic?")}>
        begin
      </button>
      <button
        type="button"
        onClick={() =>
          begin("Why?", { title: "Sources", metrics: [], detailed: false })
        }
      >
        chart
      </button>
      {panel && opened === undefined ? (
        <ConversationPanel panel={panel} />
      ) : null}
    </>
  );
}
const render = async (children: ReactNode = <Panel />) =>
  act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <LayerManagerProvider>
          <TooltipProvider>
            <ConversationsProvider
              locale="en"
              messages={messages}
              userId="u"
              isAdmin
              siteId={SITE}
              teams={[{ id: "t", name: "Acme", slug: "acme" }]}
              siteNames={new Map([[SITE, "Shop"]])}
            >
              {children}
            </ConversationsProvider>
          </TooltipProvider>
        </LayerManagerProvider>
      </QueryClientProvider>,
    ),
  );
const settle = () =>
  act(async () => {
    for (let i = 0; i < 5; i++)
      await new Promise((resolve) => setTimeout(resolve, 0));
  });
const labelled = (label: string) =>
  document.querySelector<HTMLElement>(`[aria-label="${label}"]`)!;
const button = (label: string) =>
  Array.from(document.querySelectorAll<HTMLElement>("button, a")).find(
    ({ textContent }) => textContent === label,
  )!;
const click = async (element: HTMLElement) => {
  await act(async () => element.click());
  await settle();
};
const field = () =>
  document.querySelector<HTMLTextAreaElement>(
    `textarea[placeholder="${copy.placeholder}"]`,
  )!;
const type = async (
  element: HTMLTextAreaElement | HTMLInputElement,
  value: string,
) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      Object.getPrototypeOf(element),
      "value",
    )!.set!.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const press = async (element: HTMLElement, key: string, more = {}) => {
  await act(async () => {
    element.dispatchEvent(
      new KeyboardEvent("keydown", {
        key,
        bubbles: true,
        cancelable: true,
        ...more,
      }),
    );
  });
  await settle();
};

beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  route.pathname = "/en/app/acme/shop";
  route.search = "";
  stored = null;
  for (const mock of [backend, router, saving].flatMap(Object.values))
    mock.mockReset();
  backend.list.mockImplementation(async () => ({
    available: true,
    conversations: stored ? [stored.conversation] : [],
  }));
  backend.detail.mockImplementation(async () => stored);
  backend.act.mockImplementation(async () => ({ ok: true, conversation }));
  backend.listen.mockImplementation((next: ConversationListener) => {
    listener = next;
    return () => {};
  });
  window.matchMedia = vi.fn((query: string) => ({
    matches: !query.includes("reduce"),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  })) as never;
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.restoreAllMocks();
  client.clear();
  host.remove();
});

describe("a conversation in the panel", () => {
  it("shows the answer while it is written", async () => {
    backend.create.mockImplementation(async () => {
      stored = { conversation, turns: [turn] };
      return { ok: true, conversation, turn };
    });
    await render();
    await click(button("begin"));
    expect(backend.create).toHaveBeenCalledWith({
      question: "How is traffic?",
      page: expect.objectContaining({ siteId: SITE, filter: null }),
    });
    expect(host.textContent).toContain(copy.steps.thinking);
    expect(labelled(copy.stop)).toBeTruthy();

    await act(async () =>
      listener.onEvent({
        type: "text",
        conversationId: "c1",
        turnId: 1,
        at: 0,
        text: "It is **up**",
      }),
    );
    await settle();
    expect(host.querySelector("strong")!.textContent).toBe("up");
    await act(async () => {
      listener.onEvent({ type: "turn", conversationId: "c1", turn: done });
      listener.onEvent({
        type: "conversation",
        conversation: { ...conversation, running: false, unread: true },
      });
    });
    await settle();
    expect(host.textContent).toContain("Fine.");
    expect(host.textContent).toContain("1,050 tokens");
    // Somebody looks at it, so it is read.
    expect(backend.act).toHaveBeenCalledWith("c1", { action: "read" });

    backend.output.mockResolvedValue("| views |");
    await click(button("Steps: 1"));
    await click(button("Look at the traffic"));
    expect(host.textContent).toContain("| views |");
    expect(backend.output).toHaveBeenCalledWith(
      "c1",
      1,
      "s1",
      expect.anything(),
    );
  });

  it("shows the cards of an answer where it names them", async () => {
    const metric = instantiateCardPreset(
      getCardPreset("traffic-trend")!,
      { source: { type: "site", siteId: SITE } },
      { title: "" },
    );
    if (!metric.ok) throw new Error(JSON.stringify(metric.issues));
    const answerCard = (id: string): AnswerCard => ({
      id,
      card: { ...metric.card, title: "Views this week" },
      size: "fat",
      window: { from: 0, to: 86_400_000, timeZone: "UTC", interval: "day" },
      sites: [{ id: SITE, name: "Shop" }],
      datasets: [],
      reference: [],
    });
    const writing: ConversationTurn = {
      ...turn,
      text: "Up.\n\n[[card:a]]\n[[card:b]]",
      steps: [
        {
          id: "s1",
          tool: "cards",
          why: "Draw it",
          input: '[{"id":"a","title":"On its way","size":"cube"}]',
          state: "running",
        },
      ],
    };
    backend.create.mockImplementation(async () => {
      stored = { conversation, turns: [writing] };
      return { ok: true, conversation, turn: writing };
    });
    await render();
    await click(button("begin"));
    expect(host.querySelectorAll("[data-answer-card]")).toHaveLength(2);
    expect(host.textContent).toContain("On its way");

    const finished: ConversationTurn = {
      ...done,
      text: `${writing.text}\n[[card:result]]\n[[card:gone]]`,
      cards: [
        ...["a", "b", "unused"].map(answerCard),
        // A dashboard could not read this one again.
        {
          ...answerCard("result"),
          card: {
            ...metric.card,
            title: "Worked out",
            queries: [],
            transforms: [],
          },
        },
      ],
    };
    // Without a connection it is read again while the charts still load.
    stored = {
      conversation: { ...conversation, running: false },
      turns: [finished],
    };
    await act(async () =>
      listener.onEvent({
        type: "turn",
        conversationId: "c1",
        turn: finished,
      }),
    );
    const add = `[aria-label="${copy.cards.add}"]`;
    // The charts load with the first card.
    const appears = (check: () => boolean) =>
      vi.waitFor(
        async () => {
          await settle();
          expect(check()).toBe(true);
        },
        { timeout: 20_000 },
      );
    await appears(() => host.querySelectorAll(add).length === 2);
    expect(host.querySelectorAll("[data-answer-card]")).toHaveLength(3);
    await appears(() => host.textContent!.includes("Worked out"));
    expect(host.querySelectorAll(add)).toHaveLength(2);
    expect(host.textContent).toContain("Views this week");
    expect(host.textContent).not.toContain("[[card");
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
    await click(labelled(copy.cards.addAll));
    const { titleMany } = messages.customDashboards.addCard;
    await appears(() => document.body.textContent!.includes(titleMany));
  }, 60_000);

  it("shows the last of two questions that are on their way", async () => {
    const answers: ((result: unknown) => void)[] = [];
    backend.create.mockImplementation(
      () => new Promise((resolve) => answers.push(resolve)),
    );
    const saved = () =>
      JSON.parse(sessionStorage.getItem("insightflare-conversation-panel:u")!);
    await render();
    await click(button("begin"));
    await click(button("begin"));
    answers[0]!({ ok: true, conversation, turn });
    await settle();
    expect(saved().id).toBeNull();
    expect(host.textContent).toContain(copy.steps.thinking);
    answers[1]!({
      ok: true,
      conversation: { ...conversation, id: "c2" },
      turn: { ...turn, id: 2 },
    });
    await settle();
    expect(saved().id).toBe("c2");
  });

  it("gives a refused question back", async () => {
    backend.create.mockResolvedValue({ ok: false, reason: "too_many" });
    await render();
    await click(button("begin"));
    expect(document.querySelector('[role="alert"]')!.textContent).toContain(
      "2 answers are in progress",
    );
    expect(field().value).toBe("How is traffic?");
    // It is still there after the panel was closed.
    await click(labelled(copy.close));
    expect(field()).toBeNull();
    await click(button("begin"));
    expect(field().value).toBe("How is traffic?");
  });

  it("asks about another project and time when they are chosen", async () => {
    stored = {
      conversation: { ...conversation, running: false },
      turns: [done],
    };
    sessionStorage.setItem(
      "insightflare-conversation-panel:u",
      JSON.stringify({ id: "c1", collapsed: false }),
    );
    await render();
    await settle();
    // Nothing takes the focus after the page was loaded again.
    expect(document.activeElement).not.toBe(field());
    await click(labelled(`${copy.context.site}: Shop`));
    await click(button("Docs"));
    const time = () =>
      Array.from(host.querySelectorAll<HTMLElement>("button")).find((item) =>
        item.getAttribute("aria-label")?.startsWith(copy.context.time),
      )!;
    await press(time(), "Enter");
    await click(
      Array.from(
        document.querySelectorAll<HTMLElement>('[role="menuitemradio"]'),
      ).find(({ textContent }) => textContent === messages.ranges.yesterday)!,
    );
    expect(time().textContent).toBe(messages.ranges.yesterday);
    await type(field(), "And yesterday?");
    await press(field(), "Enter", { shiftKey: true });
    expect(backend.act).not.toHaveBeenCalled();
    await press(field(), "Enter");
    expect(backend.act).toHaveBeenCalledWith("c1", {
      action: "ask",
      question: "And yesterday?",
      page: expect.objectContaining({ siteId: "site-2", filter: null }),
    });
    const { page } = backend.act.mock.lastCall![1] as {
      page: { from: number; to: number };
    };
    expect(page.to - page.from).toBe(86_400_000);
    expect(field().value).toBe("");
    // It stays for the next question, until all are asked about.
    await click(labelled(`${copy.context.site}: Docs`));
    await click(button(copy.context.allSites));
    await type(field(), "And all?");
    await press(field(), "Enter");
    expect(backend.act).toHaveBeenLastCalledWith("c1", {
      action: "ask",
      question: "And all?",
      page: expect.objectContaining({ siteId: null }),
    });
  });

  it("sends what is open in the dashboard, unless it is removed", async () => {
    route.pathname = "/en/app/acme/shop/pages";
    route.search = "pagePath=/pricing&secret=1";
    stored = {
      conversation: { ...conversation, running: false },
      turns: [done],
    };
    sessionStorage.setItem(
      "insightflare-conversation-panel:u",
      JSON.stringify({ id: "c1", collapsed: false }),
    );
    await render();
    await settle();
    const pageOf = () =>
      (backend.act.mock.lastCall![1] as { page: ConversationPage }).page;
    await type(field(), "How is it?");
    await press(field(), "Enter");
    expect(pageOf().place).toEqual({
      page: "pages",
      item: { kind: "page", name: "/pricing" },
    });
    await click(
      labelled(formatI18nTemplate(copy.context.remove, { name: "/pricing" })),
    );
    await type(field(), "How is it?");
    await press(field(), "Enter");
    expect(pageOf()).toMatchObject({ siteId: SITE, place: null });
  });

  it("asks about a chart, and shows which one", async () => {
    const page = {
      ...done.page,
      place: {
        page: "overview" as const,
        chart: { title: "Sources", metrics: [], detailed: false },
      },
    };
    backend.create.mockImplementation(async () => {
      stored = { conversation, turns: [{ ...done, page }] };
      return { ok: true, conversation, turn: stored.turns[0] };
    });
    await render();
    await click(button("chart"));
    expect(backend.create.mock.lastCall![0]).toMatchObject({
      question: "Why?",
      page: { siteId: SITE, place: page.place },
    });
    expect(host.querySelector("article p[title]")!.textContent).toContain(
      "Sources",
    );
  });

  it("goes to the page when something covers the panel", async () => {
    route.pathname = "/en/app/acme/shop/events";
    route.search = "detail=signup";
    backend.create.mockResolvedValue({ ok: true, conversation, turn });
    await render();
    await click(button("begin"));
    expect(router.push).toHaveBeenCalledWith("/en/app/conversations");
    expect(backend.create.mock.lastCall![0]).toMatchObject({
      page: { place: { page: "events", item: { name: "signup" } } },
    });
    expect(router.replace).toHaveBeenCalledWith("/en/app/conversations/c1", {
      scroll: false,
    });
    expect(field()).toBeNull();
  });

  it("changes the last question with what it was asked about", async () => {
    stored = {
      conversation: { ...conversation, running: false },
      turns: [{ ...done, status: "failed", failure: "no_credit" }],
    };
    sessionStorage.setItem(
      "insightflare-conversation-panel:u",
      JSON.stringify({ id: "c1", collapsed: false }),
    );
    await render();
    await settle();
    expect(host.textContent).toContain(copy.failures.credit);
    await click(button(copy.retry));
    expect(backend.act).toHaveBeenLastCalledWith("c1", {
      action: "continue",
      turnId: 1,
    });
    await click(labelled(copy.edit));
    const editor = host.querySelector<HTMLTextAreaElement>("article textarea")!;
    await type(editor, "How is speed?");
    await click(button(copy.askAgain));
    expect(backend.act).toHaveBeenLastCalledWith("c1", {
      action: "ask",
      question: "How is speed?",
      page: turn.page,
      replaces: 1,
    });
  });

  it("folds, and closes with Escape", async () => {
    stored = {
      conversation,
      turns: [{ ...turn, steps: [{ ...done.steps[0]!, state: "running" }] }],
    };
    sessionStorage.setItem(
      "insightflare-conversation-panel:u",
      JSON.stringify({ id: "c1", collapsed: false }),
    );
    await render();
    await settle();
    await click(labelled(copy.collapse));
    expect(field()).toBeNull();
    expect(labelled(copy.title).textContent).toContain("Look at the traffic");
    await click(labelled(copy.expand));
    await press(field(), "Escape");
    expect(labelled(copy.title)).toBeNull();
    expect(sessionStorage.getItem("insightflare-conversation-panel:u")).toBe(
      "null",
    );
  });

  it("says when no model service is connected", async () => {
    backend.list.mockResolvedValue({ available: false, conversations: [] });
    sessionStorage.setItem(
      "insightflare-conversation-panel:u",
      JSON.stringify({ id: null, collapsed: false }),
    );
    await render();
    await settle();
    expect(host.textContent).toContain(copy.notAvailable);
    expect(field()).toBeNull();
  });
});

describe("what an answer proposes", () => {
  const result = { from: 0, to: 86_400_000, counts: [200, 50] };
  const goal: ProposedChange = {
    kind: "goal",
    name: "Cart",
    filterDsl: 'page.path eq "/cart"',
    result,
  };
  const funnel: ProposedChange = {
    kind: "funnel",
    name: "Order",
    progressionScope: "visitor",
    conversionWindowMs: 24 * 3_600_000,
    steps: [
      { id: "step-1", name: "Cart", filterDsl: 'page.path eq "/cart"' },
      { id: "step-2", filterDsl: 'event.name eq "pay"' },
    ],
    result,
  };
  const annotation: ProposedChange = {
    kind: "annotation",
    name: "Release",
    description: "New shop",
    occurredAt: Date.UTC(2026, 11, 20, 14),
    timeZone: "UTC",
  };
  const show = async (change: ProposedChange) => {
    const site =
      change.kind === "dashboard" ? null : { id: SITE, name: "Shop" };
    const turnWith: ConversationTurn = {
      ...done,
      proposals: [{ id: "p", site, change, created: null }],
    };
    backend.create.mockResolvedValue({
      ok: true,
      conversation,
      turn: turnWith,
    });
    stored = { conversation, turns: [turnWith] };
    await render();
    await click(button("begin"));
  };
  const text = copy.proposals;
  const appears = (check: () => unknown) =>
    vi.waitFor(
      async () => {
        await settle();
        expect(check()).toBeTruthy();
      },
      { timeout: 20_000 },
    );
  const marked = (id: string, name: string) =>
    expect(backend.act).toHaveBeenCalledWith("c1", {
      action: "created",
      turnId: 1,
      proposalId: "p",
      created: { id, name },
    });

  it("saves a goal only when the user does", async () => {
    saving.createGoal.mockRejectedValueOnce(new Error("offline"));
    saving.createGoal.mockResolvedValue({ data: { goal: { id: "g1" } } });
    await show(goal);
    expect(host.textContent).toContain("50 of 200 sessions reach it (25%)");
    expect(saving.createGoal).not.toHaveBeenCalled();
    await click(button(text.create));
    expect(backend.act).not.toHaveBeenCalledWith(
      "c1",
      expect.objectContaining({ action: "created" }),
    );
    await click(button(text.create));
    expect(saving.createGoal).toHaveBeenLastCalledWith(
      SITE,
      expect.objectContaining({
        name: "Cart",
        filterDsl: 'page.path eq "/cart"',
      }),
    );
    marked("g1", "Cart");
    expect(host.textContent).toContain(text.created);
    expect(button(text.create)).toBeUndefined();
    expect(button(text.open).getAttribute("href")).toBe(
      "/en/app/acme/shop/goals?detail=g1",
    );
  });

  it("notes later what it could not note, without saving again", async () => {
    saving.createGoal.mockClear();
    saving.createGoal.mockResolvedValue({ data: { goal: { id: "g1" } } });
    await show(goal);
    backend.act.mockRejectedValue(new Error("offline"));
    await click(button(text.create));
    await appears(() => host.textContent?.includes(text.notNoted));
    backend.act.mockReset();
    backend.act.mockResolvedValue({ ok: true, conversation, turn: null });
    await click(button(copy.retry));
    marked("g1", "Cart");
    await settle();
    expect(host.textContent).not.toContain(text.notNoted);
    expect(saving.createGoal).toHaveBeenCalledTimes(1);
  }, 60_000);

  it("begins the editor of a funnel with it", async () => {
    saving.createFunnel.mockResolvedValue({ data: { funnel: { id: "f1" } } });
    for (const [hours, text] of [
      [36, "within 36 hours"],
      [168, "within 7 days"],
    ] as const) {
      await show({ ...funnel, conversionWindowMs: hours * 3_600_000 });
      expect(host.textContent).toContain(text);
    }
    await show(funnel);
    expect(host.textContent).toContain("within 1 day");
    await click(button(text.edit));
    const name = () =>
      Array.from(document.querySelectorAll("input")).find(
        ({ value }) => value === "Order",
      )!;
    await appears(name);
    const { form } = name();
    await type(name(), "Orders");
    await click(form!.querySelector<HTMLElement>("[type=submit]")!);
    expect(saving.createFunnel).toHaveBeenCalledWith(SITE, {
      name: "Orders",
      progressionScope: "visitor",
      conversionWindowMs: 24 * 3_600_000,
      steps: funnel.steps,
    });
    marked("f1", "Orders");
    expect(host.textContent).toContain("Orders");
  }, 60_000);

  it("saves an annotation after a change", async () => {
    saving.createAnnotation.mockResolvedValue({ id: "a1" });
    await show(annotation);
    await click(button(text.edit));
    const field = () =>
      Array.from(document.querySelectorAll("input")).find(
        ({ value }) => value === "Release",
      )!;
    await appears(field);
    await type(field(), "Release 2");
    await click(button(messages.siteAnnotations.save));
    expect(saving.createAnnotation).toHaveBeenCalledWith(SITE, {
      title: "Release 2",
      description: "New shop",
      occurredAt: annotation.occurredAt,
    });
    marked("a1", "Release 2");
    // It is on the charts, and has no page of its own.
    expect(button(text.open)).toBeUndefined();
  }, 60_000);

  it("saves cards as a dashboard of the user", async () => {
    const metric = instantiateCardPreset(
      getCardPreset("traffic-trend")!,
      { source: { type: "site", siteId: SITE } },
      { title: "" },
    );
    if (!metric.ok) throw new Error(JSON.stringify(metric.issues));
    saving.createCanvasDashboard.mockResolvedValue({
      dashboard: { id: "d1", name: "Board", teamId: null },
    });
    await show({
      kind: "dashboard",
      name: "Board",
      cards: [{ card: { ...metric.card, title: "Views" }, size: "fat" }],
    });
    expect(host.textContent).toContain("Views");
    await click(button(text.create));
    expect(saving.createCanvasDashboard).toHaveBeenCalledWith(
      expect.objectContaining({
        teamId: null,
        name: "Board",
        visibility: "private",
      }),
    );
    marked("d1", "Board");
    expect(button(text.open).getAttribute("href")).toBe(
      "/en/app/dashboards/d1",
    );
  });
});

describe("the page of conversations", () => {
  const at = (path: string) => {
    route.pathname = path;
    const id = path.split("/conversations/")[1] ?? null;
    return render(
      path.includes("/conversations") ? (
        <ConversationsPage id={id} />
      ) : (
        <Panel />
      ),
    );
  };

  it("moves to the address of the new conversation", async () => {
    backend.create.mockResolvedValue({ ok: true, conversation, turn });
    await at("/en/app/conversations");
    await settle();
    stored = { conversation, turns: [turn] };
    await click(button(copy.examples.pages));
    expect(router.replace).toHaveBeenCalledWith("/en/app/conversations/c1", {
      scroll: false,
    });
    // It stays in its place while the address follows, and after.
    const place = () => field().closest("[data-scrollbar-axis]");
    const before = place();
    expect(before).not.toBeNull();
    expect(document.querySelectorAll("article")).toHaveLength(1);
    await at("/en/app/conversations/c1");
    await settle();
    expect(place()).toBe(before);
    await at("/en/app/conversations");
    await settle();
    expect(document.querySelector("article")).toBeNull();
    const next = place();
    expect(next).not.toBe(before);
    // Coming back to it is a change like any other.
    await at("/en/app/conversations/c1");
    await settle();
    expect(place()).not.toBe(next);
  });

  it("opens from the panel like any other page", async () => {
    const navigate = vi.fn();
    const stop = registerPageTransitionHandler(navigate);
    sessionStorage.setItem(
      "insightflare-conversation-panel:u",
      JSON.stringify({ id: "c1", collapsed: false }),
    );
    stored = { conversation, turns: [done] };
    await render();
    await settle();
    await click(labelled(copy.openPage));
    stop();
    expect(navigate).toHaveBeenCalledWith(
      expect.objectContaining({ href: "/en/app/conversations/c1" }),
    );
  });

  it("names what a question was about only when that changes", async () => {
    const all = { ...done.page, siteId: null };
    stored = {
      conversation: { ...conversation, running: false },
      turns: [
        done,
        { ...done, id: 2 },
        { ...done, id: 3, page: all },
        // The site has been deleted since.
        { ...done, id: 4, page: { ...all, siteId: "gone" } },
        { ...done, id: 5, page: { ...done.page, place: { page: "browsers" } } },
        {
          ...done,
          id: 6,
          page: {
            ...done.page,
            place: { page: "geo", item: { kind: "country", name: "US" } },
          },
        },
      ],
    };
    await at("/en/app/conversations/c1");
    await settle();
    const lines = Array.from(
      host.querySelectorAll("article"),
      (article) => article.querySelector("p[title]")?.textContent,
    );
    expect(lines).toHaveLength(6);
    expect(lines[0]).toContain("Shop");
    expect(lines[1]).toBeUndefined();
    expect(lines[2]).toContain(copy.context.allSites);
    expect(lines[3]).not.toContain(copy.context.allSites);
    expect(lines[4]).toContain(messages.navigation.browsers);
    expect(lines[5]).toContain("United States");
  });

  it("tells ranges within a day apart, but not as the clock moves", async () => {
    const minute = 60_000;
    const range = (id: number, end: number, minutes: number) => ({
      ...done,
      id,
      page: {
        ...done.page,
        from: (end - minutes) * minute,
        to: end * minute,
      },
    });
    stored = {
      conversation: { ...conversation, running: false },
      turns: [range(1, 600, 30), range(2, 610, 30), range(3, 611, 60)],
    };
    await at("/en/app/conversations/c1");
    await settle();
    const lines = Array.from(
      host.querySelectorAll("article"),
      (article) => article.querySelector("p[title]")?.textContent,
    );
    expect(lines[0]).toContain("30");
    expect(lines[1]).toBeUndefined();
    expect(lines[2]).toBeTruthy();
    expect(lines[2]).not.toBe(lines[0]);
  });

  it("leaves an answer unread while the list covers it", async () => {
    const width = window.innerWidth;
    window.innerWidth = 390;
    try {
      stored = { conversation, turns: [turn] };
      await at("/en/app/conversations/c1");
      await settle();
      await click(
        host.querySelector<HTMLElement>(
          `[role="button"][aria-label="${copy.all}"]`,
        )!,
      );
      stored = {
        conversation: { ...conversation, running: false, unread: true },
        turns: [done],
      };
      await act(async () => client.invalidateQueries());
      await settle();
      expect(backend.act).not.toHaveBeenCalled();
      await click(labelled(copy.close));
      expect(backend.act).toHaveBeenCalledWith("c1", { action: "read" });
    } finally {
      window.innerWidth = width;
    }
  });

  it("groups the conversations by day and finds them by project", async () => {
    const now = Date.now();
    const list = Array.from({ length: 9 }, (_, index) => ({
      ...conversation,
      id: `c${index}`,
      title: `Question ${index}`,
      running: false,
      askedAt: now - index * 5 * 86_400_000,
      siteId: [SITE, "site-2", null][index % 3]!,
    }));
    backend.list.mockResolvedValue({ available: true, conversations: list });
    await at("/en/app/conversations");
    await settle();
    const groups = () =>
      Array.from(host.querySelectorAll("aside section"), (group) => [
        group.getAttribute("aria-label"),
        group.querySelectorAll("li").length,
      ]);
    expect(groups()).toEqual([
      [messages.ranges.today, 1],
      [messages.ranges.last7d, 1],
      [copy.earlier, 7],
    ]);
    // The examples are about all projects or about the one on the page.
    expect(button(copy.examples.pages)).toBeTruthy();
    await click(labelled(`${copy.context.site}: Shop`));
    await click(button(copy.context.allSites));
    expect(button(copy.examples.pages)).toBeUndefined();
    expect(button(copy.examples.overview)).toBeTruthy();
    const search = labelled(copy.search) as HTMLInputElement;
    await type(search, "docs");
    expect(host.querySelectorAll("aside li")).toHaveLength(3);
    await type(search, "nothing like it");
    expect(host.querySelector("aside")!.textContent).toContain(copy.noMatches);
  });

  it("goes back to the end of a long conversation", async () => {
    stored = {
      conversation: { ...conversation, running: false },
      turns: [done],
    };
    await at("/en/app/conversations/c1");
    await settle();
    expect(labelled(copy.toEnd)).toBeNull();
    const scroller = host
      .querySelector("article")!
      .closest<HTMLElement>("[data-scrollbar-axis]")!;
    Object.defineProperty(scroller, "scrollHeight", { value: 2_000 });
    Object.defineProperty(scroller, "clientHeight", { value: 500 });
    scroller.scrollTop = 0;
    await act(async () => void scroller.dispatchEvent(new Event("scroll")));
    await click(labelled(copy.toEnd));
    expect(scroller.scrollTop).toBe(2_000);
  });

  it("shows no examples without a model service", async () => {
    backend.list.mockResolvedValue({ available: false, conversations: [] });
    await at("/en/app/conversations");
    await settle();
    expect(button(copy.examples.pages)).toBeUndefined();
    expect(button(copy.openSettings).getAttribute("href")).toBe(
      "/en/app/manage/ai",
    );
  });

  it("leaves an answer in progress folded on the next page", async () => {
    stored = { conversation, turns: [turn] };
    await at("/en/app/conversations/c1");
    await settle();
    expect(host.textContent).toContain("How is traffic?");
    await at("/en/app");
    await settle();
    expect(labelled(copy.title)).toBeTruthy();
    expect(field()).toBeNull();
  });

  it("leaves nothing behind when there is nothing to wait for", async () => {
    stored = {
      conversation: { ...conversation, running: false },
      turns: [done],
    };
    await at("/en/app/conversations/c1");
    await settle();
    await at("/en/app");
    await settle();
    expect(labelled(copy.title)).toBeNull();
  });

  it("deletes all conversations after a confirmation", async () => {
    stored = {
      conversation: { ...conversation, running: false },
      turns: [done],
    };
    backend.remove.mockResolvedValue(undefined);
    await at("/en/app/conversations/c1");
    await settle();
    await press(
      labelled(`${messages.common.management}: ${copy.title}`),
      "Enter",
    );
    await click(
      Array.from(
        document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
      ).find(({ textContent }) => textContent === copy.deleteAll)!,
    );
    expect(backend.remove).not.toHaveBeenCalled();
    await click(button(copy.delete));
    expect(backend.remove).toHaveBeenCalledWith(null);
    expect(router.replace).toHaveBeenCalledWith("/en/app/conversations", {
      scroll: false,
    });
    expect(host.textContent).toContain(copy.gone);
  });
});

describe("an answer", () => {
  it("only links to pages of the dashboard", async () => {
    await render(
      <AnswerMarkdown
        text={
          "[a](https://evil.example/?q=1) [b](//evil.example) [c](javascript:x) [d](/en/app) <img src=x>"
        }
      />,
    );
    expect(
      Array.from(host.querySelectorAll("a"), (a) => a.getAttribute("href")),
    ).toEqual(["/en/app"]);
    expect(host.querySelector("img")).toBeNull();
    expect(host.textContent).toContain("<img src=x>");
  });
});

describe("asking from the search", () => {
  const search = async (label = messages.search.triggerAsk) => {
    await render(
      <>
        <GlobalPerceptionSearch
          locale="en"
          messages={messages}
          section="overview"
        />
        <Panel />
      </>,
    );
    await settle();
    await click(labelled(label));
    await settle();
    return document.querySelector<HTMLInputElement>('input[role="combobox"]')!;
  };
  const selected = () =>
    document.querySelector('[role="option"][aria-selected="true"]')
      ?.textContent;

  it("asks on Enter only when it reads like a question", async () => {
    backend.create.mockResolvedValue({ ok: true, conversation, turn });
    const input = await search();
    expect(input.placeholder).toBe(messages.search.placeholders.ask);
    await type(input, "nothing");
    expect(selected()).toBeUndefined();
    await press(input, "Enter");
    expect(backend.create).not.toHaveBeenCalled();
    await type(input, "How is traffic this week?");
    expect(selected()).toContain("How is traffic this week?");
    await press(input, "Enter");
    expect(backend.create).toHaveBeenCalledTimes(1);
    expect(labelled(copy.title)).toBeTruthy();
  });

  it("asks anything on Ctrl Enter", async () => {
    backend.create.mockResolvedValue({ ok: true, conversation, turn });
    const input = await search();
    await type(input, "nothing");
    await press(input, "Enter", { ctrlKey: true });
    expect(backend.create).toHaveBeenCalledWith(
      expect.objectContaining({ question: "nothing" }),
    );
  });

  it("stays as it was without a model service", async () => {
    backend.list.mockResolvedValue({ available: false, conversations: [] });
    const input = await search(messages.search.trigger);
    expect(input.placeholder).not.toBe(messages.search.placeholders.ask);
    await type(input, "How is traffic this week?");
    await press(input, "Enter", { ctrlKey: true });
    expect(document.body.textContent).not.toContain(copy.ask);
    expect(document.body.textContent).toContain(messages.search.empty);
    expect(backend.create).not.toHaveBeenCalled();
  });
});
