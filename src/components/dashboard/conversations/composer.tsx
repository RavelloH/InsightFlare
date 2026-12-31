import { useEffect, useRef, useState } from "react";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Button } from "@insightflare/ui/button";
import { Clickable } from "@insightflare/ui/clickable";
import {
  ResponsiveDropdownMenu,
  ResponsiveDropdownMenuContent,
  ResponsiveDropdownMenuRadioGroup,
  ResponsiveDropdownMenuRadioItem,
  ResponsiveDropdownMenuTrigger,
} from "@insightflare/ui/responsive-dropdown-menu";
import {
  type RemixiconComponentType,
  RiArrowDownSLine,
  RiArrowUpLine,
  RiCalendarLine,
  RiCloseLine,
  RiFilter3Line,
  RiFocus3Line,
  RiGlobalLine,
  RiStopFill,
} from "@remixicon/react";

import { Fitting } from "@/components/dashboard/common/fitting";
import { SearchablePicker } from "@/components/dashboard/common/searchable-picker";
import { usePageLabel } from "@/components/dashboard/conversations/answer";
import {
  isDemo,
  useConversationList,
  useConversations,
} from "@/components/dashboard/conversations/conversations-provider";
import {
  type QuestionPage,
  useConversationSites,
} from "@/components/dashboard/conversations/question-page";
import { Reveal } from "@/components/dashboard/custom-dashboards/canvas-editor-motion";
import { rangeLabel } from "@/components/dashboard/shell/dashboard-header-controls/range";
import { useDashboardTimeQuery } from "@/components/dashboard/shell/dashboard-query-provider";
import {
  type ConversationPage,
  MAX_QUESTION_LENGTH,
  MAX_RUNNING_ANSWERS,
} from "@/lib/ai/conversations";
import type { RangePreset } from "@/lib/dashboard/query-state";
import { formatI18nTemplate } from "@/lib/i18n/template";
import Link from "@/lib/router";
import { cn } from "@/lib/utils";

/** Other times can be named in the question. */
const RANGES: readonly RangePreset[] = [
  "today",
  "yesterday",
  "7d",
  "30d",
  "90d",
  "thisMonth",
  "12m",
];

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

const part =
  "h-6 max-w-full min-w-0 gap-1 border border-border px-1.5 text-xs font-normal text-muted-foreground";
const partText = "max-w-[min(14rem,40cqi)] truncate";

function SitePart({ page, choose }: Pick<QuestionPage, "page" | "choose">) {
  const copy = useConversations().messages.conversations.context;
  const { teams, sites, nameOf } = useConversationSites();
  const display = page.siteId
    ? (nameOf(page.siteId) ?? copy.previousSite)
    : copy.allSites;
  return (
    <SearchablePicker
      icon={<RiGlobalLine aria-hidden className="size-3 shrink-0" />}
      label={copy.site}
      value={page.siteId ?? ""}
      display={display}
      emptyOption={copy.allSites}
      groups={teams.map(({ id, name }) => ({
        key: id,
        label: teams.length > 1 ? name : undefined,
        items: sites
          .filter(({ teamId }) => teamId === id)
          .map((site) => ({
            value: site.id,
            label: nameOf(site.id) ?? site.name,
          })),
      }))}
      searchPlaceholder={copy.searchSites}
      emptyLabel={copy.noSites}
      className={part}
      align="start"
      onChange={(value) => choose({ siteId: value || null })}
    >
      <Fitting id={display} className={partText}>
        {display}
      </Fitting>
    </SearchablePicker>
  );
}

function TimePart({ page, range, choose }: QuestionPage) {
  const { messages } = useConversations();
  const copy = messages.conversations.context;
  const label = usePageLabel()(page).time;
  const now = useDashboardTimeQuery().range;
  const display = range === "custom" ? label : rangeLabel(messages, range);
  return (
    <ResponsiveDropdownMenu>
      <ResponsiveDropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="outline"
          aria-label={`${copy.time}: ${label}`}
          title={label}
          className={part}
        >
          <RiCalendarLine aria-hidden className="size-3 shrink-0" />
          <Fitting id={display} className={partText}>
            {display}
          </Fitting>
          <RiArrowDownSLine aria-hidden className="size-3.5 shrink-0" />
        </Button>
      </ResponsiveDropdownMenuTrigger>
      <ResponsiveDropdownMenuContent align="start" title={copy.time}>
        <ResponsiveDropdownMenuRadioGroup
          value={range}
          onValueChange={(value) =>
            choose({
              range: value === now ? undefined : (value as RangePreset),
            })
          }
        >
          {(RANGES.includes(now) ? RANGES : [now, ...RANGES]).map((preset) => (
            <ResponsiveDropdownMenuRadioItem key={preset} value={preset}>
              {rangeLabel(messages, preset)}
            </ResponsiveDropdownMenuRadioItem>
          ))}
        </ResponsiveDropdownMenuRadioGroup>
      </ResponsiveDropdownMenuContent>
    </ResponsiveDropdownMenu>
  );
}

/** Something that is on the page, and that the question can go without. */
function PagePart({
  icon: Icon,
  text,
  onRemove,
}: {
  icon: RemixiconComponentType;
  text: string | null;
  onRemove: () => void;
}) {
  const copy = useConversations().messages.conversations.context;
  return (
    <Fitting id={text ?? ""}>
      {text ? (
        <span className={cn("inline-flex items-center", part)}>
          <Icon aria-hidden className="size-3 shrink-0" />
          <span className={partText} title={text}>
            {text}
          </span>
          <Clickable
            className="size-4 shrink-0 hover:text-foreground"
            aria-label={formatI18nTemplate(copy.remove, { name: text })}
            onClick={onRemove}
          >
            <RiCloseLine className="size-3" />
          </Clickable>
        </span>
      ) : null}
    </Fitting>
  );
}

function PlacePart({ page, choose }: Pick<QuestionPage, "page" | "choose">) {
  return (
    <PagePart
      icon={RiFocus3Line}
      text={usePageLabel()(page).place}
      onRemove={() => choose({ withoutPlace: true })}
    />
  );
}

export function Composer({
  id,
  about,
  running,
  autoFocus,
  onAsk,
  onStop,
}: {
  id: string | null;
  /** What is sent with the question. */
  about: QuestionPage;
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
    asking,
    problem: anyProblem,
    clearProblem,
  } = useConversations();
  const copy = messages.conversations;
  const list = useConversationList();
  const input = useRef<HTMLTextAreaElement>(null);
  const [text, setText] = useDraft(
    `insightflare-conversation-draft:${userId}:${id ?? ""}`,
  );
  const problem = anyProblem?.id === id ? anyProblem : null;

  const busy = running || asking !== null;
  const submit = () => {
    if (busy || !text.trim()) return;
    setText("");
    onAsk(text, about.page);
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

  const available = list.data?.available !== false;
  const unavailable = available ? null : (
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
  const form = (
    <div className="@container space-y-2 pb-3">
      <Reveal id={problem?.reason ?? ""} empty={!problem} pull="mb-0">
        {problem ? (
          <p role="alert" className="py-1 text-xs text-danger-text">
            {problem.reason === "failed"
              ? copy.failed
              : formatI18nTemplate(copy.refusals[problem.reason], {
                  count: MAX_RUNNING_ANSWERS,
                })}
          </p>
        ) : null}
      </Reveal>
      <div className="border border-input bg-background">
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
            <SitePart {...about} />
            <TimePart {...about} />
            <PlacePart {...about} />
            <PagePart
              icon={RiFilter3Line}
              text={about.page.filter}
              onRemove={() => about.choose({ withoutFilter: true })}
            />
          </div>
          <AutoTransition
            initial={false}
            transitionKey={running ? "stop" : "send"}
            duration={0.1}
            type="scale"
            className="shrink-0"
          >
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
          </AutoTransition>
        </div>
      </div>
      <p className="text-center text-xs text-balance text-muted-foreground">
        {isDemo ? copy.demo.notice : copy.notice}
      </p>
    </div>
  );
  return (
    <AutoTransition
      initial={false}
      transitionKey={available ? "form" : "unavailable"}
      duration={0.15}
    >
      {unavailable ?? form}
    </AutoTransition>
  );
}
