import { useEffect, useRef, useState } from "react";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { Button } from "@insightflare/ui/button";
import { Clickable } from "@insightflare/ui/clickable";
import type { RemixiconComponentType } from "@remixicon/react";
import {
  RiArrowUpLine,
  RiCalendarLine,
  RiCloseLine,
  RiFilter3Line,
  RiGlobalLine,
  RiStopFill,
} from "@remixicon/react";

import { usePageLabel } from "@/components/dashboard/conversations/answer";
import {
  isDemo,
  useConversationList,
  useConversations,
} from "@/components/dashboard/conversations/conversations-provider";
import { rangeLabel } from "@/components/dashboard/shell/dashboard-header-controls/range";
import { useDashboardTimeQuery } from "@/components/dashboard/shell/dashboard-query-provider";
import { nextPage } from "@/lib/ai/conversation-client/text";
import {
  type ConversationPage,
  type ConversationTurn,
  MAX_QUESTION_LENGTH,
  MAX_RUNNING_ANSWERS,
} from "@/lib/ai/conversations";
import {
  DEFAULT_RANGE_PRESET,
  resolveTimeWindow,
} from "@/lib/dashboard/query-state";
import { formatI18nTemplate } from "@/lib/i18n/template";
import Link from "@/lib/router";

/** Text that was not sent stays in the tab, also after the page loads again. */
function useDraft(key: string) {
  const [text, setText] = useState(() => {
    try {
      return sessionStorage.getItem(key) ?? "";
    } catch {
      return "";
    }
  });
  const change = (next: string) => {
    setText(next);
    try {
      if (next) sessionStorage.setItem(key, next);
      else sessionStorage.removeItem(key);
    } catch {
      // Browser storage may be unavailable.
    }
  };
  return [text, change] as const;
}

function ContextPart({
  icon: Icon,
  label,
  title = label,
  onRemove,
}: {
  icon: RemixiconComponentType;
  label: string;
  title?: string;
  onRemove?: () => void;
}) {
  const copy = useConversations().messages.conversations.context;
  return (
    <span className="inline-flex h-6 max-w-full min-w-0 items-center gap-1 border border-border px-1.5 text-xs text-muted-foreground">
      <Icon aria-hidden className="size-3 shrink-0" />
      <span className="truncate" title={title}>
        {label}
      </span>
      {onRemove ? (
        <Clickable
          className="size-4 shrink-0 hover:text-foreground"
          aria-label={formatI18nTemplate(copy.remove, { name: label })}
          onClick={onRemove}
        >
          <RiCloseLine className="size-3" />
        </Clickable>
      ) : null}
    </span>
  );
}

export function Composer({
  id,
  turns,
  running,
  autoFocus,
  onAsk,
  onStop,
}: {
  id: string | null;
  turns: readonly ConversationTurn[];
  running: boolean;
  autoFocus: boolean;
  onAsk: (question: string, page: ConversationPage) => void;
  onStop: () => void;
}) {
  const {
    locale,
    messages,
    userId,
    isAdmin,
    page: now,
    asking,
    problem: anyProblem,
    clearProblem,
  } = useConversations();
  const copy = messages.conversations;
  const { range } = useDashboardTimeQuery();
  const list = useConversationList();
  const pageLabel = usePageLabel();
  const input = useRef<HTMLTextAreaElement>(null);
  const [text, setText] = useDraft(
    `insightflare-conversation-draft:${userId}:${id ?? ""}`,
  );
  const problem = anyProblem?.id === id ? anyProblem : null;

  // What is left out stays so until the user looks at something else.
  const all = nextPage(now, turns);
  const subject = JSON.stringify([
    all.siteId,
    all.filter,
    range,
    // The other ranges move on with the clock.
    range === "custom" && [now.from, now.to],
  ]);
  const [left, setLeft] = useState({ subject, parts: "", at: 0 });
  if (left.subject !== subject) setLeft({ subject, parts: "", at: 0 });
  const without = left.subject === subject ? left.parts : "";
  const leaveOut = (part: "site" | "filter" | "time") =>
    setLeft({ subject, parts: `${without} ${part}`, at: Date.now() });
  const page: ConversationPage = {
    ...all,
    ...(without.includes("site") ? { siteId: null, filter: null } : {}),
    ...(without.includes("filter") ? { filter: null } : {}),
  };
  if (without.includes("time")) {
    const usual = resolveTimeWindow(DEFAULT_RANGE_PRESET, left.at, {
      timeZone: now.timeZone,
    });
    page.from = usual.from;
    page.to = usual.to;
  }
  const label = pageLabel(page);
  const preset = without.includes("time") ? DEFAULT_RANGE_PRESET : range;

  const busy = running || asking !== null;
  const submit = () => {
    if (busy || !text.trim()) return;
    setText("");
    onAsk(text, page);
  };

  // A question that was refused comes back, unless a new one was begun.
  const refused = useRef<typeof problem>(null);
  useEffect(() => {
    if (problem && refused.current !== problem && !text)
      setText(problem.question);
    refused.current = problem;
  });
  useEffect(() => {
    // On a touch screen this would open the keyboard.
    if (autoFocus && window.matchMedia("(pointer: fine)").matches)
      input.current?.focus({ preventScroll: true });
  }, [autoFocus]);

  if (list.data?.available === false)
    return (
      <p className="border-t py-3 text-xs text-muted-foreground">
        {copy.notAvailable}{" "}
        {isAdmin ? (
          <Link
            href={`/${locale}/app/manage/ai`}
            className="text-foreground underline underline-offset-2"
          >
            {copy.openSettings}
          </Link>
        ) : (
          copy.askAdmin
        )}
      </p>
    );
  return (
    <div className="space-y-2 pb-3">
      <AutoResizer initial={false} duration={0.2}>
        {problem ? (
          <p role="alert" className="py-1 text-xs text-danger-text">
            {problem.reason === "failed"
              ? copy.failed
              : formatI18nTemplate(copy.refusals[problem.reason], {
                  count: MAX_RUNNING_ANSWERS,
                })}
          </p>
        ) : null}
      </AutoResizer>
      <div className="border border-input bg-background focus-within:border-ring focus-within:ring-1 focus-within:ring-ring/50">
        <textarea
          ref={input}
          rows={1}
          aria-label={copy.question}
          placeholder={copy.placeholder}
          className="field-sizing-content block max-h-40 min-h-10 w-full resize-none bg-transparent px-3 pt-2.5 pb-1 text-base outline-none placeholder:text-muted-foreground md:text-sm"
          value={text}
          maxLength={MAX_QUESTION_LENGTH}
          onChange={(event) => {
            setText(event.target.value);
            if (problem) clearProblem();
          }}
          onKeyDown={(event) => {
            if (
              event.key !== "Enter" ||
              event.shiftKey ||
              event.nativeEvent.isComposing
            )
              return;
            event.preventDefault();
            submit();
          }}
        />
        <div className="flex items-end gap-2 p-1.5">
          <div
            role="group"
            aria-label={copy.context.label}
            className="flex min-w-0 flex-1 flex-wrap gap-1"
          >
            {page.siteId ? (
              <ContextPart
                icon={RiGlobalLine}
                label={label.site ?? copy.context.previousSite}
                onRemove={() => leaveOut("site")}
              />
            ) : (
              <ContextPart icon={RiGlobalLine} label={copy.context.allSites} />
            )}
            <ContextPart
              icon={RiCalendarLine}
              label={
                preset === "custom" ? label.time : rangeLabel(messages, preset)
              }
              title={label.time}
              onRemove={
                range === DEFAULT_RANGE_PRESET || without.includes("time")
                  ? undefined
                  : () => leaveOut("time")
              }
            />
            {page.filter ? (
              <ContextPart
                icon={RiFilter3Line}
                label={page.filter}
                onRemove={() => leaveOut("filter")}
              />
            ) : null}
          </div>
          {running ? (
            <Button
              type="button"
              size="icon-sm"
              variant="outline"
              aria-label={copy.stop}
              title={copy.stop}
              onClick={onStop}
            >
              <RiStopFill />
            </Button>
          ) : (
            <Button
              type="button"
              size="icon-sm"
              aria-label={copy.send}
              title={copy.send}
              disabled={busy || !text.trim()}
              onClick={submit}
            >
              <RiArrowUpLine />
            </Button>
          )}
        </div>
      </div>
      <p className="text-center text-xs text-balance text-muted-foreground">
        {isDemo ? copy.demo.notice : copy.notice}
      </p>
    </div>
  );
}
