import { DurableObject } from "cloudflare:workers";

import {
  AI_CONVERSATION_FEATURE,
  type AnswerFailure,
  type AnswerProposal,
  type ConversationActionResult,
  type ConversationDetail,
  type ConversationEvent,
  type ConversationPage,
  type ConversationSummary,
  MAX_RUNNING_ANSWERS,
} from "@/lib/ai/conversations";
import {
  askChat,
  type ChatMessage,
  type MeteredChatResult,
} from "@/lib/edge/ai/chat-api";
import { estimateInputTokens } from "@/lib/edge/ai/workers-ai";
import { registerInvocationMetrics } from "@/lib/edge/analytics-engine/invocation-writer";
import { instrumentEnv } from "@/lib/edge/observability/bindings";
import {
  createInvocationLogger,
  errorLogData,
  type InvocationLogger,
  runWithInvocationLogger,
} from "@/lib/edge/observability/logger";
import type { Env } from "@/lib/edge/types";

import { readAgentSites } from "./access";
import { cardQueries } from "./card-query";
import { commandLines, queriesOf } from "./cli";
import { hasAgentBindings, readAgentConnection } from "./connection";
import { joinOutcomes } from "./outcome";
import {
  agentTools,
  pageUsesDetails,
  questionWithContext,
  SYSTEM_PROMPT,
} from "./prompt";
import { proposalQueries } from "./proposals";
import { AGENT_SOCKET_LEASE_HEADER, AGENT_SOCKET_LEASE_MS } from "./socket";
import { ConversationStore } from "./store";
import { listIn, toolInput } from "./tool-registry";
import { runTool } from "./tools";

/** An alarm may run for 15 minutes, and one step can take 9 of them. */
const RUN_TIME_LIMIT_MS = 5 * 60_000;
/**
 * The free plan allows 50 queries of D1 in one invocation. An answer goes on
 * in a new one before it gets there.
 */
const MAX_QUERIES_PER_RUN = 45;
const QUERIES_PER_STEP = 4;
/** Tries of one step that ended the instance or failed without an answer. */
const MAX_ATTEMPTS = 3;
const RETRY_DELAYS_MS = [2_000, 8_000, 20_000];
const MAX_ANSWER_TOKENS = 8_000;
/** Common models read 128,000 tokens. The history is made shorter before. */
const MAX_CONTEXT_TOKENS = 90_000;
/** Pieces of the answer are sent together this often. */
const TEXT_INTERVAL_MS = 60;

const TRANSIENT: ReadonlySet<string> = new Set([
  "rate_limited",
  "server_error",
  "unreachable",
  "timeout",
] satisfies AnswerFailure[]);

/** An answer that this instance is working on. */
interface Work {
  readonly conversationId: string;
  readonly controller: AbortController;
  readonly done: Promise<void>;
  /** Text of the current message, which is not saved yet. */
  text: string;
  /** How much of it was sent. */
  sent: number;
  /** Whether more than usual was shared with the model that writes it. */
  details: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });

/**
 * The conversations of one user with the language model. Answers are worked on
 * in alarms: the instance stays alive for them without any client, and when it
 * ends in the middle, Cloudflare fires the alarm again. Each step is saved, so
 * the answer goes on from the last one. Sockets only carry what happens; every
 * question comes in as a call from the Worker, which knows who is asking.
 */
export class ConversationAgent extends DurableObject<Env> {
  private readonly doState: DurableObjectState;
  private readonly doEnv: Env;
  private readonly store: ConversationStore;
  private readonly works = new Map<number, Work>();
  /** Set while an alarm runs, which waits for all the work. */
  private run: { env: Env; logger: InvocationLogger; until: number } | null =
    null;
  private queries = 0;
  /** What the user can read, once it was read. More takes more queries. */
  private scope: { teams: number; sites: number } | undefined;
  /** Tells a question that everything was deleted while it was prepared. */
  private wipes = 0;

  constructor(state: DurableObjectState, env: Env) {
    super(state, env);
    this.doState = state;
    this.doEnv = env;
    this.store = new ConversationStore(state.storage);
    state.setWebSocketAutoResponse?.(
      new WebSocketRequestResponsePair("ping", "pong"),
    );
  }

  async list(): Promise<ConversationSummary[]> {
    return this.store.conversations();
  }

  async detail(conversationId: string): Promise<ConversationDetail | null> {
    const conversation = this.store.conversation(conversationId);
    return (
      conversation && {
        conversation,
        turns: this.store
          .turnsOf(conversationId)
          .map((row) => this.store.view(row, this.works.get(row.id)?.text)),
      }
    );
  }

  /** What a step of an answer returned. */
  async output(
    conversationId: string,
    turnId: number,
    callId: string,
  ): Promise<string | null> {
    return this.store.turn(turnId)?.conversation_id === conversationId
      ? this.store.output(turnId, callId)
      : null;
  }

  async ask(input: {
    userId: string;
    /** Null begins a new conversation. */
    conversationId: string | null;
    question: string;
    page: ConversationPage;
    replaces?: number;
  }): Promise<ConversationActionResult> {
    const { userId, question, replaces } = input;
    const refusal = () => {
      if (input.conversationId !== null) {
        const conversation = this.store.conversation(input.conversationId);
        if (!conversation) return "not_found";
        if (conversation.running) return "busy";
        if (
          replaces !== undefined &&
          replaces !== this.store.lastTurnId(input.conversationId)
        )
          return "not_last";
      }
      return this.store.running().length >= MAX_RUNNING_ANSWERS
        ? "too_many"
        : null;
    };
    const early = refusal();
    if (early) return { ok: false, reason: early };
    const { wipes } = this;
    const [connection, sites] = await Promise.all([
      readAgentConnection(this.doEnv),
      readAgentSites(this.doEnv, userId),
    ]);
    if (!connection) return { ok: false, reason: "unavailable" };
    if (!sites) return { ok: false, reason: "not_found" };
    const page = sites.some(({ id }) => id === input.page.siteId)
      ? input.page
      : { ...input.page, siteId: null, filter: null, place: null };
    const { details } = connection;
    const now = Date.now();
    const message = await questionWithContext(this.doEnv, {
      question,
      page,
      sites,
      details,
      now,
    });
    // Another question may have come in while this one was prepared.
    const late = wipes === this.wipes ? refusal() : "not_found";
    if (late) return { ok: false, reason: late };

    this.store.setOwner(userId);
    const conversationId = input.conversationId ?? crypto.randomUUID();
    const turnId = this.store.addTurn({
      conversationId,
      question,
      page,
      message,
      siteIds: sites.map(({ id }) => id),
      shared: details && pageUsesDetails(page),
      now,
      replaces,
    });
    return this.begin(conversationId, turnId);
  }

  /** Goes on with the last answer after a pause, a stop or a failure. */
  async continue(
    conversationId: string,
    turnId: number,
  ): Promise<ConversationActionResult> {
    const conversation = this.store.conversation(conversationId);
    if (!conversation) return { ok: false, reason: "not_found" };
    if (conversation.running) return { ok: false, reason: "busy" };
    if (
      turnId !== this.store.lastTurnId(conversationId) ||
      this.store.turn(turnId)?.status === "done"
    )
      return { ok: false, reason: "not_last" };
    if (this.store.running().length >= MAX_RUNNING_ANSWERS)
      return { ok: false, reason: "too_many" };
    this.store.resume(turnId);
    return this.begin(conversationId, turnId);
  }

  private async begin(
    conversationId: string,
    turnId: number,
  ): Promise<ConversationActionResult> {
    // Also when an alarm runs now: the work goes on in the next one if this
    // instance ends before it is done.
    await this.doState.storage.setAlarm(Date.now());
    if (this.run) this.start(turnId);
    this.sendConversation(conversationId);
    this.sendTurn(turnId);
    return this.changed(conversationId, turnId);
  }

  private changed(
    conversationId: string,
    turnId?: number,
  ): ConversationActionResult {
    const conversation = this.store.conversation(conversationId);
    if (!conversation) return { ok: false, reason: "not_found" };
    const row = turnId === undefined ? null : this.store.turn(turnId);
    return {
      ok: true,
      conversation,
      ...(row && {
        turn: this.store.view(row, this.works.get(row.id)?.text),
      }),
    };
  }

  /** Ends the answer with what there is of it. */
  async stop(
    conversationId: string,
    turnId: number,
  ): Promise<ConversationActionResult> {
    const row = this.store.turn(turnId);
    if (row?.conversation_id !== conversationId)
      return { ok: false, reason: "not_found" };
    if (row.status === "running") {
      const work = this.works.get(turnId);
      if (work?.text)
        this.store.addMessage(
          turnId,
          { role: "assistant", content: work.text },
          { shared: work.details },
        );
      this.finish(turnId, "stopped", { unread: false });
      work?.controller.abort();
    }
    return this.changed(conversationId, turnId);
  }

  async rename(
    conversationId: string,
    title: string,
  ): Promise<ConversationActionResult> {
    this.store.rename(conversationId, title);
    this.sendConversation(conversationId);
    return this.changed(conversationId);
  }

  /** The user saved a proposal by the usual way, which checked the rights. */
  async markCreated(
    conversationId: string,
    turnId: number,
    proposalId: string,
    created: NonNullable<AnswerProposal["created"]>,
  ): Promise<ConversationActionResult> {
    if (this.store.turn(turnId)?.conversation_id !== conversationId)
      return { ok: false, reason: "not_found" };
    this.store.markCreated(turnId, proposalId, created);
    this.sendTurn(turnId);
    return this.changed(conversationId, turnId);
  }

  async markRead(conversationId: string): Promise<ConversationActionResult> {
    if (this.store.conversation(conversationId)?.unread) {
      this.store.setUnread(conversationId, false);
      this.sendConversation(conversationId);
    }
    return this.changed(conversationId);
  }

  async remove(conversationId: string): Promise<void> {
    // The work ends by itself when its answer is gone.
    this.store.deleteConversation(conversationId);
    for (const work of this.works.values())
      if (work.conversationId === conversationId) work.controller.abort();
    this.send({ type: "deleted", conversationId });
  }

  /** Deletes everything, when the user asks for it or the account is gone. */
  async wipe(): Promise<void> {
    this.wipes++;
    await this.store.wipe();
    for (const work of this.works.values()) work.controller.abort();
    this.send({ type: "deleted", conversationId: null });
  }

  /** Only the Worker gets here, after it checked the session. */
  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket")
      return new Response("Expected websocket upgrade", { status: 426 });
    const until = Number(request.headers.get(AGENT_SOCKET_LEASE_HEADER));
    const now = Date.now();
    if (!(until > now && until <= now + AGENT_SOCKET_LEASE_MS + 5_000))
      return new Response("Unauthorized", { status: 401 });
    const { 0: client, 1: server } = new WebSocketPair();
    this.doState.acceptWebSocket(server);
    server.serializeAttachment({ until });
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(): Promise<void> {
    // Nothing is taken from a socket. Pings are answered by the runtime.
  }

  webSocketClose(socket: WebSocket): void {
    try {
      socket.close();
    } catch {
      // It is closed already.
    }
  }

  private send(event: ConversationEvent): void {
    const text = JSON.stringify(event);
    const now = Date.now();
    for (const socket of this.doState.getWebSockets())
      try {
        const { until } = socket.deserializeAttachment() as { until: number };
        // The client connects again, which checks the session again.
        if (until <= now) socket.close(4001, "expired");
        else socket.send(text);
      } catch {
        // It is closed already.
      }
  }

  private sendConversation(id: string): void {
    const conversation = this.store.conversation(id);
    if (conversation) this.send({ type: "conversation", conversation });
  }

  private sendTurn(turnId: number): void {
    const row = this.store.turn(turnId);
    if (!row) return;
    const work = this.works.get(turnId);
    if (work) this.dropText(work, work.text.length);
    this.send({
      type: "turn",
      conversationId: row.conversation_id,
      turn: this.store.view(row, work?.text),
    });
  }

  /** Text up to here is known to the clients, or nobody needs it. */
  private dropText(work: Work, sent: number): void {
    clearTimeout(work.timer);
    work.timer = undefined;
    work.sent = sent;
  }

  private addText(turnId: number, work: Work, text: string): void {
    work.text += text;
    work.timer ??= setTimeout(() => {
      const at = work.sent;
      this.dropText(work, work.text.length);
      this.send({
        type: "text",
        conversationId: work.conversationId,
        turnId,
        at,
        text: work.text.slice(at),
      });
    }, TEXT_INTERVAL_MS);
  }

  private finish(
    turnId: number,
    status: "paused" | "done" | "stopped" | "failed",
    { failure = null as AnswerFailure | null, cut = false, unread = true } = {},
  ): void {
    const row = this.store.turn(turnId);
    if (row?.status !== "running") return;
    this.store.finish(turnId, status, Date.now(), { failure, cut });
    if (unread) this.store.setUnread(row.conversation_id, true);
    const work = this.works.get(turnId);
    // What is saved now takes its place.
    if (work) work.text = "";
    this.sendTurn(turnId);
    this.sendConversation(row.conversation_id);
  }

  async alarm(): Promise<void> {
    const logger = createInvocationLogger({
      source: "do",
      trigger: "alarm",
      waitUntil: (work) => this.doState.waitUntil(work),
    });
    registerInvocationMetrics(this.doEnv, logger);
    logger.setRouteKey("ai.conversations");
    const env = instrumentEnv(this.doEnv, logger);
    this.run = { env, logger, until: Date.now() + RUN_TIME_LIMIT_MS };
    this.queries = 0;
    try {
      await runWithInvocationLogger(logger, async () => {
        for (const id of this.store.prune(Date.now()))
          this.send({ type: "deleted", conversationId: id });
        for (const turnId of this.store.running()) this.start(turnId);
        while (this.works.size > 0)
          await Promise.all([...this.works.values()].map(({ done }) => done));
      });
    } finally {
      this.run = null;
      logger.emit();
    }
    // Set after the work, as a question of the meantime was worked on here.
    const next =
      this.store.running().length > 0 ? Date.now() : this.store.nextExpiry();
    if (next !== null) await this.doState.storage.setAlarm(next);
  }

  private start(turnId: number): void {
    const row = this.store.turn(turnId);
    if (!row || this.works.has(turnId)) return;
    const controller = new AbortController();
    const work: Work = {
      conversationId: row.conversation_id,
      controller,
      text: "",
      sent: 0,
      details: false,
      // Starts after the work is known.
      done: Promise.resolve()
        .then(() => this.work(turnId, work))
        .finally(() => {
          this.dropText(work, 0);
          this.works.delete(turnId);
          // Stopped, and continued before this work noticed.
          if (
            controller.signal.aborted &&
            this.run &&
            this.store.turn(turnId)?.status === "running"
          )
            this.start(turnId);
        }),
    };
    this.works.set(turnId, work);
  }

  /** Steps until the answer ends, or until a new alarm has to go on. */
  private async work(turnId: number, work: Work): Promise<void> {
    const { signal } = work.controller;
    const running = () =>
      !signal.aborted && this.store.turn(turnId)?.status === "running";
    while (running()) {
      const { run } = this;
      const { queries, count } = this.nextStep(turnId);
      if (
        !run ||
        Date.now() >= run.until ||
        (this.queries > 0 && this.queries + queries > MAX_QUERIES_PER_RUN)
      )
        return;
      this.queries += queries;
      if (this.store.beginStep(turnId) > MAX_ATTEMPTS) {
        this.finish(turnId, "failed", { failure: "interrupted" });
        return;
      }
      try {
        await this.step(turnId, work, run.env, count);
        if (running()) this.store.endStep(turnId);
      } catch (error) {
        if (!running()) return;
        run.logger.warn("ai.agent.step_failed", errorLogData(error));
        await sleep(RETRY_DELAYS_MS[0]!, signal);
      }
    }
  }

  /** What the next step takes. Of many commands, only those that fit in. */
  private nextStep(turnId: number): { queries: number; count: number } {
    let queries = QUERIES_PER_STEP;
    const [call] = this.store.openCalls(turnId);
    const name = call?.function.name;
    if (call && name === "propose")
      return {
        queries: queries + proposalQueries(listIn(toolInput(call).input)),
        count: 0,
      };
    if (!call || (name !== "cli" && name !== "cards"))
      return { queries, count: 0 };
    const { input } = toolInput(call);
    const [first = 0, ...others] = (
      name === "cli"
        ? commandLines(input).map((line) => queriesOf(line, this.scope))
        : cardQueries(listIn(input))
    ).slice(this.store.progress(turnId, call.id)?.next ?? 0);
    queries += first;
    let count = 1;
    for (const more of others) {
      if (this.queries + queries + more > MAX_QUERIES_PER_RUN) break;
      queries += more;
      count++;
    }
    return { queries, count };
  }

  /** Runs the first call that is open, or else asks the model once. */
  private async step(
    turnId: number,
    work: Work,
    env: Env,
    count: number,
  ): Promise<void> {
    const { signal } = work.controller;
    const { scope } = this;
    const row = this.store.turn(turnId)!;
    const userId = this.store.owner();
    const [connection, sites] = await Promise.all([
      readAgentConnection(env),
      userId === null ? null : readAgentSites(env, userId),
    ]);
    if (userId === null || !sites) {
      // The account was deleted, and its conversations go with it.
      await this.wipe();
      return;
    }
    if (signal.aborted) return;
    this.scope = {
      teams: new Set(sites.map(({ teamId }) => teamId)).size,
      sites: sites.length,
    };
    const details = connection?.details ?? false;
    work.details = details;
    const [call] = this.store.openCalls(turnId);
    // The commands were chosen for less, so they are chosen again.
    if (
      call &&
      scope &&
      (this.scope.teams > scope.teams || this.scope.sites > scope.sites)
    )
      return;
    if (call) {
      const before = this.store.progress(turnId, call.id);
      const result = await runTool(
        call,
        {
          env,
          userId,
          sites,
          details,
          page: JSON.parse(row.page) as ConversationPage,
          now: row.created_at,
          signal,
          results: this.store.results(row.conversation_id, turnId, details),
          failures: this.store.failures(turnId),
          saveCard: (card) =>
            this.store.saveCard(row.conversation_id, turnId, card),
          card: (id) => this.store.card(row.conversation_id, turnId, id),
          saveProposal: (proposal) => this.store.saveProposal(turnId, proposal),
        },
        { from: before?.next ?? 0, count, before: before?.text },
      );
      if (signal.aborted) return;
      const text = before ? `${before.text}\n\n${result.text}` : result.text;
      const outcome = joinOutcomes(before?.outcome, result.outcome);
      // Some cards are worth showing without the others.
      const failed =
        call.function.name === "cards"
          ? result.failed && (before?.failed ?? true)
          : result.failed || Boolean(before?.failed);
      const shared = details || Boolean(before?.shared);
      this.store.noteSites(
        turnId,
        sites.map(({ id }) => id),
      );
      if (result.next !== undefined) {
        const { next } = result;
        this.store.saveProgress(turnId, {
          callId: call.id,
          next,
          text,
          failed,
          shared,
          outcome,
        });
        return;
      }
      this.store.addMessage(
        turnId,
        { role: "tool", tool_call_id: call.id, content: text },
        { failed, shared, outcome },
      );
      this.sendTurn(turnId);
      return;
    }
    if (this.store.isUsedUp(row)) {
      this.finish(turnId, "paused");
      return;
    }
    if (!connection || !hasAgentBindings(env)) {
      this.finish(turnId, "failed", { failure: "unavailable" });
      return;
    }

    if (this.store.contextTokens(row.conversation_id) > MAX_CONTEXT_TOKENS)
      this.store.shorten(row.conversation_id, turnId);
    const siteIds = sites.map(({ id }) => id);
    if (!this.store.isReadable(turnId, siteIds)) {
      // A turn from before its sites were kept began moments ago.
      if (row.sites === null) this.store.noteSites(turnId, siteIds);
      else {
        const asked = JSON.parse(row.page) as ConversationPage;
        const page = siteIds.includes(asked.siteId ?? "")
          ? asked
          : { ...asked, siteId: null, filter: null, place: null };
        const message = await questionWithContext(env, {
          question: row.question,
          page,
          sites,
          details,
          now: row.created_at,
        });
        if (signal.aborted) return;
        this.store.restart(
          turnId,
          message,
          siteIds,
          details && pageUsesDetails(page),
        );
      }
    }
    const messages: ChatMessage[] = [
      { role: "system", content: SYSTEM_PROMPT },
      ...this.store.history(row.conversation_id, details, siteIds),
    ];
    let result: MeteredChatResult;
    for (let attempt = 0; ; attempt++) {
      work.text = "";
      this.dropText(work, 0);
      result = await askChat(env, connection.connection, {
        messages,
        tools: agentTools(details),
        maxTokens: MAX_ANSWER_TOKENS,
        signal,
        onText: (text) => {
          if (!signal.aborted) this.addText(turnId, work, text);
        },
        userId,
        feature: AI_CONVERSATION_FEATURE,
        dailyLimit: connection.dailyLimit,
        userDailyLimit: connection.userDailyLimit,
      });
      if (signal.aborted) return;
      const delay = RETRY_DELAYS_MS[attempt];
      if (result.ok || !TRANSIENT.has(result.reason) || delay === undefined)
        break;
      // Takes back what was written before the connection ended.
      if (work.text) {
        work.text = "";
        this.sendTurn(turnId);
      }
      await sleep(delay, signal);
      if (signal.aborted) return;
    }
    if (!result.ok) {
      this.finish(turnId, "failed", {
        failure: result.reason === "cancelled" ? "interrupted" : result.reason,
      });
      return;
    }
    const { message, finishReason, usage } = result.answer;
    if (!message.tool_calls && !message.content.trim()) {
      this.finish(turnId, "failed", {
        failure: finishReason === "length" ? "too_long" : "empty",
      });
      return;
    }
    this.store.addAnswer(
      turnId,
      message,
      usage,
      usage
        ? 0
        : estimateInputTokens([
            {
              role: "user",
              content: JSON.stringify([messages, agentTools(details)]),
            },
          ]),
      details,
    );
    if (message.tool_calls) {
      work.text = "";
      this.sendTurn(turnId);
    } else {
      this.finish(turnId, "done", { cut: finishReason === "length" });
    }
  }
}
