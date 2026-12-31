import { type ComponentProps, useState } from "react";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Button } from "@insightflare/ui/button";
import { Clickable } from "@insightflare/ui/clickable";
import { Input } from "@insightflare/ui/input";
import {
  OverlayScrollbar,
  VERTICAL_SCROLLBAR_OPTIONS,
} from "@insightflare/ui/overlay-scrollbar";
import {
  ResponsiveDropdownMenu,
  ResponsiveDropdownMenuContent,
  ResponsiveDropdownMenuItem,
  ResponsiveDropdownMenuTrigger,
} from "@insightflare/ui/responsive-dropdown-menu";
import { Skeleton } from "@insightflare/ui/skeleton";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@insightflare/ui/tooltip";
import {
  RiAddLine,
  RiChatHistoryLine,
  RiCloseLine,
  RiDeleteBinLine,
  RiMoreLine,
  RiSearchLine,
} from "@remixicon/react";

import {
  ConversationMenu,
  DeleteConversationDialog,
} from "@/components/dashboard/conversations/conversation-menu";
import { ConversationStatus } from "@/components/dashboard/conversations/conversation-status";
import { ConversationView } from "@/components/dashboard/conversations/conversation-view";
import {
  useConversation,
  useConversationList,
  useConversations,
  useShownConversation,
} from "@/components/dashboard/conversations/conversations-provider";
import { useConversationSites } from "@/components/dashboard/conversations/question-page";
import {
  Growing,
  Reveal,
} from "@/components/dashboard/custom-dashboards/canvas-editor-motion";
import { useIsMobile } from "@/hooks/use-mobile";
import { groupConversations } from "@/lib/ai/conversation-client/text";
import {
  CONVERSATION_RETENTION_DAYS,
  type ConversationSummary,
} from "@/lib/ai/conversations";
import { intlLocale } from "@/lib/dashboard/format";
import { formatI18nTemplate } from "@/lib/i18n/template";
import Link from "@/lib/router";
import { cn } from "@/lib/utils";

/** Fewer are found faster by looking. */
const SEARCH_FROM = 8;
/** One side takes the place of the other on narrow screens. */
const LISTED =
  "max-md:animate-in max-md:fade-in-0 max-md:duration-200 motion-reduce:animate-none";
const iconAction =
  "flex size-8 shrink-0 items-center justify-center text-muted-foreground outline-none hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring/60";

function IconAction({
  icon: Icon,
  label,
  className,
  ...props
}: {
  icon: typeof RiAddLine;
  label: string;
} & Omit<ComponentProps<typeof Clickable>, "children">) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Clickable
          className={cn(iconAction, className)}
          aria-label={label}
          {...props}
        >
          <Icon className="size-4" />
        </Clickable>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

function NewConversation({
  className,
  onClick,
}: {
  className?: string;
  onClick: () => void;
}) {
  const { messages, hrefOf } = useConversations();
  const label = messages.conversations.new;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Link
          href={hrefOf(null)}
          scroll={false}
          data-skip-page-transition
          aria-label={label}
          className={cn(iconAction, className)}
          onClick={onClick}
        >
          <RiAddLine className="size-4" />
        </Link>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

function ConversationList(props: {
  current: string | null;
  onOpen: () => void;
}) {
  const { messages } = useConversations();
  const copy = messages.conversations;
  const list = useConversationList();
  const conversations = list.data?.conversations;
  const view = conversations
    ? conversations.length > 0
      ? "list"
      : "none"
    : list.isError
      ? "error"
      : "loading";
  return (
    <Reveal id={view}>
      {conversations?.length ? (
        <Conversations {...props} conversations={conversations} />
      ) : view === "none" ? (
        <p className="px-4 py-2 text-xs text-muted-foreground">{copy.none}</p>
      ) : view === "error" ? (
        <div className="space-y-2 px-4 py-2 text-xs text-muted-foreground">
          <p role="alert">{copy.loadFailed}</p>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => void list.refetch()}
          >
            {copy.retry}
          </Button>
        </div>
      ) : (
        <div
          className="space-y-2 px-4 py-2"
          aria-label={messages.common.loading}
        >
          {[0, 1, 2].map((index) => (
            <Skeleton key={index} className="h-11 w-full" />
          ))}
        </div>
      )}
    </Reveal>
  );
}

function Conversations({
  conversations,
  current,
  onOpen,
}: {
  conversations: readonly ConversationSummary[];
  current: string | null;
  onOpen: () => void;
}) {
  const { locale, messages, hrefOf, page } = useConversations();
  const copy = messages.conversations;
  const { nameOf } = useConversationSites();
  const [search, setSearch] = useState("");
  const term = search.trim().toLowerCase();
  const siteOf = ({ siteId }: ConversationSummary) =>
    siteId === null ? copy.context.allSites : (nameOf(siteId) ?? "");
  const found = conversations.filter((item) =>
    `${item.title} ${siteOf(item)}`.toLowerCase().includes(term),
  );
  const groups = groupConversations(found, Date.now(), page.timeZone);
  const names = {
    today: messages.ranges.today,
    yesterday: messages.ranges.yesterday,
    week: messages.ranges.last7d,
    earlier: copy.earlier,
  };
  const format = (options: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat(intlLocale(locale), {
      ...options,
      timeZone: page.timeZone,
    });
  const time = format({ hour: "2-digit", minute: "2-digit" });
  const day = format({ month: "short", day: "numeric" });
  return (
    <Growing className="space-y-3">
      {conversations.length > SEARCH_FROM ? (
        <div className="relative px-4 pt-1">
          <RiSearchLine
            aria-hidden
            className="pointer-events-none absolute top-1/2 left-6.5 size-3.5 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            type="search"
            className="h-8 ps-8 text-xs"
            aria-label={copy.search}
            placeholder={copy.search}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </div>
      ) : null}
      {groups.length === 0 ? (
        <p role="status" className="px-4 py-2 text-xs text-muted-foreground">
          {copy.noMatches}
        </p>
      ) : null}
      {groups.map(({ key, items }) => (
        <section key={key} aria-label={names[key]}>
          <h2 className="px-4 py-1.5 text-xs text-muted-foreground">
            {names[key]}
          </h2>
          <ul>
            {items.map((item) => (
              <AutoTransition
                as="li"
                key={item.id}
                transitionKey={item.id}
                duration={0.18}
                className={cn(
                  "group/item flex items-center gap-1 border-s-2 border-transparent pe-2 transition-colors hover:bg-muted/60",
                  item.id === current && "border-primary bg-muted",
                )}
              >
                <Link
                  href={hrefOf(item.id)}
                  scroll={false}
                  data-skip-page-transition
                  aria-current={item.id === current ? "page" : undefined}
                  className="flex min-w-0 flex-1 items-center gap-2 py-2 ps-3.5 outline-none focus-visible:ring-1 focus-visible:ring-ring/60"
                  onClick={onOpen}
                >
                  <span className="min-w-0 flex-1 space-y-0.5">
                    <span
                      className={cn(
                        "block truncate text-xs",
                        item.unread && "font-semibold",
                      )}
                    >
                      {item.title}
                    </span>
                    <span className="block truncate text-xs text-muted-foreground tabular-nums">
                      {[
                        siteOf(item),
                        (key === "today" || key === "yesterday"
                          ? time
                          : day
                        ).format(item.askedAt),
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </span>
                  </span>
                  <ConversationStatus conversation={item} />
                </Link>
                <ConversationMenu conversation={item} />
              </AutoTransition>
            ))}
          </ul>
        </section>
      ))}
    </Growing>
  );
}

/** All conversations beside the one that the address names. Fills the shell,
 * so that each side scrolls by itself. */
export function ConversationsPage({ id: named }: { id: string | null }) {
  const { messages, opened, begun } = useConversations();
  // The address follows a moment later. While another page opens, it already
  // names that one.
  const id = opened === undefined ? named : (opened ?? begun);
  const shown = useShownConversation(id);
  const copy = messages.conversations;
  const list = useConversationList();
  const detail = useConversation(id);
  const [deleting, setDeleting] = useState(false);
  /** On narrow screens the list takes the place of the conversation. */
  const [listed, setListed] = useState(false);
  const isMobile = useIsMobile();
  const conversation =
    id === null
      ? undefined
      : (detail.data?.conversation ??
        list.data?.conversations.find((item) => item.id === id));
  const title = id === null ? copy.new : (conversation?.title ?? copy.title);
  const some = Boolean(list.data?.conversations.length);
  const showConversation = () => setListed(false);
  return (
    <div className="relative min-h-80 flex-1">
      <div className="absolute inset-0 flex">
        <aside
          aria-label={copy.all}
          className={cn(
            "w-full shrink-0 flex-col md:flex md:w-64 md:border-e lg:w-72",
            LISTED,
            listed ? "flex" : "hidden",
          )}
        >
          <div className="flex h-12 shrink-0 items-center border-b ps-4 pe-2">
            <h1 className="min-w-0 flex-1 truncate text-sm font-medium">
              {copy.title}
            </h1>
            <NewConversation onClick={showConversation} />
            {some ? (
              <ResponsiveDropdownMenu>
                <ResponsiveDropdownMenuTrigger asChild>
                  <Clickable
                    className={iconAction}
                    aria-label={`${messages.common.management}: ${copy.title}`}
                  >
                    <RiMoreLine className="size-4" />
                  </Clickable>
                </ResponsiveDropdownMenuTrigger>
                <ResponsiveDropdownMenuContent align="end" title={copy.title}>
                  <ResponsiveDropdownMenuItem
                    variant="destructive"
                    onSelect={() => setDeleting(true)}
                  >
                    <RiDeleteBinLine />
                    {copy.deleteAll}
                  </ResponsiveDropdownMenuItem>
                </ResponsiveDropdownMenuContent>
              </ResponsiveDropdownMenu>
            ) : null}
            <IconAction
              icon={RiCloseLine}
              label={copy.close}
              className="md:hidden"
              onClick={showConversation}
            />
          </div>
          <OverlayScrollbar
            axis="vertical"
            className="min-h-0 flex-1"
            viewportClassName="h-full min-h-0"
            contentClassName="py-2"
            options={VERTICAL_SCROLLBAR_OPTIONS}
          >
            <ConversationList current={id} onOpen={showConversation} />
          </OverlayScrollbar>
          <p className="shrink-0 border-t px-4 py-3 text-xs leading-relaxed text-muted-foreground">
            {formatI18nTemplate(copy.retention, {
              days: CONVERSATION_RETENTION_DAYS,
            })}
          </p>
        </aside>
        <section
          aria-label={title}
          className={cn(
            "min-w-0 flex-1 flex-col",
            LISTED,
            listed ? "hidden md:flex" : "flex",
          )}
        >
          <div className="flex h-12 shrink-0 items-center border-b ps-2 pe-2 md:ps-6 md:pe-4">
            <IconAction
              icon={RiChatHistoryLine}
              label={copy.all}
              className="me-1 md:hidden"
              onClick={() => setListed(true)}
            />
            <h2 className="min-w-0 flex-1 text-sm font-medium">
              <AutoTransition
                initial={false}
                transitionKey={title}
                duration={0.15}
                className="truncate"
              >
                {title}
              </AutoTransition>
            </h2>
            {conversation ? (
              <ConversationMenu conversation={conversation} />
            ) : null}
            {id === null ? null : (
              <NewConversation
                className="md:hidden"
                onClick={showConversation}
              />
            )}
          </div>
          <AutoTransition
            initial={false}
            transitionKey={shown}
            duration={0.15}
            className="flex min-h-0 flex-1 flex-col"
          >
            <OverlayScrollbar
              axis="vertical"
              className="min-h-0 flex-1"
              viewportClassName="h-full min-h-0"
              contentClassName="mx-auto flex min-h-full w-full max-w-3xl flex-col px-4 pt-6 md:px-6"
              options={VERTICAL_SCROLLBAR_OPTIONS}
            >
              <ConversationView
                id={id}
                autoFocus
                covered={listed && isMobile}
              />
            </OverlayScrollbar>
          </AutoTransition>
        </section>
      </div>
      <DeleteConversationDialog open={deleting} onOpenChange={setDeleting} />
    </div>
  );
}
