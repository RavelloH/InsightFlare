import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { answerParts, cardSketches } from "@/lib/ai/answer-parts";
import {
  createDemoConversations,
  type DemoConversationOptions,
} from "@/lib/ai/conversation-client/demo-backend";
import type * as demoCards from "@/lib/ai/conversation-client/demo-cards";
import { readDemoCard } from "@/lib/ai/conversation-client/demo-cards";
import type {
  ConversationActionResult,
  ConversationEvent,
  ConversationPage,
} from "@/lib/ai/conversations";
import { parseMarkdown } from "@/lib/ai/markdown";
import {
  fetchOverview,
  fetchPages,
} from "@/lib/dashboard/client/data/overview";
import { fetchReferrers } from "@/lib/dashboard/client/data/referrers";
import { getMessages } from "@/lib/i18n/messages";

vi.mock("@/lib/dashboard/client/data/overview", () => ({
  fetchOverview: vi.fn(),
  fetchPages: vi.fn(),
}));
vi.mock("@/lib/dashboard/client/data/referrers", () => ({
  fetchReferrers: vi.fn(),
}));

vi.mock("@/lib/ai/conversation-client/demo-cards", async (original) => ({
  ...(await original<typeof demoCards>()),
  readDemoCard: vi.fn(),
}));

const messages = getMessages("en");
const { examples, demo } = messages.conversations;
const options: DemoConversationOptions = {
  messages,
  locale: "en",
  siteName: (id) => (id === "demo-site-002" ? "Shop" : undefined),
};
const page: ConversationPage = {
  siteId: "demo-site-002",
  from: 0,
  to: 86_400_000,
  filter: null,
  place: null,
  timeZone: "UTC",
};
const metrics = (views: number) => ({
  views,
  visitors: 40,
  sessions: 60,
  bounceRate: 0.25,
});

let saved: Map<string, string>;
beforeEach(() => {
  vi.useFakeTimers();
  vi.resetAllMocks();
  vi.mocked(readDemoCard).mockRejectedValue(new Error("offline"));
  saved = new Map();
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => void saved.set(key, value),
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const blankCard = (id: string) =>
  ({ id, datasets: [], reference: [], window: { timeZone: "UTC" } }) as never;
const finish = () => vi.advanceTimersByTimeAsync(60_000);
const created = (result: ConversationActionResult) => {
  if (!result.ok || !result.turn) throw new Error("refused");
  return { id: result.conversation.id, turnId: result.turn.id };
};

describe("conversations of the demo", () => {
  it("answers a preset question from the data of the demo", async () => {
    vi.mocked(fetchOverview).mockResolvedValue({
      ok: true,
      data: metrics(1_100),
      previousData: metrics(1_000),
    } as never);
    const backend = createDemoConversations(() => options);
    const events: ConversationEvent[] = [];
    const listener = {
      onEvent: (event: ConversationEvent) => events.push(event),
      onOpen: vi.fn(),
      onClose: vi.fn(),
    };
    const stop = backend.listen(listener);
    expect(listener.onOpen).toHaveBeenCalled();
    const { id, turnId } = created(
      await backend.create({
        question: examples.compare,
        page: { ...page, filter: 'geo.country eq "US"' },
      }),
    );
    expect(
      await backend.act(id, { action: "ask", question: "?", page }),
    ).toEqual({ ok: false, reason: "busy" });
    await finish();

    const { conversation, turns } = (await backend.detail(id))!;
    expect(conversation).toMatchObject({ running: false, unread: true });
    expect(turns[0]).toMatchObject({
      status: "done",
      steps: [{ state: "done", why: demo.why.compare }],
    });
    const text = turns[0]!.text;
    expect(text).toContain("Shop had **1,100** views in this period, +10%");
    const table = parseMarkdown(text)[1];
    expect(table).toMatchObject({
      type: "table",
      numeric: [false, true, true],
    });
    expect(await backend.output(id, turnId, turns[0]!.steps[0]!.id)).toContain(
      "sessions | sessions_before | bounce_rate | bounce_rate_before\n1100 | 1000 | 40 | 40 | 60 | 60 | 0.25 | 0.25",
    );
    expect(vi.mocked(fetchOverview).mock.calls[0]![2]!.root).not.toBeNull();

    // The events alone give the same text.
    let streamed = "";
    for (const event of events)
      if (event.type === "text") {
        expect(event.at).toBe(streamed.length);
        streamed += event.text;
      }
    expect(streamed).toBe(text);
    expect(events.at(-1)).toEqual({ type: "conversation", conversation });
    stop();
    const { length } = events;
    await backend.act(id, { action: "read" });
    expect(events).toHaveLength(length);
    expect((await backend.list()).conversations).toEqual([
      { ...conversation, unread: false },
    ]);
  });

  it("names sources and pages, and says when there is no data", async () => {
    vi.mocked(fetchOverview).mockResolvedValue({ data: metrics(5) } as never);
    vi.mocked(fetchReferrers).mockResolvedValue({
      data: { items: [{ referrer: "", sessions: 9 }] },
    } as never);
    vi.mocked(fetchPages).mockResolvedValue({
      tabs: { path: [{ label: "/a|b\\", views: 7 }] },
    } as never);
    const backend = createDemoConversations(() => options);
    const answerTo = async (question: string, siteId: string | null) => {
      const { id } = created(
        await backend.create({ question, page: { ...page, siteId } }),
      );
      await finish();
      return (await backend.detail(id))!.turns[0]!.text;
    };
    expect(await answerTo(examples.compare, null)).toContain(
      "Corporate Website had **5** views in this period. There is nothing",
    );
    expect(await answerTo(examples.sources, null)).toContain("9 sessions");
    expect(await answerTo(examples.pages, "demo-site-002")).toContain(
      "| /a\\|b\\\\ | 7 |",
    );
    vi.mocked(fetchOverview).mockResolvedValue({ data: metrics(0) } as never);
    vi.mocked(fetchPages).mockResolvedValue({ tabs: { path: [] } } as never);
    for (const question of [examples.compare, examples.pages])
      expect(await answerTo(question, "demo-site-002")).toBe(
        "There is no data for Shop in this period.",
      );
    expect(await answerTo("Something else", null)).toContain(
      `- ${examples.pages}`,
    );
  });

  it("shows a card with the answer", async () => {
    vi.mocked(fetchReferrers).mockResolvedValue({
      data: { items: [{ referrer: "a.example", sessions: 9 }] },
    } as never);
    const card = blankCard("sources");
    vi.mocked(readDemoCard).mockResolvedValue(card);
    const backend = createDemoConversations(() => options);
    const { id } = created(
      await backend.create({ question: examples.sources, page }),
    );
    await finish();
    const [turn] = (await backend.detail(id))!.turns;
    expect(turn!.cards).toEqual([card]);
    expect(turn!.text).toMatch(/\[\[card:sources\]\]$/);
    expect(readDemoCard).toHaveBeenCalledWith(
      "sources",
      { title: demo.titles.sources, measure: messages.common.sessions },
      { id: "demo-site-002", name: "Shop" },
      page,
    );
  });

  it("combines cards for an overview", async () => {
    vi.mocked(fetchOverview).mockResolvedValue({
      data: metrics(1_100),
      previousData: metrics(1_000),
    } as never);
    vi.mocked(readDemoCard).mockImplementation(async (id) => blankCard(id));
    const backend = createDemoConversations(() => options);
    const { id } = created(
      await backend.create({ question: examples.summary, page }),
    );
    // One step after the other, like an agent that reads what it found.
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) {
      await vi.advanceTimersByTimeAsync(100);
      const { steps } = (await backend.detail(id))!.turns[0]!;
      seen.add(steps.map(({ tool, state }) => `${tool} ${state}`).join());
    }
    expect([...seen]).toEqual([
      "",
      "cli running",
      "cli done",
      "cli done,cli running",
      "cli done,cli done",
      "cli done,cli done,cards running",
      "cli done,cli done,cards done",
    ]);
    await finish();
    const [turn] = (await backend.detail(id))!.turns;
    expect(turn!.steps.map(({ why }) => why)).toEqual([
      demo.why.summary,
      demo.why.groups,
      demo.whyCards.summary,
    ]);
    expect(await backend.output(id, turn!.id, turn!.steps[2]!.id)).toContain(
      "Card views is ready.",
    );
    // Their places are known before the answer is complete.
    expect(cardSketches(turn!.steps).get("compare")).toEqual({
      title: demo.titles.compare,
      size: "fat",
    });
    const rows = answerParts(turn!.text).flatMap((part) =>
      "cards" in part ? [part.cards] : [],
    );
    expect(rows).toEqual([
      ["views", "visitors", "sessions", "bounceRate", "compare"],
      ["channels", "devices", "pages"],
    ]);
    // Every card that was read is shown.
    expect(turn!.cards.map((card) => card.id)).toEqual(rows.flat());
  });

  it("can be stopped, continued, asked again and renamed", async () => {
    const backend = createDemoConversations(() => options);
    const { id, turnId } = created(
      await backend.create({ question: "Hello", page }),
    );
    await vi.advanceTimersByTimeAsync(800);
    const stopped = await backend.act(id, { action: "stop", turnId });
    expect(stopped).toMatchObject({
      conversation: { running: false, unread: false },
      turn: { status: "stopped" },
    });
    await finish();
    expect((await backend.detail(id))!.turns[0]!.text).toBe(
      (stopped as { turn: { text: string } }).turn.text,
    );

    await backend.act(id, { action: "continue", turnId });
    expect(await backend.act(id, { action: "continue", turnId })).toEqual({
      ok: false,
      reason: "busy",
    });
    await finish();
    expect((await backend.detail(id))!.turns[0]).toMatchObject({
      status: "done",
      text: expect.stringContaining(demo.unknown),
    });
    expect(await backend.act(id, { action: "continue", turnId })).toEqual({
      ok: false,
      reason: "not_last",
    });
    const ask = { action: "ask" as const, question: "Again", page };
    expect(await backend.act(id, { ...ask, replaces: 99 })).toEqual({
      ok: false,
      reason: "not_last",
    });
    await backend.act(id, { ...ask, replaces: turnId });
    expect(
      (await backend.detail(id))!.turns.map(({ question }) => question),
    ).toEqual(["Again"]);
    expect(
      await backend.act(id, { action: "rename", title: "Mine" }),
    ).toMatchObject({ conversation: { title: "Mine" } });
  });

  it("is not ended by a request of the run before", async () => {
    let fail = (_: Error) => {};
    vi.mocked(fetchReferrers)
      .mockReturnValueOnce(
        new Promise((_, reject) => {
          fail = reject;
        }) as never,
      )
      .mockResolvedValue({
        data: { items: [{ referrer: "a.example", sessions: 9 }] },
      } as never);
    const backend = createDemoConversations(() => options);
    const { id, turnId } = created(
      await backend.create({ question: examples.sources, page }),
    );
    await vi.advanceTimersByTimeAsync(800);
    await backend.act(id, { action: "stop", turnId });
    await backend.act(id, { action: "continue", turnId });
    fail(new Error("offline"));
    await finish();
    expect((await backend.detail(id))!.turns[0]!.status).toBe("done");
  });

  it("goes on after the page is loaded again, until it is deleted", async () => {
    vi.mocked(fetchReferrers).mockRejectedValueOnce(new Error("offline"));
    const { id } = created(
      await createDemoConversations(() => options).create({
        question: examples.sources,
        page,
      }),
    );
    vi.mocked(fetchReferrers).mockRejectedValue(new Error("offline"));
    const backend = createDemoConversations(() => options);
    await finish();
    expect((await backend.detail(id))!.turns[0]).toMatchObject({
      status: "failed",
      failure: "interrupted",
    });
    await backend.remove(id);
    expect(await backend.detail(id)).toBeNull();
    expect(await backend.act(id, { action: "read" })).toEqual({
      ok: false,
      reason: "not_found",
    });
    await backend.create({ question: "Hello", page });
    await backend.remove(null);
    await finish();
    expect((await backend.list()).conversations).toEqual([]);
    expect(await backend.output(id, 1, "none")).toBe("");
  });

  it("leaves out what an older version of the page kept", async () => {
    saved.set(
      "insightflare-demo-conversations",
      JSON.stringify([
        [["old", { conversation: { id: "old" }, turns: [{ id: 1 }] }]],
        [],
        1,
      ]),
    );
    const backend = createDemoConversations(() => options);
    expect((await backend.list()).conversations).toEqual([]);
    expect(await backend.detail("old")).toBeNull();
  });

  it("works without storage", async () => {
    vi.stubGlobal("sessionStorage", undefined);
    const backend = createDemoConversations(() => options);
    created(await backend.create({ question: "Hello", page }));
    expect((await backend.list()).conversations).toHaveLength(1);
  });
});
