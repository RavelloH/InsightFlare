import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  applyToDetail,
  applyToList,
  ConversationCache,
  conversationKeys,
} from "@/lib/ai/conversation-client/cache";
import { serverConversations } from "@/lib/ai/conversation-client/server-backend";
import {
  failureText,
  groupConversations,
  isQuestion,
  nextPage,
  runningStep,
} from "@/lib/ai/conversation-client/text";
import type {
  ConversationDetail,
  ConversationEvent,
  ConversationPage,
  ConversationSummary,
  ConversationTurn,
} from "@/lib/ai/conversations";

const page: ConversationPage = {
  siteId: null,
  from: 0,
  to: 1,
  filter: null,
  place: null,
  timeZone: "UTC",
};
const summary = (
  id: string,
  more: Partial<ConversationSummary> = {},
): ConversationSummary => ({
  id,
  title: id,
  createdAt: 1,
  askedAt: 1,
  running: false,
  unread: false,
  siteId: null,
  ...more,
});
const turn = (
  id: number,
  more: Partial<ConversationTurn> = {},
): ConversationTurn => ({
  id,
  question: "?",
  page,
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
  ...more,
});
const detail = (...turns: ConversationTurn[]): ConversationDetail => ({
  conversation: summary("a", { running: true }),
  turns,
});
const text = (at: number, piece: string, turnId = 1): ConversationEvent => ({
  type: "text",
  conversationId: "a",
  turnId,
  at,
  text: piece,
});

describe("events of conversations", () => {
  it("keeps the list in order", () => {
    const list = {
      available: true,
      conversations: [
        summary("a", { askedAt: 2 }),
        summary("b", { askedAt: 1 }),
      ],
    };
    const ids = (event: ConversationEvent) =>
      applyToList(list, event).conversations.map(({ id }) => id);
    expect(
      ids({ type: "conversation", conversation: summary("b", { askedAt: 3 }) }),
    ).toEqual(["b", "a"]);
    expect(ids({ type: "deleted", conversationId: "a" })).toEqual(["b"]);
    expect(ids({ type: "deleted", conversationId: null })).toEqual([]);
    expect(applyToList(list, text(0, "x"))).toBe(list);
  });

  it("adds text once, and notices when some is missing", () => {
    const known = detail(turn(1, { text: "abc" }));
    const after = (event: ConversationEvent) =>
      event.type === "deleted" ? null : applyToDetail(known, event);
    expect(after(text(3, "de"))!.turns[0]!.text).toBe("abcde");
    expect(after(text(1, "bcd"))!.turns[0]!.text).toBe("abcd");
    expect(after(text(0, "ab"))).toBe(known);
    expect(after(text(4, "e"))).toBeNull();
    expect(after(text(0, "x", 2))).toBeNull();
    expect(
      after({ type: "turn", conversationId: "a", turn: turn(1) })!.turns,
    ).toEqual([turn(1)]);
  });
});

describe("the cache of conversations", () => {
  let client: QueryClient;
  let cache: ConversationCache;
  const key = conversationKeys.detail("u", "a");
  const known = () => client.getQueryData<ConversationDetail | null>(key);
  beforeEach(() => {
    client = new QueryClient();
    cache = new ConversationCache(client, "u");
  });

  it("applies what arrives while it reads", async () => {
    const read = cache.read("a", async () => {
      cache.apply(text(2, "c"));
      cache.apply({ type: "conversation", conversation: summary("a") });
      return detail(turn(1, { text: "ab" }));
    });
    expect(await read).toEqual({
      conversation: summary("a"),
      turns: [turn(1, { text: "abc" })],
    });
  });

  it("reads again when that was not enough, but not forever", async () => {
    let reads = 0;
    const fetch = (needed: number) => async () => {
      if (++reads < needed) cache.apply(text(9, "x"));
      return detail(turn(1));
    };
    await cache.read("a", fetch(2));
    expect(reads).toBe(2);
    reads = 0;
    await cache.read("a", fetch(100));
    expect(reads).toBe(3);
  });

  it("does not bring back what was deleted meanwhile", async () => {
    for (const conversationId of ["a", null])
      expect(
        await cache.read("a", async () => {
          cache.apply({ type: "deleted", conversationId });
          return detail(turn(1));
        }),
      ).toBeNull();
    expect(
      await cache.read("a", async () => {
        cache.apply({ type: "deleted", conversationId: "b" });
        cache.apply(text(0, "x"));
        return null;
      }),
    ).toBeNull();
    await expect(
      cache.read("a", () => Promise.reject(new Error("offline"))),
    ).rejects.toThrow("offline");
  });

  it("updates what is shown and asks for what is missing", () => {
    const invalidate = vi.spyOn(client, "invalidateQueries");
    cache.apply(text(0, "x"));
    expect(known()).toBeUndefined();
    client.setQueryData(key, detail(turn(1)));
    cache.apply(text(0, "x"));
    expect(known()!.turns[0]!.text).toBe("x");
    expect(invalidate).not.toHaveBeenCalled();
    cache.apply(text(5, "x"));
    expect(invalidate).toHaveBeenCalledWith(
      { queryKey: key },
      { cancelRefetch: false },
    );
    cache.apply({ type: "deleted", conversationId: "a" });
    expect(known()).toBeNull();
    client.setQueryData(key, detail(turn(1)));
    cache.apply({ type: "deleted", conversationId: null });
    expect(known()).toBeNull();
    cache.refresh();
    expect(invalidate).toHaveBeenCalledTimes(3);
  });

  it("takes over the result of an action", () => {
    const invalidate = vi.spyOn(client, "invalidateQueries");
    client.setQueryData(conversationKeys.list("u"), {
      available: true,
      conversations: [],
    });
    const conversation = summary("a", { running: true });
    cache.accept({ ok: true, conversation, turn: turn(1) });
    expect(known()!.turns.map(({ id }) => id)).toEqual([1]);
    expect(client.getQueryData(conversationKeys.list("u"))).toMatchObject({
      conversations: [conversation],
    });
    cache.accept({ ok: true, conversation, turn: turn(2) }, { replaced: 1 });
    expect(known()!.turns.map(({ id }) => id)).toEqual([2]);
    expect(invalidate).not.toHaveBeenCalled();
    // An event may already have brought something newer.
    client.setQueryData(key, detail(turn(2, { status: "done" })));
    cache.accept({ ok: true, conversation, turn: turn(2) });
    expect(known()!.turns[0]!.status).toBe("done");
    expect(invalidate).toHaveBeenCalledWith({ queryKey: key });
    cache.accept({ ok: false, reason: "busy" });
    expect(known()!.turns).toHaveLength(1);
  });

  it("does not take the state of an answer from an old response", () => {
    const listKey = conversationKeys.list("u");
    const finished = summary("a", { unread: true });
    client.setQueryData(listKey, {
      available: true,
      conversations: [finished],
    });
    client.setQueryData(key, {
      conversation: finished,
      turns: [turn(1, { status: "done" })],
    });
    const invalidate = vi.spyOn(client, "invalidateQueries");
    const old = summary("a", { running: true });
    cache.accept({ ok: true, conversation: old, turn: turn(1) });
    expect(known()!.conversation).toEqual(finished);
    expect(client.getQueryData(listKey)).toMatchObject({
      conversations: [finished],
    });
    expect(invalidate.mock.calls).toEqual([
      [{ queryKey: key }],
      [{ queryKey: listKey }],
    ]);
    // Renamed while it still ran.
    cache.accept(
      { ok: true, conversation: { ...old, title: "New" } },
      { renamed: true },
    );
    expect(known()!.conversation).toEqual({ ...finished, title: "New" });
    // And read before that, which only answers now.
    cache.accept({ ok: true, conversation: old });
    const renamed = { ...finished, title: "New", unread: false };
    expect(known()!.conversation).toEqual(renamed);
    expect(client.getQueryData(listKey)).toMatchObject({
      conversations: [renamed],
    });
  });

  it("does not bring back what was deleted in the meantime", () => {
    const listKey = conversationKeys.list("u");
    client.setQueryData(listKey, { available: true, conversations: [] });
    client.setQueryData(key, detail(turn(1)));
    const result = { ok: true as const, conversation: summary("a") };
    for (const conversationId of ["a", null]) {
      const since = cache.deletions;
      cache.apply({ type: "deleted", conversationId });
      expect(cache.accept({ ...result, turn: turn(2) }, { since })).toBe(false);
      expect(known()).toBeNull();
      expect(client.getQueryData(listKey)).toMatchObject({ conversations: [] });
    }
    const since = cache.deletions;
    cache.apply({ type: "deleted", conversationId: "b" });
    expect(cache.accept({ ...result, turn: turn(2) }, { since })).toBe(true);
    expect(known()!.turns).toHaveLength(1);
  });

  it("reads again when a question was asked during a read", async () => {
    client.setQueryData(key, detail(turn(1)));
    const pending = client.fetchQuery({
      queryKey: key,
      queryFn: () => new Promise<ConversationDetail>(() => {}),
    });
    pending.catch(() => {});
    const invalidate = vi.spyOn(client, "invalidateQueries");
    cache.accept({ ok: true, conversation: summary("a"), turn: turn(2) });
    expect(known()!.turns).toHaveLength(2);
    expect(invalidate.mock.calls).toEqual([[{ queryKey: key }]]);
  });

  it("keeps what happened while the list was read", async () => {
    const running = summary("a", { running: true });
    const done = summary("a", { unread: true });
    expect(
      await cache.readList(async () => {
        cache.apply({ type: "conversation", conversation: done });
        cache.apply({ type: "deleted", conversationId: "b" });
        return { available: true, conversations: [running, summary("b")] };
      }),
    ).toEqual({ available: true, conversations: [done] });
  });
});

describe("the conversations of the server", () => {
  const fetcher = vi.fn();
  const answer = (data: unknown, status = 200) =>
    fetcher.mockResolvedValueOnce(
      new Response(JSON.stringify({ data }), { status }),
    );
  beforeEach(() => {
    fetcher.mockReset();
    vi.stubGlobal("fetch", fetcher);
  });
  afterEach(() => vi.unstubAllGlobals());
  const calls = () =>
    fetcher.mock.calls.map(([url, init]) => [
      init.method,
      url,
      init.body && JSON.parse(init.body),
    ]);

  it("calls the routes and unpacks what they return", async () => {
    const PATH = "/api/private/ai/conversations";
    const list = { available: true, conversations: [] };
    answer(list);
    expect(await serverConversations.list()).toEqual(list);
    answer({ ok: false, reason: "busy" });
    expect(
      await serverConversations.create({ question: "Why?", page }),
    ).toEqual({ ok: false, reason: "busy" });
    answer({ ok: true });
    await serverConversations.act("a", { action: "read" });
    answer({ text: "| a |" });
    expect(await serverConversations.output("a", 3, "call/1")).toBe("| a |");
    answer({ deleted: true });
    await serverConversations.remove("a");
    answer({ deleted: true });
    await serverConversations.remove(null);
    expect(calls()).toEqual([
      ["GET", PATH, undefined],
      ["POST", PATH, { question: "Why?", page }],
      ["POST", `${PATH}/a`, { action: "read" }],
      ["GET", `${PATH}/a/turns/3/steps/call%2F1`, undefined],
      ["DELETE", `${PATH}/a`, undefined],
      ["DELETE", PATH, undefined],
    ]);
  });

  it("tells a conversation that is gone from one it could not read", async () => {
    answer(detail());
    expect(await serverConversations.detail("a")).toEqual(detail());
    answer(null, 404);
    expect(await serverConversations.detail("a")).toBeNull();
    answer(null, 500);
    await expect(serverConversations.detail("a")).rejects.toThrow("500");
  });
});

describe("listening to conversations", () => {
  class FakeSocket {
    static readonly OPEN = 1;
    static all: FakeSocket[] = [];
    readyState = 1;
    sent: string[] = [];
    closed = false;
    onopen = () => {};
    onclose = () => {};
    onmessage = (_: { data: string }) => {};
    constructor(readonly url: string) {
      FakeSocket.all.push(this);
    }
    send(data: string) {
      this.sent.push(data);
    }
    close() {
      this.closed = true;
      this.onclose();
    }
  }
  const latest = () => FakeSocket.all.at(-1)!;
  const listener = { onEvent: vi.fn(), onOpen: vi.fn(), onClose: vi.fn() };
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    FakeSocket.all = [];
    vi.stubGlobal("WebSocket", FakeSocket);
    vi.stubGlobal("window", {
      location: { origin: "https://insight.example.com" },
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("passes events on and connects again, less and less often", () => {
    const stop = serverConversations.listen(listener);
    expect(latest().url).toBe(
      "wss://insight.example.com/api/private/ai/conversations/socket",
    );
    latest().onopen();
    expect(listener.onOpen).toHaveBeenCalledTimes(1);
    latest().onmessage({ data: "pong" });
    const event = { type: "deleted", conversationId: null };
    latest().onmessage({ data: JSON.stringify(event) });
    expect(listener.onEvent.mock.calls).toEqual([[event]]);

    latest().close();
    expect(listener.onClose).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1_000);
    expect(FakeSocket.all).toHaveLength(2);
    latest().close();
    vi.advanceTimersByTime(1_000);
    expect(FakeSocket.all).toHaveLength(2);
    vi.advanceTimersByTime(1_000);
    expect(FakeSocket.all).toHaveLength(3);

    const last = latest();
    stop();
    expect(last.closed).toBe(true);
    expect(listener.onClose).toHaveBeenCalledTimes(2);
    last.onopen();
    last.onmessage({ data: JSON.stringify(event) });
    expect(listener.onOpen).toHaveBeenCalledTimes(1);
    expect(listener.onEvent).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(600_000);
    expect(FakeSocket.all).toHaveLength(3);
  });

  it("notices a connection that nobody answers on", () => {
    const stop = serverConversations.listen(listener);
    vi.advanceTimersByTime(25_000);
    expect(latest().sent).toEqual(["ping"]);
    latest().onmessage({ data: "pong" });
    vi.advanceTimersByTime(25_000);
    expect(latest().sent).toEqual(["ping", "ping"]);
    vi.advanceTimersByTime(25_000);
    expect(latest().closed).toBe(true);
    vi.advanceTimersByTime(1_000);
    expect(FakeSocket.all).toHaveLength(2);
    // This one never opens.
    latest().readyState = 0;
    vi.advanceTimersByTime(25_000);
    expect(latest().sent).toEqual([]);
    stop();
  });
});

describe("the words around a conversation", () => {
  it("explains why an answer failed", () => {
    expect(failureText("daily_limit")).toBe("daily_limit");
    expect(failureText("no_credit")).toBe("credit");
    expect(failureText("unauthorized")).toBe("setup");
    expect(failureText(null)).toBe("interrupted");
  });

  it("finds what the agent does now", () => {
    const step = (id: string, state: "running" | "done") => ({
      id,
      tool: "cli" as const,
      why: "",
      input: "",
      state,
    });
    expect(runningStep(undefined)).toBeUndefined();
    expect(
      runningStep({ steps: [step("a", "done"), step("b", "running")] })!.id,
    ).toBe("b");
  });

  it("goes on with the site of the question before where none is open", () => {
    const before = { page: { ...page, siteId: "s", filter: "x", to: 9 } };
    expect(nextPage({ ...page, to: 5 }, [before])).toEqual({
      ...page,
      siteId: "s",
      filter: "x",
      to: 5,
    });
    const open = { ...page, siteId: "other" };
    expect(nextPage(open, [before])).toBe(open);
    expect(nextPage(page, [{ page }])).toBe(page);
    expect(nextPage(page, [])).toBe(page);
    // It also goes on with what was open there, until something else is.
    const place = { page: "browsers" } as const;
    const there = { page: { ...before.page, place } };
    expect(nextPage(page, [there]).place).toBe(place);
    const dashboard = { ...page, place: { page: "dashboard" } as const };
    expect(nextPage(dashboard, [there])).toBe(dashboard);
  });

  it("tells questions from what people search for", () => {
    for (const question of [
      "How is traffic this week",
      "What happened",
      "bounce rate?",
      "本周访问量为什么下降",
      "哪个来源最多",
      "這週有多少訪客",
      "今週の訪問者はどう変わりましたか",
    ])
      expect(isQuestion(question), question).toBe(true);
    for (const words of [
      "",
      "why",
      "show pages",
      "pricing",
      "/docs/what",
      "跳出率",
      "whatsapp.com",
    ])
      expect(isQuestion(words), words).toBe(false);
  });

  it("groups conversations by the day of the user", () => {
    const at = (text: string) => Date.parse(text);
    const list = [
      ["a", "2026-12-31T00:30:00+08:00"],
      ["b", "2026-12-30T23:30:00+08:00"],
      ["c", "2026-12-25T10:00:00+08:00"],
      ["d", "2026-12-01T10:00:00+08:00"],
    ].map(([id, asked]) => summary(id!, { askedAt: at(asked!) }));
    const groups = (zone: string) =>
      groupConversations(list, at("2026-12-31T12:00:00+08:00"), zone).map(
        ({ key, items }) => [key, items.map(({ id }) => id).join("")],
      );
    expect(groups("Asia/Shanghai")).toEqual([
      ["today", "a"],
      ["yesterday", "b"],
      ["week", "c"],
      ["earlier", "d"],
    ]);
    // Both were before midnight there.
    expect(groups("UTC")).toEqual([
      ["yesterday", "ab"],
      ["week", "c"],
      ["earlier", "d"],
    ]);
    expect(groupConversations([], 0, "UTC")).toEqual([]);
  });
});
