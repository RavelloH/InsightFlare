import { useState } from "react";
import { Button } from "@insightflare/ui/button";
import { PageHeading } from "@insightflare/ui/page-heading";
import { Skeleton } from "@insightflare/ui/skeleton";
import { RiAddLine, RiArrowLeftLine, RiDeleteBinLine } from "@remixicon/react";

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
import { CONVERSATION_RETENTION_DAYS } from "@/lib/ai/conversations";
import { shortDateTime } from "@/lib/dashboard/format";
import { formatI18nTemplate } from "@/lib/i18n/template";
import Link from "@/lib/router";
import { cn } from "@/lib/utils";

function ConversationList({ current }: { current: string | null }) {
  const { locale, messages, hrefOf, page } = useConversations();
  const copy = messages.conversations;
  const list = useConversationList();
  const conversations = list.data?.conversations;
  if (list.isError && !conversations)
    return (
      <div className="space-y-2 text-xs text-muted-foreground">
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
      <div className="space-y-2" aria-label={messages.common.loading}>
        {[0, 1, 2].map((index) => (
          <Skeleton key={index} className="h-11 w-full" />
        ))}
      </div>
    );
  if (conversations.length === 0)
    return <p className="text-xs text-muted-foreground">{copy.none}</p>;
  return (
    <ul className="space-y-0.5">
      {conversations.map((item) => (
        <li
          key={item.id}
          className={cn(
            "flex items-center gap-1 border-s-2 border-transparent pe-1 hover:bg-muted/60",
            item.id === current && "border-primary bg-muted",
          )}
        >
          <Link
            href={hrefOf(item.id)}
            scroll={false}
            data-skip-page-transition
            aria-current={item.id === current ? "page" : undefined}
            className="flex min-w-0 flex-1 items-center gap-2 px-2.5 py-1.5 outline-none focus-visible:ring-1 focus-visible:ring-ring/60"
          >
            <span className="min-w-0 flex-1">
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

/** All conversations beside the one that the address names. */
export function ConversationsPage({ id }: { id: string | null }) {
  const { messages, hrefOf } = useConversations();
  const copy = messages.conversations;
  const list = useConversationList();
  const detail = useConversation(id);
  const [deleting, setDeleting] = useState(false);
  const title =
    id === null ? copy.new : (detail.data?.conversation.title ?? copy.title);
  const some = Boolean(list.data?.conversations.length);
  return (
    <div className="space-y-6">
      <div className={id === null ? undefined : "hidden md:block"}>
        <PageHeading title={copy.title} subtitle={copy.description} />
      </div>
      <div className="flex flex-col gap-8 md:flex-row">
        <aside
          className={cn(
            "order-last shrink-0 space-y-3 md:order-first md:w-64",
            id !== null && "hidden md:block",
          )}
        >
          <div className="space-y-3 md:sticky md:top-24">
            <Button
              asChild
              variant="outline"
              className={cn("w-full", id === null && "hidden")}
            >
              <Link
                href={hrefOf(null)}
                scroll={false}
                data-skip-page-transition
              >
                <RiAddLine data-icon="inline-start" />
                {copy.new}
              </Link>
            </Button>
            <h2 className="text-xs text-muted-foreground">{copy.recent}</h2>
            <div className="-mx-1 px-1 md:max-h-[calc(100svh-20rem)] md:overflow-y-auto">
              <ConversationList current={id} />
            </div>
            <p className="text-xs text-muted-foreground">
              {formatI18nTemplate(copy.retention, {
                days: CONVERSATION_RETENTION_DAYS,
              })}
            </p>
            {some ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => setDeleting(true)}
              >
                <RiDeleteBinLine data-icon="inline-start" />
                {copy.deleteAll}
              </Button>
            ) : null}
          </div>
        </aside>
        <section
          aria-label={title}
          className="flex min-w-0 flex-1 flex-col md:min-h-[calc(100svh-14rem)]"
        >
          <div
            className={cn(
              "mx-auto flex w-full max-w-3xl flex-1 flex-col",
              id !== null && "min-h-[calc(100svh-8rem)] md:min-h-0",
            )}
          >
            {id === null ? null : (
              <div className="mb-4 flex min-w-0 items-center gap-2">
                <Link
                  href={hrefOf(null)}
                  scroll={false}
                  data-skip-page-transition
                  aria-label={copy.all}
                  className="flex size-7 shrink-0 items-center justify-center text-muted-foreground hover:text-foreground md:hidden"
                >
                  <RiArrowLeftLine className="size-4" />
                </Link>
                <h2 className="min-w-0 flex-1 truncate text-sm font-medium">
                  {title}
                </h2>
              </div>
            )}
            <ConversationView key={id ?? ""} id={id} autoFocus />
          </div>
        </section>
      </div>
      <DeleteConversationDialog open={deleting} onOpenChange={setDeleting} />
    </div>
  );
}
