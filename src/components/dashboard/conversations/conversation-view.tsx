import { useCallback, useEffect, useRef } from "react";
import { Button } from "@insightflare/ui/button";
import { Spinner } from "@insightflare/ui/spinner";
import { RiSparkling2Line } from "@remixicon/react";
import { toast } from "sonner";

import { PendingTurn, Turn } from "@/components/dashboard/conversations/answer";
import { Composer } from "@/components/dashboard/conversations/composer";
import {
  useConversation,
  useConversations,
} from "@/components/dashboard/conversations/conversations-provider";
import {
  type ConversationAction,
  type ConversationPage,
  type ConversationTurn,
  MAX_RUNNING_ANSWERS,
} from "@/lib/ai/conversations";
import { formatI18nTemplate } from "@/lib/i18n/template";

const NEAR_END = 80;
const EXAMPLES = ["compare", "sources", "pages"] as const;

/** Follows an answer while it grows, unless the user has scrolled away. */
function useFollow(key: string, enabled: boolean) {
  const root = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  useEffect(() => {
    const content = root.current;
    const scroller = content?.closest<HTMLElement>("[data-scrollbar-axis]");
    if (!enabled || !content || !scroller) return;
    following.current = true;
    const toEnd = () => {
      if (following.current) scroller.scrollTop = scroller.scrollHeight;
    };
    const onScroll = () => {
      following.current =
        scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <
        NEAR_END;
    };
    toEnd();
    const observer = new ResizeObserver(toEnd);
    observer.observe(content);
    scroller.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      observer.disconnect();
      scroller.removeEventListener("scroll", onScroll);
    };
  }, [key, enabled]);
  const follow = useCallback(() => {
    following.current = true;
  }, []);
  return { root, follow };
}

/** Reads an answer that finished while nobody looked, once somebody does. */
function useMarkRead(id: string | null, unread: boolean) {
  const { act } = useConversations();
  useEffect(() => {
    if (id === null || !unread) return;
    const read = () => {
      if (document.visibilityState !== "visible") return;
      document.removeEventListener("visibilitychange", read);
      act(id, { action: "read" }).catch(() => {
        // It stays unread and is tried again when it is opened again.
      });
    };
    document.addEventListener("visibilitychange", read);
    read();
    return () => document.removeEventListener("visibilitychange", read);
  }, [act, id, unread]);
}

/** One conversation, the same on its page and in the panel. */
export function ConversationView({
  id,
  autoFocus = false,
}: {
  id: string | null;
  autoFocus?: boolean;
}) {
  const { messages, watch, act, ask, asking, page } = useConversations();
  const copy = messages.conversations;
  const query = useConversation(id);
  const detail = id === null ? undefined : query.data;
  const pending = asking?.id === id ? asking : null;
  const turns = (detail?.turns ?? []).filter(
    (turn) => turn.id !== pending?.replaces,
  );
  const last = turns.at(-1);
  const { root, follow } = useFollow(
    id ?? "",
    turns.length > 0 || pending !== null,
  );
  useEffect(() => watch(), [watch]);
  useMarkRead(id, detail?.conversation.unread ?? false);

  const run = useCallback(
    async (action: ConversationAction) => {
      if (id === null) return;
      try {
        const result = await act(id, action);
        if (!result.ok)
          toast.error(
            formatI18nTemplate(copy.refusals[result.reason], {
              count: MAX_RUNNING_ANSWERS,
            }),
          );
      } catch {
        toast.error(copy.failed);
      }
    },
    [act, copy, id],
  );
  const send = useCallback(
    (question: string, page: ConversationPage, replaces?: number) => {
      follow();
      void ask({ id, question, page, replaces });
    },
    [ask, follow, id],
  );
  // The same question again keeps what it was asked about.
  const askAgain = useCallback(
    (question: string, turn: ConversationTurn) =>
      send(question, turn.page, turn.id),
    [send],
  );
  const goOn = useCallback(
    (turn: ConversationTurn) => {
      follow();
      void run({ action: "continue", turnId: turn.id });
    },
    [follow, run],
  );

  if (id !== null && detail === null)
    return (
      <p
        role="status"
        className="flex flex-1 items-center justify-center py-12 text-center text-sm text-muted-foreground"
      >
        {copy.gone}
      </p>
    );
  if (id !== null && !detail)
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 py-12 text-sm text-muted-foreground">
        {query.isError ? (
          <>
            <p role="alert">{copy.loadFailed}</p>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => void query.refetch()}
            >
              {copy.retry}
            </Button>
          </>
        ) : (
          <Spinner aria-label={messages.common.loading} />
        )}
      </div>
    );
  return (
    <div ref={root} className="flex min-w-0 flex-1 flex-col">
      <div className="flex-1 space-y-6 pb-4">
        {turns.map((turn) => (
          <Turn
            key={turn.id}
            conversationId={id!}
            turn={turn}
            onAsk={turn === last && !pending ? askAgain : undefined}
            onContinue={turn === last && !pending ? goOn : undefined}
          />
        ))}
        {pending ? (
          <PendingTurn question={pending.question} page={pending.page} />
        ) : null}
        {turns.length === 0 && !pending ? (
          <div className="flex flex-col items-start gap-4 py-6">
            <RiSparkling2Line
              aria-hidden
              className="size-6 text-muted-foreground"
            />
            <p className="text-sm">{copy.description}</p>
            <div className="w-full space-y-1.5">
              <p className="text-xs text-muted-foreground">
                {copy.examples.title}
              </p>
              {EXAMPLES.map((key) => (
                <Button
                  key={key}
                  type="button"
                  variant="outline"
                  className="h-auto min-h-8 w-full justify-start py-1.5 text-start whitespace-normal"
                  disabled={asking !== null}
                  onClick={() => send(copy.examples[key], page)}
                >
                  {copy.examples[key]}
                </Button>
              ))}
            </div>
          </div>
        ) : null}
      </div>
      <div className="sticky bottom-0 bg-background pt-2">
        <Composer
          key={id ?? ""}
          id={id}
          turns={turns}
          running={last?.status === "running"}
          autoFocus={autoFocus}
          onAsk={send}
          onStop={() => void run({ action: "stop", turnId: last?.id ?? 0 })}
        />
      </div>
    </div>
  );
}
