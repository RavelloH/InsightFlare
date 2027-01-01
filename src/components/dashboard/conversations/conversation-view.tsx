import {
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Button } from "@insightflare/ui/button";
import { Spinner } from "@insightflare/ui/spinner";
import {
  RiArrowDownLine,
  RiBarChartHorizontalLine,
  RiDashboardLine,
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
  isDemo,
  useConversation,
  useConversationList,
  useConversations,
} from "@/components/dashboard/conversations/conversations-provider";
import { useQuestionPage } from "@/components/dashboard/conversations/question-page";
import { Reveal } from "@/components/dashboard/custom-dashboards/canvas-editor-motion";
import {
  type ConversationAction,
  type ConversationPage,
  type ConversationTurn,
  MAX_RUNNING_ANSWERS,
} from "@/lib/ai/conversations";
import { formatI18nTemplate } from "@/lib/i18n/template";
import { cn } from "@/lib/utils";

const NEAR_END = 80;
const SITE_EXAMPLES = [
  { key: "summary", icon: RiDashboardLine },
  { key: "compare", icon: RiLineChartLine },
  { key: "sources", icon: RiShareForwardLine },
  { key: "pages", icon: RiFileTextLine },
] as const;
const ALL_EXAMPLES = [
  { key: "overview", icon: RiDashboardLine },
  { key: "growth", icon: RiLineChartLine },
  { key: "ranking", icon: RiBarChartHorizontalLine },
] as const;

/** Before the first question. */
function Welcome({
  siteId,
  disabled,
  onAsk,
  children,
}: {
  siteId: string | null;
  disabled: boolean;
  onAsk: (question: string) => void;
  /** Where the question is written. */
  children: ReactNode;
}) {
  const copy = useConversations().messages.conversations;
  const available = useConversationList().data?.available !== false;
  const examples = siteId || isDemo ? SITE_EXAMPLES : ALL_EXAMPLES;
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
      <div className="w-full">{children}</div>
      <div className="w-full">
        <Reveal
          id={available ? examples.map(({ key }) => key).join() : ""}
          className="py-px"
        >
          {available ? (
            <div
              role="group"
              aria-label={copy.examples.title}
              className={cn(
                "grid w-full gap-2",
                examples.length === 4
                  ? "@lg:grid-cols-2 @2xl:grid-cols-4"
                  : "@lg:grid-cols-3",
              )}
            >
              {examples.map(({ key, icon: Icon }) => (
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
        </Reveal>
      </div>
    </div>
  );
}

/** Follows an answer while it grows, unless the user has scrolled away. */
function useFollow(key: string, enabled: boolean) {
  const [away, setAway] = useState(false);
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
      setAway(!following.current);
    };
    setAway(false);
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
  const goToEnd = useCallback(() => {
    following.current = true;
    const scroller = root.current?.closest<HTMLElement>(
      "[data-scrollbar-axis]",
    );
    if (scroller) scroller.scrollTop = scroller.scrollHeight;
  }, []);
  return { root, follow, goToEnd, away };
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
  const { messages, watch, act, ask, asking } = useConversations();
  const copy = messages.conversations;
  const query = useConversation(id);
  const detail = id === null ? undefined : query.data;
  const pending = asking?.id === id ? asking : null;
  const turns = (detail?.turns ?? []).filter(
    (turn) => turn.id !== pending?.replaces,
  );
  const last = turns.at(-1);
  const { root, follow, goToEnd, away } = useFollow(
    id ?? "",
    turns.length > 0 || pending !== null,
  );
  const about = useQuestionPage(id, turns);
  const pageLabel = usePageLabel();
  const contextOf = (page: ConversationPage) => {
    const { site, time, filter, place } = pageLabel(page);
    return [
      page.siteId ? site : place ? null : copy.context.allSites,
      place,
      time,
      filter,
    ]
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

  const composer = (
    <Composer
      key={id ?? ""}
      id={id}
      about={about}
      running={last?.status === "running"}
      autoFocus={autoFocus}
      onAsk={send}
      onStop={() => void run({ action: "stop", turnId: last?.id ?? 0 })}
    />
  );
  const view =
    id !== null && detail === null
      ? "gone"
      : id !== null && !detail
        ? query.isError
          ? "error"
          : "loading"
        : contexts.length === 0
          ? "welcome"
          : "turns";
  return (
    <div ref={root} className="flex min-w-0 flex-1 flex-col">
      <AutoTransition
        initial={false}
        transitionKey={view}
        duration={0.15}
        className="flex min-w-0 flex-1 flex-col"
      >
        {view === "gone" ? (
          <p
            role="status"
            className="flex flex-1 items-center justify-center py-12 text-center text-sm text-muted-foreground"
          >
            {copy.gone}
          </p>
        ) : view === "error" || view === "loading" ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 py-12 text-sm text-muted-foreground">
            {view === "error" ? (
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
        ) : view === "welcome" ? (
          <Welcome
            siteId={about.page.siteId}
            disabled={asking !== null}
            onAsk={(question) => send(question, about.page)}
          >
            {composer}
          </Welcome>
        ) : (
          <>
            <div className="flex-1 space-y-8 pb-6">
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
              <AutoTransition
                initial={false}
                transitionKey={away ? "away" : "end"}
                duration={0.15}
                className="absolute bottom-full left-1/2 -translate-x-1/2 pb-2"
              >
                {away ? (
                  <Button
                    type="button"
                    size="icon-sm"
                    variant="outline"
                    className="bg-background text-muted-foreground"
                    aria-label={copy.toEnd}
                    title={copy.toEnd}
                    onClick={goToEnd}
                  >
                    <RiArrowDownLine />
                  </Button>
                ) : null}
              </AutoTransition>
              {composer}
            </div>
          </>
        )}
      </AutoTransition>
    </div>
  );
}
