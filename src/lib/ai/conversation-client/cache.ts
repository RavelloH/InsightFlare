import type { QueryClient } from "@tanstack/react-query";

import type {
  ConversationActionResult,
  ConversationDetail,
  ConversationEvent,
  ConversationList,
  ConversationTurn,
} from "@/lib/ai/conversations";

const MAX_READS = 3;

export const conversationKeys = {
  all: (userId: string) => ["dashboard", "conversations", userId] as const,
  list: (userId: string) => [...conversationKeys.all(userId), "list"] as const,
  details: (userId: string) =>
    [...conversationKeys.all(userId), "detail"] as const,
  detail: (userId: string, id: string) =>
    [...conversationKeys.details(userId), id] as const,
  output: (userId: string, id: string, turnId: number, stepId: string) =>
    [...conversationKeys.all(userId), "output", id, turnId, stepId] as const,
};

export function applyToList(
  list: ConversationList,
  event: ConversationEvent,
): ConversationList {
  if (event.type === "conversation")
    return {
      ...list,
      conversations: [
        event.conversation,
        ...list.conversations.filter(({ id }) => id !== event.conversation.id),
      ].sort((a, b) => b.askedAt - a.askedAt),
    };
  if (event.type === "deleted")
    return {
      ...list,
      conversations: list.conversations.filter(
        ({ id }) =>
          event.conversationId !== null && id !== event.conversationId,
      ),
    };
  return list;
}

/** Null when something is missing between the event and what is known. */
export function applyToDetail(
  detail: ConversationDetail,
  event: Exclude<ConversationEvent, { type: "deleted" }>,
): ConversationDetail | null {
  if (event.type === "conversation")
    return { ...detail, conversation: event.conversation };
  const turnId = event.type === "turn" ? event.turn.id : event.turnId;
  const known = detail.turns.find(({ id }) => id === turnId);
  // It may also have taken the place of another one.
  if (!known) return null;
  const withTurn = (turn: ConversationTurn) => ({
    ...detail,
    turns: detail.turns.map((old) => (old === known ? turn : old)),
  });
  if (event.type === "turn") return withTurn(event.turn);
  if (event.at > known.text.length) return null;
  // What was read can already contain some of it.
  const text = known.text.slice(0, event.at) + event.text;
  return text.length > known.text.length
    ? withTurn({ ...known, text })
    : detail;
}

/** Keeps up to date what was read of the conversations of a user. */
export class ConversationCache {
  /** Events during a read, which its result may not contain. */
  private readonly reads = new Map<string, Set<ConversationEvent[]>>();

  constructor(
    private readonly client: QueryClient,
    private readonly userId: string,
  ) {}

  async read(
    id: string,
    fetch: () => Promise<ConversationDetail | null>,
  ): Promise<ConversationDetail | null> {
    for (let count = 1; ; count++) {
      const events: ConversationEvent[] = [];
      const waiting = this.reads.get(id) ?? new Set();
      this.reads.set(id, waiting.add(events));
      let detail: ConversationDetail | null;
      try {
        detail = await fetch();
      } finally {
        waiting.delete(events);
        if (waiting.size === 0) this.reads.delete(id);
      }
      let complete = true;
      for (const event of events) {
        if (event.type === "deleted") return null;
        if (!detail) break;
        const next = applyToDetail(detail, event);
        if (next) detail = next;
        else complete = false;
      }
      if (complete || count === MAX_READS) return detail;
    }
  }

  apply(event: ConversationEvent): void {
    const { client, userId } = this;
    client.setQueryData<ConversationList>(
      conversationKeys.list(userId),
      (list) => list && applyToList(list, event),
    );
    if (event.type === "deleted") {
      const { conversationId } = event;
      for (const [id, waiting] of this.reads)
        if (conversationId === null || conversationId === id)
          for (const events of waiting) events.push(event);
      client.setQueriesData(
        {
          queryKey:
            conversationId === null
              ? conversationKeys.details(userId)
              : conversationKeys.detail(userId, conversationId),
        },
        null,
      );
      return;
    }
    const id =
      event.type === "conversation"
        ? event.conversation.id
        : event.conversationId;
    for (const events of this.reads.get(id) ?? []) events.push(event);
    const queryKey = conversationKeys.detail(userId, id);
    const detail = client.getQueryData<ConversationDetail | null>(queryKey);
    if (!detail) return;
    const next = applyToDetail(detail, event);
    if (next) client.setQueryData(queryKey, next);
    // A read that already runs has kept the event.
    else void client.invalidateQueries({ queryKey }, { cancelRefetch: false });
  }

  /** The result of an action, which arrives before or after its events. */
  accept(result: ConversationActionResult, replaced?: number): void {
    if (!result.ok) return;
    const { conversation, turn } = result;
    const queryKey = conversationKeys.detail(this.userId, conversation.id);
    if (turn) {
      let known = false;
      this.client.setQueryData<ConversationDetail | null>(
        queryKey,
        (detail) => {
          const turns = (detail?.turns ?? []).filter(
            ({ id }) => id !== replaced,
          );
          known = turns.some(({ id }) => id === turn.id);
          return {
            conversation,
            turns: known ? turns : [...turns, turn],
          };
        },
      );
      // Which of the two is newer cannot be told.
      if (known) void this.client.invalidateQueries({ queryKey });
    }
    this.client.setQueryData<ConversationList>(
      conversationKeys.list(this.userId),
      (list) =>
        list && applyToList(list, { type: "conversation", conversation }),
    );
  }

  /** After a new connection, since nothing is sent twice. */
  refresh(): void {
    for (const queryKey of [
      conversationKeys.list(this.userId),
      conversationKeys.details(this.userId),
    ])
      void this.client.invalidateQueries({ queryKey });
  }
}
