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
  if (conversation?.running)
    return (
      <Spinner
        aria-label={copy.running}
        className="size-3.5 shrink-0 text-muted-foreground"
      />
    );
  if (conversation?.unread)
    return (
      <span
        role="img"
        aria-label={copy.unread}
        title={copy.unread}
        className="size-2 shrink-0 bg-primary"
      />
    );
  return null;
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
