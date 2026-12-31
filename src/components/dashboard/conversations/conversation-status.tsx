import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Spinner } from "@insightflare/ui/spinner";

import {
  useConversationList,
  useConversations,
} from "@/components/dashboard/conversations/conversations-provider";
import type { ConversationSummary } from "@/lib/ai/conversations";

/** Whether there is an answer in progress, or one that nobody has seen. */
export function ConversationStatus({
  conversation,
}: {
  conversation: Pick<ConversationSummary, "running" | "unread"> | undefined;
}) {
  const copy = useConversations().messages.conversations;
  const state = conversation?.running
    ? "running"
    : conversation?.unread
      ? "unread"
      : "none";
  return (
    <AutoTransition
      as="span"
      initial={false}
      transitionKey={state}
      duration={0.15}
      type="scale"
      className="flex shrink-0 empty:hidden"
    >
      {state === "running" ? (
        <Spinner
          aria-label={copy.running}
          className="size-3.5 text-muted-foreground"
        />
      ) : state === "unread" ? (
        <span
          role="img"
          aria-label={copy.unread}
          title={copy.unread}
          className="size-2 bg-primary"
        />
      ) : null}
    </AutoTransition>
  );
}

/** The same for all of them together. */
export function ConversationsStatus() {
  const conversations = useConversationList().data?.conversations ?? [];
  return (
    <ConversationStatus
      conversation={{
        running: conversations.some(({ running }) => running),
        unread: conversations.some(({ unread }) => unread),
      }}
    />
  );
}
