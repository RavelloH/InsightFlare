import { lazy, memo, Suspense, useMemo, useState } from "react";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Button } from "@insightflare/ui/button";
import { Clickable } from "@insightflare/ui/clickable";
import { Disclosure } from "@insightflare/ui/disclosure";
import { Spinner } from "@insightflare/ui/spinner";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@insightflare/ui/tooltip";
import {
  RiCheckLine,
  RiDashboardLine,
  RiErrorWarningLine,
  RiFileCopyLine,
  RiPencilLine,
} from "@remixicon/react";
import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";

import { Fitting } from "@/components/dashboard/common/fitting";
import { AnswerCards } from "@/components/dashboard/conversations/answer-cards";
import {
  AnswerMarkdown,
  CodeBlock,
} from "@/components/dashboard/conversations/answer-markdown";
import { useConversations } from "@/components/dashboard/conversations/conversations-provider";
import { Proposals } from "@/components/dashboard/conversations/proposals";
import { useConversationSites } from "@/components/dashboard/conversations/question-page";
import {
  Reveal,
  Row,
} from "@/components/dashboard/custom-dashboards/canvas-editor-motion";
import { formatDateSpan } from "@/components/dashboard/shell/dashboard-header-controls/range";
import { answerParts, answerText } from "@/lib/ai/answer-parts";
import { conversationKeys } from "@/lib/ai/conversation-client/cache";
import {
  failureText,
  isPartOfDay,
  runningStep,
} from "@/lib/ai/conversation-client/text";
import {
  type AnswerStep,
  canSaveCard,
  type ConversationPage,
  type ConversationPlace,
  type ConversationTurn,
  MAX_QUESTION_LENGTH,
  ROUNDS_PER_ANSWER,
} from "@/lib/ai/conversations";
import { durationFormat, numberFormat } from "@/lib/dashboard/format";
import { resolveCountryLabel } from "@/lib/i18n/code-labels";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";
import { cn } from "@/lib/utils";

const SaveCardsDialog = lazy(() =>
  import("@/components/dashboard/conversations/save-cards-dialog").then(
    ({ SaveCardsDialog }) => ({ default: SaveCardsDialog }),
  ),
);

/** JSON is easier to read over several lines. */
const inputOf = ({ tool, input }: AnswerStep) => {
  if (tool !== "cards" && tool !== "propose" && tool !== "get_help")
    return input;
  try {
    return JSON.stringify(JSON.parse(input), null, 2);
  } catch {
    return input;
  }
};

function StepResult({
  conversationId,
  turnId,
  step,
}: {
  conversationId: string;
  turnId: number;
  step: AnswerStep;
}) {
  const { messages, backend, userId } = useConversations();
  const copy = messages.conversations;
  const output = useQuery({
    queryKey: conversationKeys.output(userId, conversationId, turnId, step.id),
    queryFn: ({ signal }) =>
      backend.output(conversationId, turnId, step.id, signal),
    staleTime: Number.POSITIVE_INFINITY,
  });
  const state =
    output.data !== undefined ? "done" : output.isError ? "failed" : "loading";
  return (
    <AutoTransition initial={false} transitionKey={state} duration={0.15}>
      {output.data !== undefined ? (
        <CodeBlock text={output.data} />
      ) : output.isError ? (
        <p role="alert">{copy.steps.resultFailed}</p>
      ) : (
        <Spinner />
      )}
    </AutoTransition>
  );
}

const STEP_ICONS = {
  done: <RiCheckLine aria-hidden className="size-3.5" />,
  failed: <RiErrorWarningLine aria-hidden className="size-3.5" />,
  running: <Spinner className="size-3.5" />,
};

/** What the agent looked up, and why. */
function Steps({
  conversationId,
  turn,
}: {
  conversationId: string;
  turn: Pick<ConversationTurn, "id" | "steps" | "status" | "text">;
}) {
  const { steps: copy } = useConversations().messages.conversations;
  const { steps, status } = turn;
  const running = status === "running";
  const current = runningStep(turn);
  const title = running
    ? current?.why.trim() || (turn.text ? copy.writing : copy.thinking)
    : formatI18nTemplate(copy.count, { count: steps.length });
  const kind = ({ tool }: AnswerStep) =>
    (
      ({
        run_js: copy.code,
        cards: copy.cards,
        propose: copy.proposals,
        get_help: copy.help,
      }) as const
    )[tool as "run_js" | "cards" | "propose" | "get_help"] ?? copy.query;
  const some = steps.length > 0;
  return (
    <AutoTransition
      initial={false}
      transitionKey={some || running ? "steps" : "none"}
      duration={0.15}
    >
      {some || running ? (
        <Disclosure
          border={false}
          // There is nothing to open before the first step.
          disabled={!some}
          title={
            <span
              role={running ? "status" : undefined}
              className="flex min-w-0 items-center text-muted-foreground"
            >
              <Fitting id={running ? "running" : "done"}>
                {running ? <Spinner className="me-2 size-3.5" /> : null}
              </Fitting>
              <Fitting
                id={title}
                className="max-w-[calc(100cqi-3rem)] truncate"
              >
                {title}
              </Fitting>
            </span>
          }
          triggerClassName={cn(
            "min-h-8 w-fit max-w-full gap-1 py-1.5",
            !some &&
              "disabled:cursor-default disabled:opacity-100 [&>svg]:opacity-0",
          )}
          contentClassName="space-y-0 border-s border-border ps-3 pb-1"
        >
          {steps.map((step) => (
            <Row key={step.id} id={step.id}>
              <Disclosure
                border={false}
                triggerClassName="min-h-8 w-fit max-w-full gap-1 py-1.5"
                title={
                  <span className="flex items-start gap-2 font-normal">
                    <AutoTransition
                      initial={false}
                      transitionKey={step.state}
                      duration={0.12}
                      type="scale"
                      className="mt-0.5 shrink-0"
                    >
                      {STEP_ICONS[step.state]}
                    </AutoTransition>
                    <span className="min-w-0 break-words">
                      {step.why.trim() || kind(step)}
                    </span>
                  </span>
                }
              >
                <div className="space-y-1.5">
                  <p>{kind(step)}</p>
                  <CodeBlock text={inputOf(step)} />
                </div>
                {step.state === "running" ? null : (
                  <Row id="result" className="space-y-1.5">
                    <p>{copy.result}</p>
                    <StepResult
                      conversationId={conversationId}
                      turnId={turn.id}
                      step={step}
                    />
                  </Row>
                )}
              </Disclosure>
            </Row>
          ))}
        </Disclosure>
      ) : null}
    </AutoTransition>
  );
}

function placeLabel(
  { page, item, chart }: ConversationPlace,
  locale: Locale,
  messages: AppMessages,
): string {
  if (chart) return chart.title;
  if (item?.kind === "country")
    return resolveCountryLabel(item.name, locale, messages.common.unknown)
      .label;
  // Goals and funnels are sent by their ID.
  return page === "dashboard" ||
    (item && item.kind !== "goal" && item.kind !== "funnel")
    ? (item?.name ?? "")
    : messages.navigation[page];
}

export function usePageLabel() {
  const { locale, messages } = useConversations();
  const { nameOf } = useConversationSites();
  const copy = messages.conversations.context;
  return (page: ConversationPage) => ({
    site: page.siteId && (nameOf(page.siteId) ?? null),
    time: [
      formatDateSpan(locale, page.timeZone, page.from, page.to - 1),
      // The dates alone would be the same for each of these.
      isPartOfDay(page) && durationFormat(locale, page.to - page.from),
    ]
      .filter(Boolean)
      .join(", "),
    filter: page.filter && `${copy.filter}: ${page.filter}`,
    place: page.place && placeLabel(page.place, locale, messages),
  });
}

function Question({
  turn,
  context,
  onAsk,
}: {
  turn: Pick<ConversationTurn, "question" | "page">;
  /** What it was asked about, unless that is clear from the one before. */
  context: string | null;
  /** Present when the question can be changed. */
  onAsk?: (question: string) => void;
}) {
  const copy = useConversations().messages.conversations;
  const [editing, setEditing] = useState<string | null>(null);
  const submit = () => {
    if (!editing?.trim()) return;
    setEditing(null);
    onAsk?.(editing);
  };
  const edited = onAsk ? editing : null;
  const form =
    edited === null ? null : (
      <div className="space-y-2">
        <textarea
          autoFocus
          aria-label={copy.question}
          className="field-sizing-content max-h-60 min-h-16 w-full resize-none border border-input bg-background px-3 py-2 text-base outline-none focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring/50 md:text-sm"
          value={edited}
          maxLength={MAX_QUESTION_LENGTH}
          onChange={(event) => setEditing(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === "Escape") {
              // Only leaves the field, not the panel around it.
              event.preventDefault();
              event.stopPropagation();
              setEditing(null);
            }
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              submit();
            }
          }}
        />
        <div className="flex justify-end gap-2">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={() => setEditing(null)}
          >
            {copy.cancel}
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={!edited.trim()}
            onClick={submit}
          >
            {copy.askAgain}
          </Button>
        </div>
      </div>
    );
  const shown = (
    <div className="group/question flex flex-col items-end gap-1.5">
      {context ? (
        <p
          className="max-w-full truncate text-xs text-muted-foreground"
          title={context}
        >
          {context}
        </p>
      ) : null}
      <div className="flex max-w-[90%] items-center gap-1">
        {onAsk ? (
          <Tooltip>
            <TooltipTrigger asChild>
              <Clickable
                className="size-7 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover/question:opacity-100 hover:text-foreground focus-visible:opacity-100 [@media(hover:none)]:opacity-100"
                aria-label={copy.edit}
                onClick={() => setEditing(turn.question)}
              >
                <RiPencilLine className="size-3.5" />
              </Clickable>
            </TooltipTrigger>
            <TooltipContent>{copy.edit}</TooltipContent>
          </Tooltip>
        ) : null}
        <p className="min-w-0 bg-muted px-3.5 py-2 text-sm leading-relaxed break-words whitespace-pre-wrap">
          {turn.question}
        </p>
      </div>
    </div>
  );
  return (
    <Reveal id={form ? "edit" : "read"} className="py-px">
      {form ?? shown}
    </Reveal>
  );
}

function AnswerFooter({ turn }: { turn: ConversationTurn }) {
  const { locale, messages } = useConversations();
  const copy = messages.conversations;
  const [copied, setCopied] = useState(false);
  const [saving, setSaving] = useState<boolean>();
  const total = turn.inputTokens + turn.outputTokens;
  const shown = useMemo(() => {
    const ids = answerParts(turn.text).flatMap((part) =>
      "cards" in part ? part.cards : [],
    );
    return turn.cards.filter(({ id }) => ids.includes(id));
  }, [turn]);
  const saved = useMemo(() => shown.filter(canSaveCard), [shown]);
  const count = (value: number) => numberFormat(locale, value);
  return (
    <div className="flex items-center gap-2 text-xs text-muted-foreground">
      {turn.text ? (
        <Tooltip>
          <TooltipTrigger asChild>
            <Clickable
              className="-ms-1 size-6 hover:text-foreground"
              aria-label={copied ? copy.copied : copy.copy}
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(
                    answerText(turn.text, turn.cards),
                  );
                  setCopied(true);
                  setTimeout(() => setCopied(false), 2_000);
                } catch {
                  toast.error(copy.failed);
                }
              }}
            >
              <AutoTransition
                initial={false}
                transitionKey={copied ? "copied" : "copy"}
                duration={0.1}
              >
                {copied ? (
                  <RiCheckLine className="size-3.5" />
                ) : (
                  <RiFileCopyLine className="size-3.5" />
                )}
              </AutoTransition>
            </Clickable>
          </TooltipTrigger>
          <TooltipContent>{copied ? copy.copied : copy.copy}</TooltipContent>
        </Tooltip>
      ) : null}
      {saved.length > 1 ? (
        <>
          <Tooltip>
            <TooltipTrigger asChild>
              <Clickable
                className="-ms-1 size-6 hover:text-foreground"
                aria-label={copy.cards.addAll}
                onClick={() => setSaving(true)}
              >
                <RiDashboardLine className="size-3.5" />
              </Clickable>
            </TooltipTrigger>
            <TooltipContent>{copy.cards.addAll}</TooltipContent>
          </Tooltip>
          {saving === undefined ? null : (
            <Suspense>
              <SaveCardsDialog
                cards={saved}
                name={turn.question}
                open={saving}
                onOpenChange={setSaving}
              />
            </Suspense>
          )}
        </>
      ) : null}
      {total > 0 ? (
        <Tooltip>
          <TooltipTrigger asChild>
            <span tabIndex={0} className="tabular-nums">
              {formatI18nTemplate(copy.tokenCount, { count: count(total) })}
            </span>
          </TooltipTrigger>
          <TooltipContent>
            {formatI18nTemplate(copy.tokens, {
              input: count(turn.inputTokens),
              cached: count(turn.cachedTokens),
              output: count(turn.outputTokens),
            })}
          </TooltipContent>
        </Tooltip>
      ) : null}
    </div>
  );
}

/** A question on its way, before there is an answer to show. */
export function PendingTurn({
  context,
  ...turn
}: Pick<ConversationTurn, "question" | "page"> & { context: string | null }) {
  return (
    <Row id="pending">
      <article className="@container space-y-3">
        <Question turn={turn} context={context} />
        <Steps
          conversationId=""
          turn={{ id: 0, steps: [], status: "running", text: "" }}
        />
      </article>
    </Row>
  );
}

export const Turn = memo(function Turn({
  conversationId,
  turn,
  context,
  onAsk,
  onContinue,
}: {
  conversationId: string;
  turn: ConversationTurn;
  context: string | null;
  /** Both only for the last question, which can be asked again. */
  onAsk?: (question: string, turn: ConversationTurn) => void;
  onContinue?: (turn: ConversationTurn) => void;
}) {
  const copy = useConversations().messages.conversations;
  const { status } = turn;
  const running = status === "running";
  const note =
    status === "failed"
      ? copy.failures[failureText(turn.failure)]
      : status === "paused"
        ? turn.usedTokens
          ? copy.states.usedTokens
          : formatI18nTemplate(copy.states.paused, { count: ROUNDS_PER_ANSWER })
        : status === "stopped"
          ? copy.states.stopped
          : turn.cut
            ? copy.states.cut
            : null;
  const footer = !running && (turn.text || turn.inputTokens > 0);
  return (
    <article className="@container space-y-3">
      <Question
        turn={turn}
        context={context}
        onAsk={
          onAsk && !running ? (question) => onAsk(question, turn) : undefined
        }
      />
      <Steps conversationId={conversationId} turn={turn} />
      {answerParts(turn.text).map((part, index) =>
        "text" in part ? (
          <AnswerMarkdown key={index} text={part.text} />
        ) : (
          <AnswerCards key={index} ids={part.cards} turn={turn} />
        ),
      )}
      <Proposals conversationId={conversationId} turn={turn} />
      <Reveal
        id={`${running}:${note ?? ""}`}
        empty={!note && !footer}
        pull="-mt-3"
        className="space-y-3"
      >
        {note ? (
          <div
            role={status === "failed" ? "alert" : "status"}
            className="flex flex-wrap items-center gap-x-3 gap-y-2 border-s-2 border-foreground/20 py-1 ps-3 text-xs text-muted-foreground"
          >
            <span className="min-w-0 flex-1 basis-40">{note}</span>
            {onContinue && status !== "done" ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => onContinue(turn)}
              >
                {status === "failed" ? copy.retry : copy.continue}
              </Button>
            ) : null}
          </div>
        ) : null}
        {footer ? <AnswerFooter turn={turn} /> : null}
      </Reveal>
    </article>
  );
});
