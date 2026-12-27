import {
  type ComponentType,
  createContext,
  type ReactNode,
  useContext,
} from "react";
import { CanvasChartNotice } from "@insightflare/product-ui/canvas-charts";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Spinner } from "@insightflare/ui/spinner";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@insightflare/ui/tooltip";
import {
  RiErrorWarningLine,
  RiFilterOffLine,
  RiForbidLine,
  RiInbox2Line,
  RiInformationLine,
} from "@remixicon/react";

import type { AppMessages } from "@/lib/i18n/messages";
import { cn } from "@/lib/utils";

import { HoverHint } from "./hover-hint";

export type CardStatus =
  | "loading"
  | "ready"
  | "empty"
  | "error"
  | "unavailable"
  /** The read needs more rows or queries than one card may use. */
  | "over-limit"
  | "unsupported"
  /** The source cannot apply the active filter; never silently ignored. */
  | "filter-unsupported"
  /** The available live facts cannot establish a reliable presence count. */
  | "realtime-limited";

interface CardChrome {
  /** Header icon for the card's visualization family. */
  readonly icon?: ComponentType<{ className?: string }> | null;
  /** Actions rendered at the end of the header (menu, expand, edit). */
  readonly actions?: ReactNode;
}

const CardChromeContext = createContext<CardChrome>({});

/** Lets the page attach header icon and actions without threading props
 * through every renderer. */
export function CardChromeProvider({
  value,
  children,
}: {
  readonly value: CardChrome;
  readonly children: ReactNode;
}) {
  return (
    <CardChromeContext.Provider value={value}>
      {children}
    </CardChromeContext.Provider>
  );
}

function noticeFor(status: CardStatus, messages: AppMessages) {
  const copy = messages.customDashboards.card;
  switch (status) {
    case "error":
      return { text: copy.error, Icon: RiErrorWarningLine };
    case "realtime-limited":
      return {
        text: messages.realtime.presenceUnavailable,
        Icon: RiInformationLine,
      };
    case "filter-unsupported":
      return { text: copy.filterUnsupported, Icon: RiFilterOffLine };
    case "over-limit":
      return { text: copy.overLimit, Icon: RiErrorWarningLine };
    case "unavailable":
      return { text: copy.unavailable, Icon: RiForbidLine };
    case "unsupported":
      return { text: copy.unsupported, Icon: RiForbidLine };
    case "empty":
      return { text: copy.noData, Icon: RiInbox2Line };
    default:
      return null;
  }
}

/**
 * Fixed-size frame shared by every card, matching the product Card used on
 * the analysis pages. The outer box never changes size between loading,
 * empty, error and ready states; only the content does.
 */
export function CardShell({
  title,
  status,
  messages,
  children,
  note,
  meta,
  emptyText,
  loadingIndicator = true,
  bare = false,
}: {
  readonly title: string;
  readonly status: CardStatus;
  readonly messages: AppMessages;
  readonly children: ReactNode;
  /** Statistical caveat; shown on demand instead of a truncated line. */
  readonly note?: string;
  /** Short secondary text aligned to the end of the header. */
  readonly meta?: ReactNode;
  /** Cards that draw their own loading state opt out of the block. */
  readonly emptyText?: string;
  readonly loadingIndicator?: boolean;
  /** Content only, for a surface that frames and titles the card itself. */
  readonly bare?: boolean;
}) {
  const { icon: Icon, actions } = useContext(CardChromeContext);
  const notice = noticeFor(status, messages);
  // Untitled tiles (e.g. a bare metric group) spend no height on a header;
  // their actions float over the top edge instead.
  const headless = !title && !note && !meta;
  const overlay =
    status === "loading"
      ? loadingIndicator
        ? "loading"
        : "none"
      : notice
        ? status
        : "none";
  return (
    <section
      data-slot="card"
      className={cn(
        "relative flex h-full min-h-0 flex-col overflow-hidden text-card-foreground",
        !bare && "border border-foreground/10 bg-card",
      )}
      aria-busy={status === "loading"}
    >
      <header
        className={cn(
          "@container/card-header flex h-10 min-h-0 shrink-0 items-center gap-2 pr-2 pl-4",
          bare && "hidden",
          headless && "absolute top-0 right-0 z-10 h-9",
        )}
      >
        {Icon ? (
          <Icon className="size-4 shrink-0 text-muted-foreground" />
        ) : null}
        <HoverHint content={title} whenTruncated>
          <h3
            hidden={headless}
            className={cn(
              "min-w-0 truncate",
              // Chart cards title like analysis page cards; KPI tiles label
              // like the overview metric grid.
              Icon
                ? "text-sm font-medium text-foreground"
                : "text-xs text-muted-foreground",
            )}
          >
            {title}
          </h3>
        </HoverHint>
        {note ? (
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                aria-label={note}
                className="inline-flex shrink-0 text-muted-foreground transition-colors hover:text-foreground"
              >
                <RiInformationLine className="size-3.5" aria-hidden />
              </button>
            </TooltipTrigger>
            <TooltipContent className="max-w-64">{note}</TooltipContent>
          </Tooltip>
        ) : null}
        <div className="ml-auto flex min-w-0 shrink-0 items-center gap-1">
          {meta ? (
            // Narrow tiles keep the title; the measure only shows when
            // there is room for both.
            <span className="hidden truncate pr-2 text-xs text-muted-foreground @[15rem]/card-header:inline">
              {meta}
            </span>
          ) : null}
          {actions}
        </div>
      </header>
      <div
        className={cn("relative min-h-0 flex-1", headless && !bare && "pt-3")}
      >
        {/* Content fades in once, as on the analysis pages; a card whose
            status does not change keeps its instance. */}
        <AutoTransition
          transitionKey={status === "ready" ? "ready" : "pending"}
          type="fade"
          duration={0.18}
          initial={false}
          className="h-full"
        >
          {children ?? <span />}
        </AutoTransition>
        <AutoTransition
          transitionKey={overlay}
          type="fade"
          duration={0.18}
          initial={false}
          className="pointer-events-none absolute inset-0"
        >
          {overlay === "loading" ? (
            // Same spinner the analysis charts and metric tiles show.
            <div className="flex h-full items-center justify-center">
              <Spinner className="size-5 text-muted-foreground" />
            </div>
          ) : notice ? (
            <CanvasChartNotice
              icon={notice.Icon}
              text={status === "empty" && emptyText ? emptyText : notice.text}
            />
          ) : (
            <span />
          )}
        </AutoTransition>
      </div>
    </section>
  );
}
