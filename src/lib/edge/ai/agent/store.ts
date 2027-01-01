import {
  type AnswerCard,
  type AnswerFailure,
  type AnswerProposal,
  type AnswerStatus,
  type AnswerStep,
  CARD_MARK,
  CONVERSATION_RETENTION_DAYS,
  type ConversationPage,
  type ConversationSummary,
  type ConversationTurn,
  MAX_CONVERSATION_TITLE,
  ROUNDS_PER_ANSWER,
} from "@/lib/ai/conversations";
import type {
  ChatMessage,
  ChatToolCall,
  ChatUsage,
} from "@/lib/edge/ai/chat-api";

import type { CliResults } from "./cli";
import { type CallOutcome, outcomeOfText } from "./outcome";
import type { CliResult } from "./table";
import { callKey, isAgentTool, toolInput } from "./tool-registry";

/**
 * Tokens of one answer before the user is asked whether to go on. Most take
 * less than a tenth of it, and a long conversation still has some rounds.
 */
const TOKENS_PER_ANSWER = 500_000;
const RETENTION_MS = CONVERSATION_RETENTION_DAYS * 86_400_000;
const MAX_LISTED = 500;
/** Turns whose questions and answers stay in the history after it was cut. */
const MAX_BRIEF_TURNS = 20;
/** Stands for an answer with data that was shared at that time only. */
const NOT_READABLE_ANYMORE =
  "(This answer is not available anymore, as what the user may read has changed.)";
const NOT_SHARED_ANYMORE =
  "(This answer used data that is no longer shared with you.)";
const STOPPED_RESULT = "Error: stopped by the user before it ran.";

type AssistantMessage = Extract<ChatMessage, { role: "assistant" }>;

type ConversationRow = {
  id: string;
  title: string;
  created_at: number;
  asked_at: number;
  unread: number;
  running: number;
  site_id: string | null;
};
type TurnRow = {
  id: number;
  conversation_id: string;
  question: string;
  page: string;
  created_at: number;
  finished_at: number | null;
  status: AnswerStatus;
  failure: AnswerFailure | null;
  cut: number;
  rounds: number;
  max_rounds: number;
  attempts: number;
  context_tokens: number;
  input_tokens: number;
  cached_tokens: number;
  output_tokens: number;
  progress: string | null;
  sites: string | null;
};
/** What the first commands of a call returned, before the others ran. */
export interface CallProgress {
  callId: string;
  next: number;
  text: string;
  failed: boolean;
  shared: boolean;
  outcome?: CallOutcome;
}
type MessageRow = {
  seq: number;
  turn_id: number;
  body: string;
  failed: number;
  trimmed: number;
  /** Written while event properties and places were shared. */
  shared: number;
  /** Not for the model anymore. */
  hidden: number;
  /** Of a call. Null on messages from before it was kept. */
  outcome: string | null;
};

/** How much of a turn the model still gets. */
const enum Kept {
  All = 0,
  /** The question and the answer. */
  Brief = 1,
  None = 2,
}

/** What cannot be expected to work when it is tried again. */
export interface Failures {
  calls: ReadonlySet<string>;
  /** Commands of the cli. */
  lines: ReadonlySet<string>;
  /** Calls without any result, one after the other. */
  inRow: number;
}
/** The cards that an answer shows, in the order of its text. */
const cardIdsOf = (text: string) => [
  ...new Set([...text.matchAll(CARD_MARK)].map(([, id]) => id!)),
];

/** The conversations of one user, in the storage of their Durable Object. */
export class ConversationStore {
  private ready = false;

  constructor(private readonly storage: DurableObjectStorage) {}

  private all<Row extends Record<string, SqlStorageValue>>(
    query: string,
    ...bindings: SqlStorageValue[]
  ): Row[] {
    if (!this.ready) {
      this.ready = true;
      this.createTables();
    }
    return this.storage.sql.exec<Row>(query, ...bindings).toArray();
  }

  private createTables(): void {
    for (const statement of [
      `CREATE TABLE IF NOT EXISTS owner (user_id TEXT PRIMARY KEY) WITHOUT ROWID`,
      `CREATE TABLE IF NOT EXISTS conversations (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, created_at INTEGER NOT NULL,
        asked_at INTEGER NOT NULL, unread INTEGER NOT NULL DEFAULT 0
      ) WITHOUT ROWID`,
      `CREATE TABLE IF NOT EXISTS turns (
        id INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id TEXT NOT NULL,
        question TEXT NOT NULL, page TEXT NOT NULL, created_at INTEGER NOT NULL,
        finished_at INTEGER, status TEXT NOT NULL, failure TEXT,
        cut INTEGER NOT NULL DEFAULT 0, rounds INTEGER NOT NULL DEFAULT 0,
        max_rounds INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
        kept INTEGER NOT NULL DEFAULT 0,
        context_tokens INTEGER NOT NULL DEFAULT 0,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        cached_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0, progress TEXT
      )`,
      `CREATE INDEX IF NOT EXISTS turns_of ON turns (conversation_id, id)`,
      `CREATE TABLE IF NOT EXISTS messages (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, turn_id INTEGER NOT NULL,
        body TEXT NOT NULL, failed INTEGER NOT NULL DEFAULT 0,
        trimmed INTEGER NOT NULL DEFAULT 0,
        shared INTEGER NOT NULL DEFAULT 0
      )`,
      `CREATE INDEX IF NOT EXISTS messages_of ON messages (turn_id, seq)`,
      `CREATE TABLE IF NOT EXISTS results (
        conversation_id TEXT NOT NULL, number INTEGER NOT NULL,
        turn_id INTEGER NOT NULL, body TEXT NOT NULL,
        shared INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (conversation_id, number)
      ) WITHOUT ROWID`,
      // An answer keeps its card when a later one changes it.
      `CREATE TABLE IF NOT EXISTS cards (
        conversation_id TEXT NOT NULL, id TEXT NOT NULL,
        turn_id INTEGER NOT NULL, body TEXT NOT NULL,
        PRIMARY KEY (conversation_id, id, turn_id)
      )`,
      `CREATE TABLE IF NOT EXISTS proposals (
        turn_id INTEGER NOT NULL, id TEXT NOT NULL, body TEXT NOT NULL,
        created TEXT, PRIMARY KEY (turn_id, id)
      )`,
      // Since the user last let it go on.
      `CREATE TABLE IF NOT EXISTS spent (
        turn_id INTEGER PRIMARY KEY, tokens INTEGER NOT NULL
      )`,
    ])
      this.storage.sql.exec(statement);
    // Added later. Null sites are those of a turn from before they were kept.
    this.addColumn("turns", "sites TEXT");
    this.addColumn("messages", "hidden INTEGER NOT NULL DEFAULT 0");
    this.addColumn("messages", "outcome TEXT");
  }

  private addColumn(table: string, column: string): void {
    const name = column.split(" ")[0]!;
    const columns = this.storage.sql
      .exec<{ name: string }>(`SELECT name FROM pragma_table_info('${table}')`)
      .toArray();
    if (columns.some((x) => x.name === name)) return;
    this.storage.sql.exec(`ALTER TABLE ${table} ADD COLUMN ${column}`);
  }

  /** Everything is gone afterwards, as if the object never existed. */
  async wipe(): Promise<void> {
    await this.storage.deleteAlarm();
    await this.storage.deleteAll();
    this.ready = false;
  }

  owner(): string | null {
    return (
      this.all<{ user_id: string }>("SELECT user_id FROM owner")[0]?.user_id ??
      null
    );
  }

  setOwner(userId: string): void {
    this.all("INSERT OR IGNORE INTO owner VALUES (?)", userId);
  }

  conversations(id?: string): ConversationSummary[] {
    return this.all<ConversationRow>(
      `SELECT *, EXISTS (SELECT 1 FROM turns WHERE conversation_id = c.id
          AND status = 'running') AS running,
          (SELECT json_extract(page, '$.siteId') FROM turns
            WHERE conversation_id = c.id ORDER BY id DESC LIMIT 1) AS site_id
        FROM conversations c WHERE ?1 IS NULL OR id = ?1
        ORDER BY asked_at DESC, id LIMIT ${MAX_LISTED}`,
      id ?? null,
    ).map((row) => ({
      id: row.id,
      title: row.title,
      createdAt: row.created_at,
      askedAt: row.asked_at,
      running: Boolean(row.running),
      unread: Boolean(row.unread),
      siteId: row.site_id,
    }));
  }

  conversation(id: string): ConversationSummary | null {
    return this.conversations(id)[0] ?? null;
  }

  /** Starts an answer. `message` is the question as the model gets it. */
  addTurn(input: {
    conversationId: string;
    question: string;
    page: ConversationPage;
    message: string;
    /** The message has something that an administrator shares. */
    shared: boolean;
    /** What the user could read when the message was made. */
    siteIds: readonly string[];
    now: number;
    replaces?: number;
  }): number {
    const { conversationId, question, now } = input;
    return this.storage.transactionSync(() => {
      if (input.replaces !== undefined) this.deleteTurn(input.replaces);
      const previous = this.lastTurnId(conversationId);
      if (previous !== null) this.closeCalls(previous);
      // The first line says what it is about, better than half of a second.
      const title = question.split("\n")[0]!.trim();
      this.all(
        `INSERT INTO conversations (id, title, created_at, asked_at)
          VALUES (?1, ?2, ?3, ?3)
          ON CONFLICT (id) DO UPDATE SET asked_at = excluded.asked_at, unread = 0`,
        conversationId,
        [...title].length > MAX_CONVERSATION_TITLE
          ? `${[...title].slice(0, MAX_CONVERSATION_TITLE - 1).join("")}…`
          : title,
        now,
      );
      const [row] = this.all<{ id: number }>(
        `INSERT INTO turns (conversation_id, question, page, created_at, status, max_rounds)
          VALUES (?, ?, ?, ?, 'running', ?) RETURNING id`,
        conversationId,
        question,
        JSON.stringify(input.page),
        now,
        ROUNDS_PER_ANSWER,
      );
      this.addMessage(
        row!.id,
        { role: "user", content: input.message },
        { shared: input.shared },
      );
      this.noteSites(row!.id, input.siteIds);
      return row!.id;
    });
  }

  private deleteTurn(id: number): void {
    this.all("DELETE FROM messages WHERE turn_id = ?", id);
    this.all("DELETE FROM results WHERE turn_id = ?", id);
    this.all("DELETE FROM cards WHERE turn_id = ?", id);
    this.all("DELETE FROM proposals WHERE turn_id = ?", id);
    this.all("DELETE FROM spent WHERE turn_id = ?", id);
    this.all("DELETE FROM turns WHERE id = ?", id);
  }

  deleteConversation(id: string): void {
    this.storage.transactionSync(() => {
      for (const turn of this.turnsOf(id)) this.deleteTurn(turn.id);
      this.all("DELETE FROM conversations WHERE id = ?", id);
    });
  }

  rename(id: string, title: string): void {
    this.all("UPDATE conversations SET title = ? WHERE id = ?", title, id);
  }

  setUnread(id: string, unread: boolean): void {
    this.all(
      "UPDATE conversations SET unread = ? WHERE id = ?",
      Number(unread),
      id,
    );
  }

  /** Deletes what nobody asked for a month, and returns the IDs. */
  prune(now: number): string[] {
    const old = this.all<{ id: string }>(
      `SELECT id FROM conversations c WHERE asked_at <= ?
        AND NOT EXISTS (SELECT 1 FROM turns WHERE conversation_id = c.id
          AND status = 'running')`,
      now - RETENTION_MS,
    ).map(({ id }) => id);
    for (const id of old) this.deleteConversation(id);
    return old;
  }

  /** When the next conversation is too old, or null without any. */
  nextExpiry(): number | null {
    const at = this.all<{ at: number | null }>(
      "SELECT MIN(asked_at) AS at FROM conversations",
    )[0]?.at;
    return at === null || at === undefined ? null : at + RETENTION_MS;
  }

  running(): number[] {
    return this.all<{ id: number }>(
      "SELECT id FROM turns WHERE status = 'running' ORDER BY id",
    ).map(({ id }) => id);
  }

  turnsOf(conversationId: string): TurnRow[] {
    return this.all<TurnRow>(
      "SELECT * FROM turns WHERE conversation_id = ? ORDER BY id",
      conversationId,
    );
  }

  turn(id: number): TurnRow | null {
    return this.all<TurnRow>("SELECT * FROM turns WHERE id = ?", id)[0] ?? null;
  }

  lastTurnId(conversationId: string): number | null {
    return (
      this.all<{ id: number | null }>(
        "SELECT MAX(id) AS id FROM turns WHERE conversation_id = ?",
        conversationId,
      )[0]?.id ?? null
    );
  }

  /** A turn as the user sees it. `live` is text that is not saved yet. */
  view(row: TurnRow, live = ""): ConversationTurn {
    const messages = this.messagesOf(row.id).map((message) => ({
      body: JSON.parse(message.body) as ChatMessage,
      failed: Boolean(message.failed),
    }));
    const results = new Map(
      messages.flatMap(({ body, failed }) =>
        body.role === "tool" ? [[body.tool_call_id, failed] as const] : [],
      ),
    );
    const steps = messages.flatMap(({ body }): AnswerStep[] =>
      body.role === "assistant"
        ? (body.tool_calls ?? []).map((call) => {
            const { name } = call.function;
            const { why, input } = toolInput(call);
            const failed = results.get(call.id);
            return {
              id: call.id,
              tool: isAgentTool(name) ? name : "other",
              why,
              input,
              state:
                failed === undefined && row.status === "running"
                  ? "running"
                  : failed === false
                    ? "done"
                    : "failed",
            };
          })
        : [],
    );
    const last = messages.at(-1)?.body;
    const text =
      live ||
      (last?.role === "assistant" && !last.tool_calls ? last.content : "");
    return {
      id: row.id,
      question: row.question,
      page: JSON.parse(row.page) as ConversationPage,
      status: row.status,
      usedTokens: row.status === "paused" && row.rounds < row.max_rounds,
      failure: row.failure,
      cut: Boolean(row.cut),
      steps,
      text,
      // Not while the text still comes in: each piece would carry them again.
      cards: row.status === "running" ? [] : this.cardsOf(row, text),
      // An answer that can still go on may make them again.
      proposals: row.status === "done" ? this.proposalsOf(row.id) : [],
      createdAt: row.created_at,
      finishedAt: row.finished_at,
      inputTokens: row.input_tokens,
      cachedTokens: row.cached_tokens,
      outputTokens: row.output_tokens,
    };
  }

  /** What a tool returned. */
  output(turnId: number, callId: string): string | null {
    for (const { body } of this.messagesOf(turnId)) {
      const message = JSON.parse(body) as ChatMessage;
      if (message.role === "tool" && message.tool_call_id === callId)
        return message.content;
    }
    return null;
  }

  private messagesOf(turnId: number): MessageRow[] {
    return this.all<MessageRow>(
      "SELECT * FROM messages WHERE turn_id = ? ORDER BY seq",
      turnId,
    );
  }

  addMessage(
    turnId: number,
    message: ChatMessage,
    {
      failed = false,
      shared = false,
      outcome = null as CallOutcome | null,
    } = {},
  ): void {
    this.all(
      "INSERT INTO messages (turn_id, body, failed, shared, outcome) VALUES (?, ?, ?, ?, ?)",
      turnId,
      JSON.stringify(message),
      Number(failed),
      Number(shared),
      outcome && JSON.stringify(outcome),
    );
  }

  /** The calls of the last message that have no result yet. */
  openCalls(turnId: number): ChatToolCall[] {
    const messages = this.messagesOf(turnId).map(
      ({ body }) => JSON.parse(body) as ChatMessage,
    );
    const at = messages.map(({ role }) => role).lastIndexOf("assistant");
    if (at < 0) return [];
    const done = new Set(
      messages
        .slice(at + 1)
        .map((message) =>
          message.role === "tool" ? message.tool_call_id : "",
        ),
    );
    return ((messages[at] as AssistantMessage).tool_calls ?? []).filter(
      (call) => !done.has(call.id),
    );
  }

  /** Every call needs a result, or the next question is refused. */
  private closeCalls(turnId: number): void {
    for (const call of this.openCalls(turnId))
      this.addMessage(
        turnId,
        { role: "tool", tool_call_id: call.id, content: STOPPED_RESULT },
        { failed: true },
      );
  }

  /** What did not work in this answer, so that it is not tried forever. */
  failures(turnId: number): Failures {
    const inputs = new Map<string, string>();
    const calls = new Map<string, number>();
    const lines = new Map<string, number>();
    let inRow = 0;
    // A card or a result that was missing can be there now.
    const worked = () => {
      inRow = 0;
      calls.clear();
    };
    // What can work when it is tried once more may have that.
    const add = (to: Map<string, number>, key: string, retryable: boolean) =>
      to.set(key, (to.get(key) ?? 0) + (retryable ? 1 : 2));
    for (const { body, failed, outcome: kept } of this.messagesOf(turnId)) {
      const message = JSON.parse(body) as ChatMessage;
      if (message.role === "assistant")
        for (const call of message.tool_calls ?? [])
          inputs.set(call.id, callKey(call));
      if (message.role !== "tool" || message.content === STOPPED_RESULT)
        continue;
      const { content } = message;
      if (!failed) {
        worked();
        continue;
      }
      const outcome = kept
        ? (JSON.parse(kept) as CallOutcome)
        : outcomeOfText(content);
      for (const { line, retryable } of outcome.lines)
        if (!line.startsWith("show ")) add(lines, line, retryable);
      // Some commands of a call can work when others do not.
      if (outcome.partial) {
        worked();
        continue;
      }
      inRow++;
      const key = inputs.get(message.tool_call_id);
      if (key) add(calls, key, outcome.retryable);
    }
    const twice = (of: Map<string, number>) =>
      new Set([...of].flatMap(([key, n]) => (n > 1 ? [key] : [])));
    return { calls: twice(calls), lines: twice(lines), inRow };
  }

  progress(turnId: number, callId: string): CallProgress | null {
    const text = this.turn(turnId)?.progress;
    const progress = text ? (JSON.parse(text) as CallProgress) : null;
    return progress?.callId === callId ? progress : null;
  }

  saveProgress(turnId: number, progress: CallProgress): void {
    this.all(
      "UPDATE turns SET progress = ? WHERE id = ?",
      JSON.stringify(progress),
      turnId,
    );
  }

  /** The size of the last request, which a new turn begins with. */
  contextTokens(conversationId: string): number {
    return (
      this.all<{ context_tokens: number }>(
        `SELECT context_tokens FROM turns WHERE conversation_id = ?
          AND context_tokens > 0 ORDER BY id DESC LIMIT 1`,
        conversationId,
      )[0]?.context_tokens ?? 0
    );
  }

  /** Counts a try before the work, so that a crash is counted as well. */
  beginStep(turnId: number): number {
    return this.all<{ attempts: number }>(
      "UPDATE turns SET attempts = attempts + 1 WHERE id = ? RETURNING attempts",
      turnId,
    )[0]!.attempts;
  }

  endStep(turnId: number): void {
    this.all("UPDATE turns SET attempts = 0 WHERE id = ?", turnId);
  }

  /** Saves what the model wrote, with what it used. */
  addAnswer(
    turnId: number,
    message: AssistantMessage,
    usage: ChatUsage | null,
    estimatedInput: number,
    shared: boolean,
  ): void {
    this.storage.transactionSync(() => {
      const used = new Set(
        this.messagesOf(turnId).flatMap(({ body }) => {
          const other = JSON.parse(body) as ChatMessage;
          return other.role === "tool" ? [other.tool_call_id] : [];
        }),
      );
      this.addMessage(
        turnId,
        {
          ...message,
          // Some providers count the calls of each answer from zero again.
          ...(message.tool_calls && {
            tool_calls: message.tool_calls.map((call) =>
              used.has(call.id) ? { ...call, id: crypto.randomUUID() } : call,
            ),
          }),
        },
        { shared },
      );
      this.all(
        `UPDATE turns SET rounds = rounds + 1, context_tokens = ?,
          input_tokens = input_tokens + ?, cached_tokens = cached_tokens + ?,
          output_tokens = output_tokens + ? WHERE id = ?`,
        usage?.inputTokens ?? estimatedInput,
        usage?.inputTokens ?? 0,
        usage?.cachedTokens ?? 0,
        usage?.outputTokens ?? 0,
        turnId,
      );
      // Not every provider says what it used. What comes from a cache costs
      // about a tenth, which a long conversation is mostly made of.
      this.all(
        `INSERT INTO spent VALUES (?1, ?2)
          ON CONFLICT (turn_id) DO UPDATE SET tokens = tokens + ?2`,
        turnId,
        usage
          ? Math.round(
              usage.inputTokens - usage.cachedTokens * 0.9 + usage.outputTokens,
            )
          : estimatedInput,
      );
    });
  }

  finish(
    turnId: number,
    status: Exclude<AnswerStatus, "running">,
    now: number,
    { failure = null as AnswerFailure | null, cut = false } = {},
  ): void {
    this.all(
      `UPDATE turns SET status = ?, failure = ?, cut = ?, finished_at = ?,
        attempts = 0 WHERE id = ?`,
      status,
      failure,
      Number(cut),
      now,
      turnId,
    );
  }

  /** Whether the user has to say that the answer may go on. */
  isUsedUp({ id, rounds, max_rounds }: TurnRow): boolean {
    return rounds >= max_rounds || this.spent(id) >= TOKENS_PER_ANSWER;
  }

  private spent(turnId: number): number {
    return (
      this.all<{ tokens: number }>(
        "SELECT tokens FROM spent WHERE turn_id = ?",
        turnId,
      )[0]?.tokens ?? 0
    );
  }

  /** Goes on where the answer ended, with new rounds and tokens. */
  resume(turnId: number): void {
    // Half an answer is written again as a whole.
    const last = this.messagesOf(turnId).at(-1);
    const message = last && (JSON.parse(last.body) as ChatMessage);
    if (message?.role === "assistant" && !message.tool_calls)
      this.all("DELETE FROM messages WHERE seq = ?", last!.seq);
    this.all(
      `UPDATE turns SET status = 'running', failure = NULL, cut = 0,
        finished_at = NULL, attempts = 0, max_rounds = rounds + ? WHERE id = ?`,
      ROUNDS_PER_ANSWER,
      turnId,
    );
    this.all("DELETE FROM spent WHERE turn_id = ?", turnId);
  }

  /** Adds to the sites whose data the messages of a turn may hold. */
  noteSites(turnId: number, siteIds: readonly string[]): void {
    const known = this.sitesOf(this.turn(turnId)?.sites) ?? [];
    this.all(
      "UPDATE turns SET sites = ? WHERE id = ?",
      JSON.stringify([...new Set([...known, ...siteIds])].sort()),
      turnId,
    );
  }

  private sitesOf(sites: string | null | undefined): string[] | null {
    return sites ? (JSON.parse(sites) as string[]) : null;
  }

  /** Whether the user may still read all that a turn was made from. */
  isReadable(turnId: number, siteIds: readonly string[]): boolean {
    const noted = this.sitesOf(this.turn(turnId)?.sites);
    if (!noted) return false;
    const now = new Set(siteIds);
    return noted.every((id) => now.has(id));
  }

  /**
   * Begins the answer again for the model, after the user lost a site that it
   * was reading. The steps stay for the user to see.
   */
  restart(
    turnId: number,
    message: string,
    siteIds: readonly string[],
    shared: boolean,
  ): void {
    this.storage.transactionSync(() => {
      const [first] = this.messagesOf(turnId);
      if (!first) return;
      this.all(
        "UPDATE messages SET hidden = 1 WHERE turn_id = ? AND seq > ?",
        turnId,
        first.seq,
      );
      this.all(
        "UPDATE messages SET body = ?, shared = ? WHERE seq = ?",
        JSON.stringify({ role: "user", content: message }),
        Number(shared),
        first.seq,
      );
      this.all(
        "UPDATE turns SET sites = ? WHERE id = ?",
        JSON.stringify([...siteIds].sort()),
        turnId,
      );
    });
  }

  /**
   * What the model gets, without the instructions. What was written while more
   * was shared is left out once it is not shared anymore.
   */
  history(
    conversationId: string,
    details: boolean,
    siteIds: readonly string[],
  ): ChatMessage[] {
    return this.all<{
      id: number;
      kept: Kept;
      status: AnswerStatus;
      question: string;
    }>(
      "SELECT id, kept, status, question FROM turns WHERE conversation_id = ? ORDER BY id",
      conversationId,
    ).flatMap(({ id, kept, status, question }): ChatMessage[] => {
      if (kept === Kept.None) return [];
      // Only the words of the user: the rest may tell of a site they lost.
      if (status !== "running" && !this.isReadable(id, siteIds))
        return [
          { role: "user", content: question },
          { role: "assistant", content: NOT_READABLE_ANYMORE },
        ];
      const all = this.messagesOf(id).filter(({ hidden }) => !hidden);
      const rows = details ? all : withoutShared(all);
      const messages = rows.map((row): ChatMessage => {
        const message = JSON.parse(row.body) as ChatMessage;
        return row.trimmed && message.role === "tool"
          ? { ...message, content: headsOf(message.content) }
          : message;
      });
      if (rows.length < all.length && messages.at(-1)?.role !== "assistant") {
        // The answer that is written now begins again with its question.
        if (status === "running") return messages;
        messages.push({ role: "assistant", content: NOT_SHARED_ANYMORE });
      }
      if (kept === Kept.All) return messages;
      const last = messages.at(-1);
      return [
        messages[0]!,
        {
          role: "assistant",
          content:
            (last?.role === "assistant" && last.content) || "(no answer)",
        },
      ];
    });
  }

  /**
   * Makes the history shorter, at the price of the cache of the provider: first
   * what was read for earlier answers, then what was read for this one.
   * Results stay available by their number.
   */
  shorten(conversationId: string, turnId: number): boolean {
    return this.storage.transactionSync(() => {
      const earlier = this.all(
        `UPDATE turns SET kept = ${Kept.Brief}
          WHERE conversation_id = ? AND id < ? AND kept = ${Kept.All} RETURNING id`,
        conversationId,
        turnId,
      ).length;
      const dropped = this.all(
        `UPDATE turns SET kept = ${Kept.None}
          WHERE conversation_id = ?1 AND kept = ${Kept.Brief} AND id NOT IN (
            SELECT id FROM turns WHERE conversation_id = ?1 ORDER BY id DESC
            LIMIT ${MAX_BRIEF_TURNS}) RETURNING id`,
        conversationId,
      ).length;
      if (earlier + dropped > 0) return true;
      const outputs = this.messagesOf(turnId).filter(
        ({ body }) => (JSON.parse(body) as ChatMessage).role === "tool",
      );
      const old = outputs.slice(0, -2).filter(({ trimmed }) => !trimmed);
      for (const { seq } of old)
        this.all("UPDATE messages SET trimmed = 1 WHERE seq = ?", seq);
      return old.length > 0;
    });
  }

  private cardsOf(row: TurnRow, text: string): AnswerCard[] {
    return cardIdsOf(text).flatMap(
      (id) => this.card(row.conversation_id, row.id, id) ?? [],
    );
  }

  /** A card as it was in this turn. */
  card(conversationId: string, turnId: number, id: string): AnswerCard | null {
    const [saved] = this.all<{ body: string }>(
      `SELECT body FROM cards WHERE conversation_id = ? AND id = ?
        AND turn_id <= ? ORDER BY turn_id DESC LIMIT 1`,
      conversationId,
      id,
      turnId,
    );
    return saved ? (JSON.parse(saved.body) as AnswerCard) : null;
  }

  private proposalsOf(turnId: number): AnswerProposal[] {
    return this.all<{ body: string; created: string | null }>(
      "SELECT body, created FROM proposals WHERE turn_id = ? ORDER BY rowid",
      turnId,
    ).map(({ body, created }) => ({
      ...(JSON.parse(body) as Omit<AnswerProposal, "created">),
      created: created
        ? (JSON.parse(created) as AnswerProposal["created"])
        : null,
    }));
  }

  /** What the user saved already stays as it is. */
  saveProposal(
    turnId: number,
    proposal: Omit<AnswerProposal, "created">,
  ): void {
    if (!this.turn(turnId)) return;
    this.all(
      `INSERT INTO proposals (turn_id, id, body) VALUES (?, ?, ?)
        ON CONFLICT (turn_id, id) DO UPDATE SET body = excluded.body
        WHERE created IS NULL`,
      turnId,
      proposal.id,
      JSON.stringify(proposal),
    );
  }

  markCreated(
    turnId: number,
    id: string,
    created: NonNullable<AnswerProposal["created"]>,
  ): void {
    this.all(
      "UPDATE proposals SET created = ? WHERE turn_id = ? AND id = ? AND created IS NULL",
      JSON.stringify(created),
      turnId,
      id,
    );
  }

  saveCard(conversationId: string, turnId: number, card: AnswerCard): void {
    // The conversation may be deleted while its cards are read.
    if (this.turn(turnId)?.conversation_id !== conversationId) return;
    this.all(
      "INSERT OR REPLACE INTO cards VALUES (?, ?, ?, ?)",
      conversationId,
      card.id,
      turnId,
      JSON.stringify(card),
    );
  }

  /** The numbered results of a conversation. */
  results(
    conversationId: string,
    turnId: number,
    details: boolean,
  ): CliResults {
    return {
      get: (id) => {
        const number = /^r([1-9]\d*)$/.exec(id)?.[1];
        const [row] = number
          ? this.all<{ body: string }>(
              "SELECT body FROM results WHERE conversation_id = ? AND number = ? AND shared <= ?",
              conversationId,
              Number(number),
              Number(details),
            )
          : [];
        return row && (JSON.parse(row.body) as CliResult);
      },
      ids: () =>
        this.all<{ number: number }>(
          "SELECT number FROM results WHERE conversation_id = ? AND shared <= ? ORDER BY number DESC LIMIT 30",
          conversationId,
          Number(details),
        )
          .map(({ number }) => `r${number}`)
          .reverse(),
      add: (result) => {
        // The conversation may be deleted while its commands run.
        if (this.turn(turnId)?.conversation_id !== conversationId) return "r0";
        const [row] = this.all<{ number: number }>(
          `INSERT INTO results (conversation_id, number, turn_id, body, shared)
            SELECT ?1, COALESCE(MAX(number), 0) + 1, ?2, ?3, ?4 FROM results
            WHERE conversation_id = ?1 RETURNING number`,
          conversationId,
          turnId,
          JSON.stringify(result),
          Number(details),
        );
        return `r${row!.number}`;
      },
    };
  }
}

/** The messages that may still be sent. A call goes with all its results. */
function withoutShared(rows: readonly MessageRow[]): MessageRow[] {
  const calls = new Set<string>();
  return rows.flatMap((row) => {
    const message = JSON.parse(row.body) as ChatMessage;
    if (message.role === "user") {
      if (!row.shared) return [row];
      const content = String(message.content).replace(
        /^<context>[^]*?<\/context>\n/,
        "",
      );
      return [{ ...row, body: JSON.stringify({ ...message, content }) }];
    }
    if (row.shared) return [];
    if (message.role === "tool")
      return calls.has(message.tool_call_id) ? [row] : [];
    if (message.role === "assistant")
      for (const { id } of message.tool_calls ?? []) calls.add(id);
    return [row];
  });
}

/** The first lines of each result in an output, without its rows. */
function headsOf(output: string): string {
  const heads = output
    .split("\n\n")
    .map((part) => part.split("\n").slice(0, 2).join("\n").slice(0, 300));
  return `${heads.join("\n\n")}\n(The rows were removed to save space. Use show to read them again.)`;
}
