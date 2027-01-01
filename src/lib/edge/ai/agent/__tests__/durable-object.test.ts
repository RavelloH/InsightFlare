import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  ConversationEvent,
  ConversationPage,
  ConversationTurn,
} from "@/lib/ai/conversations";
import { ConversationAgent } from "@/lib/edge/ai/agent/durable-object";
import { AGENT_SOCKET_LEASE_HEADER } from "@/lib/edge/ai/agent/socket";
import type { ChatMessage, MeteredChatResult } from "@/lib/edge/ai/chat-api";
import { DurableSqlHarness } from "@/lib/edge/ingest/__tests__/v2-harness";
import type { Env } from "@/lib/edge/types";

import { BLOG, createWorld, NOW, SHOP, TIME_ZONE, TODAY } from "./world";

const askChat = vi.hoisted(() => vi.fn());
vi.mock("@/lib/edge/ai/chat-api", async (load) => ({
  ...(await load<object>()),
  askChat,
}));
const readAgentConnection = vi.hoisted(() => vi.fn());
vi.mock("../connection", async (load) => ({
  ...(await load<object>()),
  readAgentConnection,
}));

const DAY = 86_400_000;
const realTimeout = setTimeout;
const PAGE: ConversationPage = {
  siteId: SHOP.id,
  from: TODAY - 6 * DAY,
  to: TODAY + DAY,
  filter: null,
  timeZone: TIME_ZONE,
  place: null,
};
const usage = { inputTokens: 100, cachedTokens: 40, outputTokens: 10 };
const says = (content: string, finishReason = "stop"): MeteredChatResult => ({
  ok: true,
  answer: { message: { role: "assistant", content }, finishReason, usage },
});
const calls = (
  ...list: Array<[name: string, args: object | string]>
): MeteredChatResult => ({
  ok: true,
  answer: {
    message: {
      role: "assistant",
      content: "",
      reasoning_content: "thinking",
      tool_calls: list.map(([name, args], i) => ({
        // The same in every answer, as some providers do.
        id: `call_${i}`,
        type: "function",
        function: {
          name,
          arguments: typeof args === "string" ? args : JSON.stringify(args),
        },
      })),
    },
    finishReason: "tool_calls",
    usage,
  },
});
const refused = (
  reason: Extract<MeteredChatResult, { ok: false }>["reason"],
): MeteredChatResult => ({ ok: false, reason, detail: "" });
const TRAFFIC = calls(["cli", { commands: "traffic", why: "Reads visits" }]);

describe("ConversationAgent", () => {
  let world: ReturnType<typeof createWorld>;
  let storage: DurableSqlHarness;
  let sockets: Array<{
    until: number;
    events: ConversationEvent[];
    closed?: number;
  }>;
  let agent: ConversationAgent;

  const createAgent = () => {
    const state = {
      storage,
      waitUntil: () => undefined,
      setWebSocketAutoResponse: vi.fn(),
      acceptWebSocket: vi.fn(),
      getWebSockets: () =>
        sockets.map((socket) => ({
          deserializeAttachment: () => ({ until: socket.until }),
          send: (text: string) =>
            socket.events.push(JSON.parse(text) as ConversationEvent),
          close: (code: number) => {
            socket.closed = code;
          },
        })),
    };
    return new ConversationAgent(
      state as unknown as DurableObjectState,
      {
        ...world.env,
        AI_AGENT_DO: {},
        AI_LEDGER_DO: {},
      } as unknown as Env,
    );
  };

  beforeEach(() => {
    vi.useFakeTimers({ now: NOW, shouldAdvanceTime: true });
    vi.stubGlobal("WebSocketRequestResponsePair", class {});
    world ??= createWorld();
    storage = new DurableSqlHarness();
    sockets = [{ until: NOW + 40 * DAY, events: [] }];
    agent = createAgent();
    readAgentConnection.mockResolvedValue({
      connection: {
        baseUrl: "https://api.example.com",
        model: "model",
        apiKey: "key",
        maxTokensField: "max_tokens",
      },
      dailyLimit: 1_000_000,
      userDailyLimit: 250_000,
      details: false,
    });
    askChat.mockReset();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  /** Fires the alarms that are due, and skips waiting. */
  const settle = async () => {
    while (storage.alarmAt !== null && storage.alarmAt <= Date.now()) {
      storage.alarmAt = null;
      const run = agent.alarm();
      let done = false;
      void run.finally(() => {
        done = true;
      });
      while (!done) {
        // Hashing takes real time, and queries have a deadline.
        await new Promise((resolve) => realTimeout(resolve, 10));
        await vi.advanceTimersByTimeAsync(500);
      }
      await run;
    }
  };
  const ask = async (question = "How many visits?", more: object = {}) => {
    const result = await agent.ask({
      userId: "owner",
      conversationId: null,
      question,
      page: PAGE,
      ...more,
    });
    if (!result.ok) throw new Error(result.reason);
    return { id: result.conversation.id, turnId: result.turn!.id };
  };
  const turnsOf = async (id: string) => (await agent.detail(id))!.turns;
  /** The messages of the nth request to the model. */
  const sent = (n: number) =>
    (askChat.mock.calls.at(n)![2] as { messages: ChatMessage[] }).messages;

  it("reads what it needs and answers", async () => {
    askChat
      .mockResolvedValueOnce(TRAFFIC)
      .mockResolvedValueOnce(
        calls([
          "run_js",
          { code: "r1.rows[0].views * 2", why: "Doubles the views" },
        ]),
      )
      .mockImplementationOnce(async (_env, _connection, request) => {
        request.onText("There were ");
        await vi.advanceTimersByTimeAsync(100);
        request.onText("many.");
        return says("There were many.");
      });
    const { id, turnId } = await ask();
    expect((await agent.list())[0]).toMatchObject({
      id,
      title: "How many visits?",
      running: true,
      unread: false,
      siteId: expect.any(String),
    });
    await settle();

    const [turn] = await turnsOf(id);
    expect(turn).toMatchObject({
      status: "done",
      text: "There were many.",
      inputTokens: 300,
      cachedTokens: 120,
      outputTokens: 30,
      steps: [
        { tool: "cli", why: "Reads visits", input: "traffic", state: "done" },
        { tool: "run_js", why: "Doubles the views", state: "done" },
      ],
    });
    const views = world.db
      .prepare(
        "SELECT COUNT(*) AS n FROM visits WHERE site_pk = 1 AND started_at >= ? AND started_at < ?",
      )
      .get(PAGE.from, NOW)!.n;
    const outputs = await Promise.all(
      turn!.steps.map((step) => agent.output(id, turnId, step.id)),
    );
    expect(outputs[0]).toContain(`\n${String(views)} | `);
    expect(outputs[1]).toBe(String(Number(views) * 2));
    expect(await agent.output(id, turnId, "other")).toBeNull();
    expect(await agent.output("other", turnId, turn!.steps[0]!.id)).toBeNull();

    // The model gets its own words back, and every call has its own result.
    const messages = sent(2);
    expect(messages.map(({ role }) => role)).toEqual([
      "system",
      "user",
      "assistant",
      "tool",
      "assistant",
      "tool",
    ]);
    expect(messages[2]).toMatchObject({ reasoning_content: "thinking" });
    const ids = messages.flatMap((m) =>
      m.role === "tool" ? [m.tool_call_id] : [],
    );
    expect(new Set(ids).size).toBe(2);
    expect(messages[1]!.content).toContain("now: 2026-12-27 22:00, Sunday");
    expect(messages[1]!.content).toContain('goal "Added", funnel "Buying"');
    expect(messages[1]!.content).toContain(
      "page: Shop, 2026-12-21..2026-12-27",
    );
    // Everyone has the same instructions, or no provider could cache them.
    expect(messages[0]!.content).not.toContain("Shop");

    const { events } = sockets[0]!;
    expect(events.filter(({ type }) => type === "text")).toEqual([
      { type: "text", conversationId: id, turnId, at: 0, text: "There were " },
    ]);
    expect(events.at(-2)).toMatchObject({
      type: "turn",
      turn: { status: "done", text: "There were many." },
    });
    expect(events.at(-1)).toMatchObject({
      type: "conversation",
      conversation: { running: false, unread: true },
    });
    await agent.markRead(id);
    expect((await agent.list())[0]!.unread).toBe(false);
  });

  it("goes on from the last step after the instance ended", async () => {
    askChat.mockResolvedValueOnce(TRAFFIC);
    askChat.mockImplementationOnce(() => new Promise(() => undefined));
    const { id } = await ask();
    storage.alarmAt = null;
    void agent.alarm();
    await vi.waitFor(() => expect(askChat).toHaveBeenCalledTimes(2));

    askChat.mockResolvedValueOnce(says("Done."));
    agent = createAgent();
    storage.alarmAt = NOW;
    await settle();
    expect((await turnsOf(id))[0]).toMatchObject({
      status: "done",
      text: "Done.",
      steps: [{ state: "done" }],
    });
    // What was read before is not read again.
    expect(askChat).toHaveBeenCalledTimes(3);
  });

  it("gives up on a step that always ends the instance", async () => {
    askChat.mockImplementation(() => new Promise(() => undefined));
    const { id, turnId } = await ask();
    for (let i = 1; i <= 3; i++) {
      agent = createAgent();
      void agent.alarm();
      await vi.waitFor(() => expect(askChat).toHaveBeenCalledTimes(i));
    }
    agent = createAgent();
    storage.alarmAt = NOW;
    await settle();
    expect((await turnsOf(id))[0]).toMatchObject({
      status: "failed",
      failure: "interrupted",
    });

    askChat.mockReset().mockResolvedValueOnce(says("Better."));
    expect(await agent.continue(id, turnId)).toMatchObject({ ok: true });
    await settle();
    expect((await turnsOf(id))[0]).toMatchObject({
      status: "done",
      failure: null,
      text: "Better.",
    });
    expect(await agent.continue(id, turnId)).toEqual({
      ok: false,
      reason: "not_last",
    });
  });

  it.each([
    [
      "counted",
      { inputTokens: 300_000, cachedTokens: 50_000, outputTokens: 1_000 },
    ],
    ["estimated", null],
  ])("asks whether to go on after many %s tokens", async (_name, used) => {
    const read = calls(["run_js", { code: "'數'.repeat(5_900)", why: "" }]);
    if (!read.ok) throw new Error();
    askChat.mockResolvedValue({
      ...read,
      answer: { ...read.answer, usage: used },
    });
    // Without an account of the provider the text that was sent counts.
    const { id, turnId } = await ask();
    await settle();
    const rounds = askChat.mock.calls.length;
    if (used) expect(rounds).toBe(2);
    expect(rounds).toBeLessThan(20);
    expect((await turnsOf(id))[0]).toMatchObject({
      status: "paused",
      usedTokens: true,
    });
    await agent.continue(id, turnId);
    await settle();
    expect(askChat.mock.calls.length).toBeGreaterThan(rounds);
    expect((await turnsOf(id))[0]).toMatchObject({
      status: "paused",
      usedTokens: true,
    });
  });

  it("asks whether to go on after 20 rounds", async () => {
    askChat.mockResolvedValue(
      calls(["run_js", { code: "1 + 1", why: "Counts" }]),
    );
    const { id, turnId } = await ask();
    await settle();
    expect(askChat).toHaveBeenCalledTimes(20);
    expect((await turnsOf(id))[0]).toMatchObject({
      status: "paused",
      usedTokens: false,
    });
    expect((await turnsOf(id))[0]!.steps).toHaveLength(20);
    askChat.mockResolvedValueOnce(says("Two."));
    await agent.continue(id, turnId);
    await settle();
    expect(askChat).toHaveBeenCalledTimes(21);
    expect((await turnsOf(id))[0]).toMatchObject({
      status: "done",
      text: "Two.",
    });
  });

  it("runs nothing again that failed, but what may be tried once more", async () => {
    const same = (code: string): [string, object] => [
      "run_js",
      { code, why: "Sum" },
    ];
    askChat
      .mockResolvedValueOnce(calls(same("nope")))
      .mockResolvedValueOnce(calls(same("nope")))
      .mockResolvedValueOnce(says("Done."));
    const { id } = await ask("Add them up");
    await settle();
    const { messages } = askChat.mock.calls.at(-1)![2] as {
      messages: { role: string; content: string }[];
    };
    const outputs = messages.flatMap(({ role, content }) =>
      role === "tool" ? [content] : [],
    );
    expect(outputs).toHaveLength(2);
    expect(outputs[0]).not.toContain("was not run");
    expect(outputs[1]).toContain("exactly the same failed before");
    expect((await turnsOf(id))[0]).toMatchObject({ status: "done" });
  });

  it("tries again when what was missing is there", async () => {
    const add = (): [string, object] => [
      "run_js",
      { code: "r1.rows.length", why: "Count" },
    ];
    askChat
      .mockResolvedValueOnce(calls(add()))
      .mockResolvedValueOnce(
        calls(["cli", { commands: "traffic", why: "Views" }]),
      )
      .mockResolvedValueOnce(calls(add()))
      .mockResolvedValueOnce(says("Done."));
    const { id } = await ask("Count them");
    await settle();
    expect((await turnsOf(id))[0]!.steps.map(({ state }) => state)).toEqual([
      "failed",
      "done",
      "done",
    ]);
  });

  it("stops and keeps what there is", async () => {
    askChat.mockResolvedValueOnce(TRAFFIC);
    askChat.mockImplementationOnce(async (_env, _connection, request) => {
      request.onText("Half an ans");
      await new Promise((resolve) =>
        request.signal.addEventListener("abort", resolve),
      );
      return refused("cancelled");
    });
    const { id, turnId } = await ask();
    storage.alarmAt = null;
    const run = agent.alarm();
    await vi.waitFor(async () =>
      expect((await turnsOf(id))[0]!.text).toBe("Half an ans"),
    );
    expect(await agent.stop(id, turnId)).toMatchObject({
      ok: true,
      conversation: { running: false, unread: false },
      turn: { status: "stopped", text: "Half an ans", steps: [{}] },
    });
    await run;
    expect((await turnsOf(id))[0]).toMatchObject({
      status: "stopped",
      text: "Half an ans",
    });
    expect(await agent.stop("other", turnId)).toEqual({
      ok: false,
      reason: "not_found",
    });

    // Going on writes the answer again instead of after the half.
    askChat.mockResolvedValueOnce(says("Whole."));
    await agent.continue(id, turnId);
    await settle();
    expect(sent(-1).at(-1)!.role).toBe("tool");
    expect((await turnsOf(id))[0]!.text).toBe("Whole.");
  });

  it("closes calls that never ran before the next question", async () => {
    askChat.mockResolvedValueOnce(TRAFFIC);
    const { id, turnId } = await ask();
    const { commit } = { commit: storage.sql.exec };
    // Stops right between the answer of the model and its call.
    storage.sql.exec = ((query: string, ...rest: never[]) => {
      const result = commit(query, ...rest);
      if (/rounds = rounds \+ 1/.test(query)) void agent.stop(id, turnId);
      return result;
    }) as typeof commit;
    await settle();
    storage.sql.exec = commit;
    expect((await turnsOf(id))[0]).toMatchObject({
      status: "stopped",
      steps: [{ state: "failed" }],
    });
    askChat.mockResolvedValueOnce(says("Next."));
    await ask("And now?", { conversationId: id });
    await settle();
    const roles = sent(-1).map(({ role }) => role);
    expect(roles).toEqual(["system", "user", "assistant", "tool", "user"]);
  });

  it("lets two answers run, and one for each conversation", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    askChat.mockImplementation(async () => {
      await gate;
      return says("Yes.");
    });
    const first = await ask("One");
    storage.alarmAt = null;
    const run = agent.alarm();
    await vi.waitFor(() => expect(askChat).toHaveBeenCalledTimes(1));
    // It starts at once, although an alarm is already running.
    await ask("Two");
    await vi.waitFor(() => expect(askChat).toHaveBeenCalledTimes(2));
    const more = { userId: "owner", question: "Three", page: PAGE };
    expect(await agent.ask({ ...more, conversationId: null })).toEqual({
      ok: false,
      reason: "too_many",
    });
    expect(await agent.ask({ ...more, conversationId: first.id })).toEqual({
      ok: false,
      reason: "busy",
    });
    expect(await agent.continue(first.id, first.turnId)).toEqual({
      ok: false,
      reason: "busy",
    });
    release();
    await run;
    expect((await agent.list()).map(({ running }) => running)).toEqual([
      false,
      false,
    ]);
  });

  it("replaces the last question only", async () => {
    askChat.mockResolvedValueOnce(TRAFFIC).mockResolvedValue(says("Yes."));
    const first = await ask("One");
    await settle();
    const second = await ask("Two", { conversationId: first.id });
    await settle();
    const change = {
      userId: "owner",
      conversationId: first.id,
      question: "Three",
      page: PAGE,
    };
    expect(await agent.ask({ ...change, replaces: first.turnId })).toEqual({
      ok: false,
      reason: "not_last",
    });
    await agent.ask({ ...change, replaces: second.turnId });
    await settle();
    expect((await turnsOf(first.id)).map((turn) => turn.question)).toEqual([
      "One",
      "Three",
    ]);
    expect(JSON.stringify(sent(-1))).not.toContain("\\nTwo");
  });

  it("tries again when the service is not there for a moment", async () => {
    askChat
      .mockImplementationOnce(async (_env, _connection, request) => {
        request.onText("Lost");
        return refused("unreachable");
      })
      .mockResolvedValueOnce(refused("rate_limited"))
      .mockResolvedValueOnce(says("Here."));
    const { id } = await ask();
    await settle();
    expect((await turnsOf(id))[0]).toMatchObject({
      status: "done",
      text: "Here.",
    });

    askChat.mockResolvedValue(refused("server_error"));
    await ask("Again", { conversationId: id });
    await settle();
    expect((await turnsOf(id))[1]).toMatchObject({
      status: "failed",
      failure: "server_error",
    });
  });

  it.each([
    [refused("user_limit"), { status: "failed", failure: "user_limit" }],
    [refused("cancelled"), { status: "failed", failure: "interrupted" }],
    [says(" "), { status: "failed", failure: "empty" }],
    [says("", "length"), { status: "failed", failure: "too_long" }],
    [says("Too lo", "length"), { status: "done", cut: true }],
  ] as Array<[MeteredChatResult, Partial<ConversationTurn>]>)(
    "ends the answer after %j",
    async (result, turn) => {
      askChat.mockResolvedValueOnce(result);
      const { id } = await ask();
      await settle();
      expect((await turnsOf(id))[0]).toMatchObject(turn);
    },
  );

  it("tells the model about calls that make no sense", async () => {
    askChat
      .mockResolvedValueOnce(
        calls(["cli", '{"commands": "traf'], ["search", {}]),
      )
      .mockResolvedValueOnce(says("Sorry."));
    const { id } = await ask();
    await settle();
    expect((await turnsOf(id))[0]!.steps).toMatchObject([
      { tool: "cli", state: "failed" },
      { tool: "other", state: "failed" },
    ]);
    const [a, b] = sent(1).slice(-2);
    expect(a!.content).toContain("arguments are not JSON");
    expect(b!.content).toContain("there is no tool search");
  });

  it("goes on in a new alarm before it runs out of queries", async () => {
    const wide = "traffic --by channel --and weekday";
    const commands = ["traffic", wide, "nonsense", wide, "traffic"].join("\n");
    askChat
      .mockResolvedValueOnce(calls(["cli", { commands, why: "" }]))
      .mockResolvedValueOnce(says("Done."));
    const alarm = vi.spyOn(agent, "alarm");
    const { id, turnId } = await ask();
    await settle();
    expect(alarm).toHaveBeenCalledTimes(2);
    const [turn] = await turnsOf(id);
    expect(turn).toMatchObject({ status: "done", steps: [{}] });
    // The model gets one output, in the order of its commands.
    const output = await agent.output(id, turnId, turn!.steps[0]!.id);
    expect(output!.match(/^(?:\[r\d\]|\$) .*/gm)).toEqual([
      "[r1] traffic",
      `[r2] ${wide}`,
      "$ nonsense",
      `[r3] ${wide}`,
      "[r4] traffic",
    ]);
    expect(sent(1).at(-1)!.content).toBe(output);
  });

  it("shows the cards of an answer, and keeps them when a later one changes", async () => {
    const chart = (id: string, title: string) => ({
      id,
      title,
      chart: "metric",
      data: { from: "traffic.views" },
    });
    // More than one alarm can read, and one of them is not there.
    const list = [
      { ...chart("bad", "Bad"), chart: "none" },
      ...["a", "b", "c", "d"].map((id) => ({
        ...chart(id, `First ${id}`),
        compare: true,
      })),
    ];
    askChat
      .mockResolvedValueOnce(calls(["cards", { cards: list, why: "Charts" }]))
      .mockResolvedValueOnce(
        says("Look:\n\n[[card:b]]\n\n[[card:a]]\n\n[[card:b]] [[card:none]]"),
      );
    const { id, turnId } = await ask();
    await settle();
    const [turn] = await turnsOf(id);
    expect(turn).toMatchObject({
      status: "done",
      steps: [{ tool: "cards", why: "Charts", state: "done" }],
    });
    expect(turn!.cards.map(({ card }) => card.title)).toEqual([
      "First b",
      "First a",
    ]);
    const output = await agent.output(id, turnId, turn!.steps[0]!.id);
    expect(output).toContain("card bad was not made");
    expect(output).toContain("[r4] card d");

    askChat
      .mockResolvedValueOnce(
        calls(["cards", { cards: [chart("a", "Second a")], why: "" }]),
      )
      .mockResolvedValueOnce(says("[[card:a]] [[card:b]]"))
      .mockResolvedValueOnce(calls(["cards", { cards: "[{", why: "" }]))
      .mockResolvedValueOnce(says("None."));
    await ask("Change the first", { conversationId: id });
    await settle();
    const titles = async () =>
      (await turnsOf(id)).map((item) =>
        item.cards.map(({ card }) => card.title),
      );
    expect(await titles()).toEqual([
      ["First b", "First a"],
      ["Second a", "First b"],
    ]);

    await ask("Something else", { conversationId: id });
    await settle();
    expect((await turnsOf(id)).at(-1)).toMatchObject({
      steps: [{ tool: "cards", state: "failed" }],
      cards: [],
    });
    await agent.remove(id);
    expect(storage.sql.exec("SELECT id FROM cards").toArray()).toEqual([]);
  });

  it("shows what it proposes, and that the user saved it", async () => {
    const goal = (name: string) => ({
      id: "g",
      kind: "goal",
      name,
      filter: 'page.path eq "/mug"',
    });
    const proposals = (names: string[]) =>
      calls(["propose", { proposals: names.map(goal), why: "Goal" }]);
    askChat
      .mockResolvedValueOnce(proposals(["First", "Mug"]))
      .mockResolvedValueOnce(says("Look."));
    const { id, turnId } = await ask("Track the mug");
    await settle();
    const [turn] = await turnsOf(id);
    expect(turn).toMatchObject({
      status: "done",
      steps: [{ tool: "propose", why: "Goal", state: "done" }],
      proposals: [{ id: "g", change: { name: "Mug" }, created: null }],
    });
    // Nothing of an answer that is still written can be saved.
    const running = sockets[0]!.events.flatMap((event) =>
      event.type === "turn" && event.turn.status === "running"
        ? event.turn.proposals
        : [],
    );
    expect(running).toEqual([]);

    // An answer that can go on may still make it again.
    const shown = async (status: string) => {
      storage.sql.exec(
        "UPDATE turns SET status = ? WHERE id = ?",
        status,
        turnId,
      );
      return (await turnsOf(id))[0]!.proposals.length;
    };
    expect(await shown("stopped")).toBe(0);
    expect(await shown("done")).toBe(1);

    const created = { id: "goal-1", name: "Mugs" };
    expect(await agent.markCreated("other", turnId, "g", created)).toEqual({
      ok: false,
      reason: "not_found",
    });
    await agent.markCreated(id, turnId, "g", created);
    // The first one counts.
    const again = await agent.markCreated(id, turnId, "g", {
      id: "goal-2",
      name: "Later",
    });
    expect(again).toMatchObject({
      ok: true,
      turn: { proposals: [{ created }] },
    });
    expect(sockets[0]!.events.at(-1)).toMatchObject({
      type: "turn",
      turn: { proposals: [{ created }] },
    });
    await agent.remove(id);
    expect(storage.sql.exec("SELECT id FROM proposals").toArray()).toEqual([]);
  });

  it("chooses the commands again when the user can read more", async () => {
    askChat
      .mockImplementationOnce(async () => {
        world.db.exec("UPDATE team_members SET role = 'admin'");
        return calls(["cli", { commands: "sites\nsites", why: "" }]);
      })
      .mockResolvedValueOnce(says("Two sites."));
    const { id, turnId } = await ask("Mine?", { userId: "member" });
    try {
      await settle();
    } finally {
      world.db.exec("UPDATE team_members SET role = 'member'");
    }
    const [turn] = await turnsOf(id);
    expect(turn!.status).toBe("done");
    const output = await agent.output(id, turnId, turn!.steps[0]!.id);
    expect(output!.match(/^Shop \|/gm)).toHaveLength(2);
  });

  it("begins the answer again that was stopped and continued at once", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    // The first one needs a while to notice, and another answer goes on.
    askChat
      .mockImplementationOnce(async () => {
        await gate;
        return refused("cancelled");
      })
      .mockImplementationOnce(() => new Promise(() => undefined))
      .mockResolvedValueOnce(says("Again."));
    const first = await ask("One");
    storage.alarmAt = null;
    void agent.alarm();
    await vi.waitFor(() => expect(askChat).toHaveBeenCalledTimes(1));
    await ask("Two");
    await vi.waitFor(() => expect(askChat).toHaveBeenCalledTimes(2));
    await agent.stop(first.id, first.turnId);
    await agent.continue(first.id, first.turnId);
    release();
    await vi.waitFor(async () =>
      expect((await turnsOf(first.id))[0]).toMatchObject({
        status: "done",
        text: "Again.",
      }),
    );
  });

  it("saves no question from before everything was deleted", async () => {
    let release!: () => void;
    const connection: unknown = await readAgentConnection();
    readAgentConnection.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve(connection);
        }),
    );
    const late = agent.ask({
      userId: "owner",
      conversationId: null,
      question: "Late?",
      page: PAGE,
    });
    await agent.wipe();
    release();
    expect(await late).toEqual({ ok: false, reason: "not_found" });
    expect(await agent.list()).toEqual([]);
    await ask("Next?");
    expect(await agent.list()).toHaveLength(1);
  });

  it("checks access again for every call", async () => {
    askChat.mockResolvedValueOnce(TRAFFIC).mockImplementationOnce(async () => {
      // An empty list would mean every site.
      world.db.exec(`UPDATE team_members SET site_ids_json = '["gone"]'`);
      return calls(
        ["cli", { commands: "traffic\nshow r1", why: "" }],
        ["run_js", { code: "r1.rows", why: "" }],
      );
    });
    askChat.mockResolvedValueOnce(says("Gone."));
    const { id, turnId } = await ask("Mine?", {
      userId: "member",
      page: { ...PAGE, siteId: BLOG.id, filter: 'geo.country eq "US"' },
    });
    try {
      await settle();
    } finally {
      world.db
        .prepare("UPDATE team_members SET site_ids_json = ?")
        .run(JSON.stringify([BLOG.id]));
    }
    const [turn] = await turnsOf(id);
    expect(turn!.steps.map(({ state }) => state)).toEqual([
      "done",
      "failed",
      "failed",
    ]);
    const outputs = await Promise.all(
      turn!.steps.map((step) => agent.output(id, turnId, step.id)),
    );
    expect(outputs[0]).toContain('filter: geo.country eq "US"');
    expect(outputs[1]).toContain("has no access to any site");
    expect(outputs[1]).toContain("no longer read the site of r1");
    expect(outputs[2]).toContain("Error");
  });

  it("sends nothing on that is no longer shared", async () => {
    const connection = await readAgentConnection();
    const share = (details: boolean) =>
      readAgentConnection.mockResolvedValue({ ...connection, details });
    const page = {
      ...PAGE,
      place: {
        page: "geo",
        item: { kind: "city", name: "Portland", country: "US" },
      },
    };
    const cities = calls([
      "cli",
      { commands: "traffic --by city", why: "Reads cities" },
    ]);
    askChat
      .mockResolvedValueOnce(says("There were many."))
      .mockResolvedValueOnce(cities)
      .mockResolvedValueOnce(says("Most were in Portland."))
      .mockResolvedValue(says("Yes."));
    const { id } = await ask();
    await settle();
    share(true);
    await ask("And here?", { conversationId: id, page });
    await settle();
    expect(JSON.stringify(sent(-1))).toContain("Hangzhou");
    await ask("Is that a lot?", { conversationId: id });
    await settle();
    expect(JSON.stringify(sent(-1))).toContain("Most were in Portland.");

    share(false);
    await ask("Are you sure?", { conversationId: id });
    await settle();
    const messages = sent(-1);
    expect(JSON.stringify(messages)).not.toMatch(/Portland|Hangzhou/);
    expect(
      messages.slice(1).map(({ role, content }) => [role, content]),
    ).toEqual([
      ["user", expect.stringContaining("How many visits?")],
      ["assistant", "There were many."],
      ["user", "And here?"],
      ["assistant", expect.stringContaining("no longer shared")],
      ["user", expect.stringContaining("Is that a lot?")],
      ["assistant", expect.stringContaining("no longer shared")],
      ["user", expect.stringContaining("Are you sure?")],
    ]);
    // The user still sees what was said.
    expect((await turnsOf(id))[1]!.text).toBe("Most were in Portland.");
    share(true);
    await ask("Once more?", { conversationId: id });
    await settle();
    expect(JSON.stringify(sent(-1))).toContain("Hangzhou");
  });

  it("begins an answer again when sharing ends in the middle of it", async () => {
    const connection = await readAgentConnection();
    readAgentConnection.mockResolvedValue({ ...connection, details: true });
    askChat
      .mockImplementationOnce(async () => {
        readAgentConnection.mockResolvedValue(connection);
        return calls([
          "cli",
          { commands: "events add --by prop.product", why: "Reads products" },
        ]);
      })
      .mockResolvedValue(says("That is not shared."));
    const { id } = await ask();
    await settle();
    expect(JSON.stringify(sent(-1))).not.toContain("mug");
    expect(sent(-1).at(-1)!.role).toMatch(/user|tool/);
    expect((await turnsOf(id))[0]).toMatchObject({
      status: "done",
      text: "That is not shared.",
    });
  });

  it("sends nothing on of a site that the user lost", async () => {
    const allow = (...sites: string[]) =>
      world.db
        .prepare("UPDATE team_members SET site_ids_json = ?")
        .run(JSON.stringify(sites));
    const page = { ...PAGE, siteId: BLOG.id };
    allow(BLOG.id, SHOP.id);
    askChat
      .mockResolvedValueOnce(TRAFFIC)
      .mockResolvedValueOnce(says("Shop had many."))
      .mockResolvedValue(says("Yes."));
    try {
      const { id } = await ask("How many visits?", { userId: "member" });
      await settle();
      // As many sites as before, but another one.
      allow(BLOG.id, "gone");
      await ask("Sure?", { userId: "member", conversationId: id, page });
      await settle();
      const messages = sent(-1);
      expect(JSON.stringify(messages.slice(1))).not.toMatch(
        /Shop|traffic|tool_calls/,
      );
      expect(
        messages.slice(1).map(({ role, content }) => [role, content]),
      ).toEqual([
        ["user", "How many visits?"],
        ["assistant", expect.stringContaining("not available anymore")],
        ["user", expect.stringContaining("Sure?")],
      ]);
      // The user still sees what was said.
      expect((await turnsOf(id))[0]!.text).toBe("Shop had many.");
    } finally {
      allow(BLOG.id);
    }
  });

  it("begins an answer again when a site is lost in the middle of it", async () => {
    const allow = (...sites: string[]) =>
      world.db
        .prepare("UPDATE team_members SET site_ids_json = ?")
        .run(JSON.stringify(sites));
    allow(BLOG.id, SHOP.id);
    askChat
      .mockImplementationOnce(async () => {
        allow(BLOG.id);
        return TRAFFIC;
      })
      .mockResolvedValue(says("Gone."));
    try {
      const { id } = await ask("How many visits?", { userId: "member" });
      await settle();
      const messages = sent(-1);
      expect(messages.map(({ role }) => role)).toEqual(["system", "user"]);
      expect(messages[1]!.content).toContain("page: no site");
      expect(JSON.stringify(messages.slice(1))).not.toContain("Shop");
      expect((await turnsOf(id))[0]).toMatchObject({
        status: "done",
        text: "Gone.",
        steps: [{ tool: "cli" }],
      });
    } finally {
      allow(BLOG.id);
    }
  });

  it("does not take a page that the user cannot read", async () => {
    askChat.mockResolvedValueOnce(says("Which one?"));
    const { id } = await ask("Mine?", { userId: "member" });
    expect((await turnsOf(id))[0]!.page).toMatchObject({
      siteId: null,
      filter: null,
    });
    await settle();
    expect(sent(0)[1]!.content).toContain("page: no site");
    expect(sent(0)[1]!.content).toContain("sites: Blog (site2.example.com)\n");
  });

  it("refuses without a model, an account or the conversation", async () => {
    const input = {
      userId: "owner",
      conversationId: null,
      question: "?",
      page: PAGE,
    };
    expect(await agent.ask({ ...input, conversationId: "other" })).toEqual({
      ok: false,
      reason: "not_found",
    });
    expect(await agent.ask({ ...input, userId: "nobody" })).toEqual({
      ok: false,
      reason: "not_found",
    });
    readAgentConnection.mockResolvedValue(null);
    expect(await agent.ask(input)).toEqual({
      ok: false,
      reason: "unavailable",
    });
    expect(await agent.detail("other")).toBeNull();
    expect(await agent.continue("other", 1)).toMatchObject({ ok: false });
    expect(await agent.rename("other", "x")).toMatchObject({ ok: false });
  });

  it("fails when the model was switched off meanwhile", async () => {
    const { id } = await ask();
    readAgentConnection.mockResolvedValue(null);
    await settle();
    expect((await turnsOf(id))[0]).toMatchObject({
      status: "failed",
      failure: "unavailable",
    });
  });

  it("tries again after an error of the database", async () => {
    const { id } = await ask();
    readAgentConnection.mockRejectedValueOnce(new Error("D1 is busy"));
    askChat.mockResolvedValueOnce(says("Here."));
    await settle();
    expect((await turnsOf(id))[0]!.status).toBe("done");
  });

  it("makes a long history shorter", async () => {
    const long = (result: MeteredChatResult) => {
      if (result.ok) result.answer.usage = { ...usage, inputTokens: 100_000 };
      return result;
    };
    askChat
      .mockResolvedValueOnce(TRAFFIC)
      .mockResolvedValueOnce(says("First answer."));
    const { id } = await ask("One");
    await settle();
    askChat.mockResolvedValueOnce(
      long(calls(["cli", { commands: "traffic --by page", why: "" }])),
    );
    for (const by of ["day", "source", "device"])
      askChat.mockResolvedValueOnce(
        long(calls(["cli", { commands: `traffic --by ${by}`, why: "" }])),
      );
    askChat.mockResolvedValueOnce(says("Second answer."));
    await ask("Two", { conversationId: id });
    await settle();
    // First only the question and the answer of the turn before stay.
    expect(sent(3).map(({ role }) => role)).toEqual([
      "system",
      "user",
      "assistant",
      "user",
      "assistant",
      "tool",
    ]);
    expect(sent(3)[2]!.content).toBe("First answer.");
    // Then the rows of all but the last two results go.
    const outputs = sent(-1).filter(({ role }) => role === "tool");
    expect(
      outputs.map(({ content }) => /rows were removed/.test(content)),
    ).toEqual([true, true, false, false]);
    expect(outputs[0]!.content).toContain("[r2] traffic --by page");
  });

  it("makes the history shorter before the first request of a question", async () => {
    const long = says("Long answer.");
    if (long.ok) long.answer.usage = { ...usage, inputTokens: 100_000 };
    askChat.mockResolvedValueOnce(TRAFFIC).mockResolvedValueOnce(long);
    const { id } = await ask("One");
    await settle();
    askChat.mockResolvedValueOnce(says("Short."));
    await ask("Two", { conversationId: id });
    await settle();
    expect(sent(-1).map(({ role }) => role)).toEqual([
      "system",
      "user",
      "assistant",
      "user",
    ]);
  });

  it("renames, deletes and forgets", async () => {
    askChat.mockResolvedValue(says("Yes."));
    const { id } = await ask(`${"x".repeat(100)}\nmore`);
    const other = await ask("Other");
    await settle();
    expect((await agent.detail(id))!.conversation.title).toHaveLength(80);
    await agent.rename(id, "Mine");
    expect((await agent.detail(id))!.conversation.title).toBe("Mine");
    await agent.remove(id);
    expect(await agent.detail(id)).toBeNull();
    expect(sockets[0]!.events.at(-1)).toEqual({
      type: "deleted",
      conversationId: id,
    });
    expect(
      storage.db.prepare("SELECT COUNT(*) AS n FROM messages").get()!.n,
    ).toBe(2);

    // The alarm for the oldest is set already.
    expect(storage.alarmAt).toBeGreaterThan(NOW + 29 * DAY);
    vi.setSystemTime(storage.alarmAt! + 1);
    await settle();
    expect(await agent.detail(other.id)).toBeNull();
    expect(storage.alarmAt).toBeNull();
  });

  it("ends the work of a conversation that is deleted", async () => {
    askChat.mockImplementation(async (_env, _connection, request) => {
      await new Promise((resolve) =>
        request.signal.addEventListener("abort", resolve),
      );
      return refused("cancelled");
    });
    const { id } = await ask();
    storage.alarmAt = null;
    let run = agent.alarm();
    await vi.waitFor(() => expect(askChat).toHaveBeenCalledTimes(1));
    await agent.remove(id);
    await run;
    expect(await agent.list()).toEqual([]);

    await ask();
    storage.alarmAt = null;
    run = agent.alarm();
    await vi.waitFor(() => expect(askChat).toHaveBeenCalledTimes(2));
    await agent.wipe();
    await run;
    expect(await agent.list()).toEqual([]);
    // It can be used again, as after deleting all conversations.
    askChat.mockReset().mockResolvedValueOnce(says("Yes."));
    await ask();
    await settle();
    expect(await agent.list()).toHaveLength(1);
  });

  it("deletes everything when the account is gone", async () => {
    const { id } = await ask("Mine?", { userId: "stranger" });
    world.db.exec("DELETE FROM users WHERE id = 'stranger'");
    await settle();
    expect(askChat).not.toHaveBeenCalled();
    expect(await agent.detail(id)).toBeNull();
  });

  it("only sends to sockets whose session was checked lately", async () => {
    askChat.mockResolvedValue(says("Yes."));
    sockets.push({ until: NOW - 1, events: [] });
    await ask();
    expect(sockets[1]).toMatchObject({ events: [], closed: 4001 });
    expect(sockets[0]!.events.length).toBeGreaterThan(0);

    const connect = (headers: Record<string, string>) =>
      agent.fetch(
        new Request("https://agent.internal/socket", {
          headers: { ...headers },
        }),
      );
    expect((await connect({})).status).toBe(426);
    expect((await connect({ Upgrade: "websocket" })).status).toBe(401);
    expect(
      (
        await connect({
          Upgrade: "websocket",
          [AGENT_SOCKET_LEASE_HEADER]: String(NOW + DAY),
        })
      ).status,
    ).toBe(401);
  });
});
