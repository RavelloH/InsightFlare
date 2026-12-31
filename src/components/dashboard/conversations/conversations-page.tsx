import { type ComponentProps, useState } from "react";
import { Button } from "@insightflare/ui/button";
import { Clickable } from "@insightflare/ui/clickable";
import {
  OverlayScrollbar,
  VERTICAL_SCROLLBAR_OPTIONS,
} from "@insightflare/ui/overlay-scrollbar";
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
} from "@/components/dashboard/conversations/conversations-provider";
import { useIsMobile } from "@/hooks/use-mobile";
import { CONVERSATION_RETENTION_DAYS } from "@/lib/ai/conversations";
import { shortDateTime } from "@/lib/dashboard/format";
import { formatI18nTemplate } from "@/lib/i18n/template";
import Link from "@/lib/router";
import { cn } from "@/lib/utils";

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

function ConversationList({
  current,
  onOpen,
}: {
  current: string | null;
  onOpen: () => void;
}) {
  const { locale, messages, hrefOf, page } = useConversations();
  const copy = messages.conversations;
  const list = useConversationList();
  const conversations = list.data?.conversations;
  if (list.isError && !conversations)
    return (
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
    );
  if (!conversations)
    return (
      <div className="space-y-2 px-4 py-2" aria-label={messages.common.loading}>
        {[0, 1, 2].map((index) => (
          <Skeleton key={index} className="h-11 w-full" />
        ))}
      </div>
    );
  if (conversations.length === 0)
    return (
      <p className="px-4 py-2 text-xs text-muted-foreground">{copy.none}</p>
    );
  return (
    <ul>
      {conversations.map((item) => (
        <li
          key={item.id}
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
              <span className="block text-xs text-muted-foreground tabular-nums">
                {shortDateTime(locale, item.askedAt, page.timeZone)}
              </span>
            </span>
            <ConversationStatus conversation={item} />
          </Link>
          <ConversationMenu conversation={item} />
        </li>
      ))}
    </ul>
  );
}

/** All conversations beside the one that the address names. Fills the shell,
 * so that each side scrolls by itself. */
export function ConversationsPage({ id }: { id: string | null }) {
  const { messages } = useConversations();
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
            listed ? "flex" : "hidden",
          )}
        >
          <div className="flex h-12 shrink-0 items-center border-b ps-4 pe-2">
            <h1 className="min-w-0 flex-1 truncate text-sm font-medium">
              {copy.title}
            </h1>
            {some ? (
              <IconAction
                icon={RiDeleteBinLine}
                label={copy.deleteAll}
                onClick={() => setDeleting(true)}
              />
            ) : null}
            <NewConversation onClick={showConversation} />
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
            <h2 className="min-w-0 flex-1 truncate text-sm font-medium">
              {title}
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
          <OverlayScrollbar
            key={id ?? ""}
            axis="vertical"
            className="min-h-0 flex-1"
            viewportClassName="h-full min-h-0"
            contentClassName="mx-auto flex min-h-full w-full max-w-3xl flex-col px-4 pt-6 md:px-6"
            options={VERTICAL_SCROLLBAR_OPTIONS}
          >
            <ConversationView id={id} autoFocus covered={listed && isMobile} />
          </OverlayScrollbar>
        </section>
      </div>
      <DeleteConversationDialog open={deleting} onOpenChange={setDeleting} />
    </div>
  );
}
