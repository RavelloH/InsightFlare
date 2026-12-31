import { useCallback, useEffect, useRef } from "react";
import { Button } from "@insightflare/ui/button";
import { Spinner } from "@insightflare/ui/spinner";
import {
  RiFileTextLine,
  RiLineChartLine,
  RiShareForwardLine,
  RiSparkling2Line,
} from "@remixicon/react";
import { toast } from "sonner";

import {
  PendingTurn,
  Turn,
  usePageLabel,
} from "@/components/dashboard/conversations/answer";
import { Composer } from "@/components/dashboard/conversations/composer";
import {
  useConversation,
  useConversationList,
  useConversations,
} from "@/components/dashboard/conversations/conversations-provider";
import {
  type ConversationAction,
  type ConversationPage,
  type ConversationTurn,
  MAX_RUNNING_ANSWERS,
} from "@/lib/ai/conversations";
import { formatI18nTemplate } from "@/lib/i18n/template";
import { cn } from "@/lib/utils";

const NEAR_END = 80;
const EXAMPLES = [
  { key: "compare", icon: RiLineChartLine },
  { key: "sources", icon: RiShareForwardLine },
  { key: "pages", icon: RiFileTextLine },
] as const;

/** Before the first question. */
function Welcome({
  disabled,
  onAsk,
}: {
  disabled: boolean;
  onAsk: (question: string) => void;
}) {
  const copy = useConversations().messages.conversations;
  const available = useConversationList().data?.available !== false;
  return (
    <div className="@container flex flex-1 flex-col items-center justify-center gap-6 py-8">
      <div className="space-y-2 text-center">
        <RiSparkling2Line
          aria-hidden
          className="mx-auto size-6 text-muted-foreground"
        />
        <p className="text-lg font-medium text-balance">{copy.welcome}</p>
        <p className="text-sm text-balance text-muted-foreground">
          {copy.description}
        </p>
      </div>
      {available ? (
        <div
          role="group"
          aria-label={copy.examples.title}
          className="grid w-full gap-2 @lg:grid-cols-3"
        >
          {EXAMPLES.map(({ key, icon: Icon }) => (
            <button
              key={key}
              type="button"
              className="flex cursor-pointer items-center gap-3 border border-border p-3 text-start text-xs leading-relaxed transition-colors outline-none hover:bg-muted/60 focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 @lg:flex-col @lg:items-start"
              disabled={disabled}
              onClick={() => onAsk(copy.examples[key])}
            >
              <Icon
                aria-hidden
                className="size-4 shrink-0 text-muted-foreground"
              />
              {copy.examples[key]}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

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
function useMarkRead(id: string | null, unread: boolean, covered: boolean) {
  const { act } = useConversations();
  useEffect(() => {
    if (id === null || !unread || covered) return;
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
  }, [act, covered, id, unread]);
}

/** One conversation, the same on its page and in the panel. */
export function ConversationView({
  id,
  autoFocus = false,
  covered = false,
}: {
  id: string | null;
  autoFocus?: boolean;
  /** Something else is shown in its place, so new answers stay unread. */
  covered?: boolean;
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
  const pageLabel = usePageLabel();
  const contextOf = (page: ConversationPage) => {
    const { site, time, filter } = pageLabel(page);
    return [page.siteId ? site : copy.context.allSites, time, filter]
      .filter(Boolean)
      .join(" · ");
  };
  /** Not repeated while it stays the same. */
  const contexts = [...turns, ...(pending ? [pending] : [])]
    .map((turn) => contextOf(turn.page))
    .map((context, index, all) =>
      context === all[index - 1] ? null : context,
    );
  useEffect(() => watch(), [watch]);
  useMarkRead(id, detail?.conversation.unread ?? false, covered);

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
      {contexts.length === 0 ? (
        <Welcome
          disabled={asking !== null}
          onAsk={(question) => send(question, page)}
        />
      ) : null}
      <div className={cn("space-y-8 pb-6", contexts.length > 0 && "flex-1")}>
        {turns.map((turn, index) => (
          <Turn
            key={turn.id}
            conversationId={id!}
            turn={turn}
            context={contexts[index] ?? null}
            onAsk={turn === last && !pending ? askAgain : undefined}
            onContinue={turn === last && !pending ? goOn : undefined}
          />
        ))}
        {pending ? (
          <PendingTurn
            question={pending.question}
            page={pending.page}
            context={contexts.at(-1) ?? null}
          />
        ) : null}
      </div>
      <div className="sticky bottom-0 bg-background before:pointer-events-none before:absolute before:inset-x-0 before:bottom-full before:h-6 before:bg-linear-to-t before:from-background before:to-transparent">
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
