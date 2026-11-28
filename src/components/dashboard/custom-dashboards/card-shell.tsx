import type { ReactNode } from "react";
import { RiErrorWarningLine, RiForbidLine } from "@remixicon/react";

import type { AppMessages } from "@/lib/i18n/messages";
import { cn } from "@/lib/utils";

export type CardStatus =
  | "loading"
  | "ready"
  | "empty"
  | "error"
  | "unavailable"
  | "unsupported"
  /** The source cannot apply the active filter; never silently ignored. */
  | "filter-unsupported";

/**
 * Fixed-size frame shared by every card. The outer box never changes size
 * between loading, empty, error and ready states; only the content does.
 */
export function CardShell({
  title,
  status,
  messages,
  children,
  note,
}: {
  readonly title: string;
  readonly status: CardStatus;
  readonly messages: AppMessages;
  readonly children: ReactNode;
  readonly note?: string;
}) {
  const copy = messages.customDashboards.card;
  const notice =
    status === "error"
      ? copy.error
      : status === "filter-unsupported"
        ? copy.filterUnsupported
        : status === "unavailable"
          ? copy.unavailable
          : status === "unsupported"
            ? copy.unsupported
            : status === "empty"
              ? copy.noData
              : null;
  const NoticeIcon =
    status === "unavailable" || status === "unsupported"
      ? RiForbidLine
      : RiErrorWarningLine;
  return (
    <section
      className="flex h-full min-h-0 flex-col overflow-hidden border border-border bg-card text-card-foreground"
      aria-busy={status === "loading"}
    >
      <header className="flex min-h-0 shrink-0 items-center gap-2 px-3 pt-2.5 pb-1.5">
        <h3
          title={title}
          className="min-w-0 truncate text-xs font-medium text-muted-foreground"
        >
          {title}
        </h3>
      </header>
      {note ? (
        <p
          title={note}
          className="shrink-0 truncate px-3 pb-1 text-[10px] text-muted-foreground"
        >
          {note}
        </p>
      ) : null}
      <div className="relative min-h-0 flex-1">
        {children}
        {notice ? (
          <div
            className={cn(
              "absolute inset-x-3 bottom-3 flex items-center gap-1.5 text-xs",
              status === "empty"
                ? "text-muted-foreground"
                : "text-muted-foreground",
            )}
          >
            {status !== "empty" ? (
              <NoticeIcon className="size-3.5 shrink-0" aria-hidden />
            ) : null}
            <span className="truncate">{notice}</span>
          </div>
        ) : null}
      </div>
    </section>
  );
}
