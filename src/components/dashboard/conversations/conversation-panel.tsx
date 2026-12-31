import {
  type KeyboardEvent,
  type PointerEvent,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Clickable } from "@insightflare/ui/clickable";
import { Drawer, DrawerContent, DrawerTitle } from "@insightflare/ui/drawer";
import {
  OverlayScrollbar,
  VERTICAL_SCROLLBAR_OPTIONS,
} from "@insightflare/ui/overlay-scrollbar";
import {
  ResponsiveDropdownMenu,
  ResponsiveDropdownMenuContent,
  ResponsiveDropdownMenuItem,
  ResponsiveDropdownMenuSeparator,
  ResponsiveDropdownMenuTrigger,
} from "@insightflare/ui/responsive-dropdown-menu";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@insightflare/ui/tooltip";
import {
  type RemixiconComponentType,
  RiAddLine,
  RiArrowDownSLine,
  RiArrowUpSLine,
  RiChatHistoryLine,
  RiCloseLine,
  RiExpandDiagonalLine,
  RiSubtractLine,
} from "@remixicon/react";
import { motion, useReducedMotion } from "motion/react";

import { ConversationMenu } from "@/components/dashboard/conversations/conversation-menu";
import { ConversationStatus } from "@/components/dashboard/conversations/conversation-status";
import { ConversationView } from "@/components/dashboard/conversations/conversation-view";
import {
  type ConversationPanelState,
  useConversation,
  useConversationList,
  useConversations,
  useShownConversation,
} from "@/components/dashboard/conversations/conversations-provider";
import { clampPanelHeight } from "@/components/dashboard/conversations/panel-height";
import { runningStep } from "@/lib/ai/conversation-client/text";
import { navigateWithTransition } from "@/lib/page-transition";
import { useRouter } from "@/lib/router";
import { cn } from "@/lib/utils";

const RECENT = 8;
const KEY_STEP = 40;
/** Narrower or lower screens show a drawer. */
const DOCKED = "(min-width: 840px) and (min-height: 420px)";
const HEIGHT_KEY = "insightflare-conversation-panel-height";

const subscribeDocked = (notify: () => void) => {
  const media = window.matchMedia(DOCKED);
  media.addEventListener("change", notify);
  return () => media.removeEventListener("change", notify);
};
const isDocked = () => window.matchMedia(DOCKED).matches;

function PanelAction({
  icon: Icon,
  label,
  onClick,
}: {
  icon: RemixiconComponentType;
  label: string;
  onClick: () => void;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Clickable
          className="size-7 shrink-0 text-muted-foreground hover:text-foreground"
          aria-label={label}
          onClick={onClick}
        >
          <Icon className="size-4" />
        </Clickable>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

/** The title, which also leads to the other conversations. */
function PanelTitle({ panel }: { panel: ConversationPanelState }) {
  const { messages, setPanel, hrefOf } = useConversations();
  const copy = messages.conversations;
  const router = useRouter();
  const list = useConversationList();
  const detail = useConversation(panel.id);
  const conversations = list.data?.conversations ?? [];
  const conversation =
    panel.id === null
      ? undefined
      : (detail.data?.conversation ??
        conversations.find(({ id }) => id === panel.id));
  const title = conversation?.title ?? (panel.id ? copy.title : copy.new);
  const step = runningStep(detail.data?.turns.at(-1));
  const doing = conversation?.running ? step?.why.trim() || copy.running : "";

  if (panel.collapsed)
    return (
      <button
        type="button"
        className="flex h-full min-w-0 flex-1 items-center gap-2 text-start text-xs outline-none focus-visible:ring-1 focus-visible:ring-ring/60"
        aria-expanded={false}
        onClick={() => setPanel({ ...panel, collapsed: false })}
      >
        <ConversationStatus conversation={conversation} />
        <AutoTransition
          as="span"
          initial={false}
          transitionKey={`${title}:${doing}`}
          duration={0.15}
          className="min-w-0 truncate"
        >
          <span className="font-medium">{title}</span>
          {doing ? (
            <span className="text-muted-foreground">
              {" · "}
              {doing}
            </span>
          ) : null}
        </AutoTransition>
      </button>
    );
  return (
    <ResponsiveDropdownMenu>
      <ResponsiveDropdownMenuTrigger asChild>
        <button
          type="button"
          className="flex h-8 min-w-0 flex-1 items-center gap-1 text-start text-sm font-medium outline-none hover:text-muted-foreground focus-visible:ring-1 focus-visible:ring-ring/60"
        >
          <AutoTransition
            as="span"
            initial={false}
            transitionKey={title}
            duration={0.15}
            className="min-w-0 truncate"
          >
            {title}
          </AutoTransition>
          <RiArrowDownSLine
            aria-hidden
            className="size-4 shrink-0 text-muted-foreground"
          />
        </button>
      </ResponsiveDropdownMenuTrigger>
      <ResponsiveDropdownMenuContent
        align="start"
        className="w-72"
        title={copy.recent}
      >
        <ResponsiveDropdownMenuItem
          onSelect={() => setPanel({ ...panel, id: null })}
        >
          <RiAddLine />
          {copy.new}
        </ResponsiveDropdownMenuItem>
        {conversations.length > 0 ? <ResponsiveDropdownMenuSeparator /> : null}
        {conversations.slice(0, RECENT).map((item) => (
          <ResponsiveDropdownMenuItem
            key={item.id}
            aria-current={item.id === panel.id || undefined}
            className={item.id === panel.id ? "font-medium" : undefined}
            onSelect={() => setPanel({ ...panel, id: item.id })}
          >
            <span className="min-w-0 flex-1 truncate">{item.title}</span>
            <ConversationStatus conversation={item} />
          </ResponsiveDropdownMenuItem>
        ))}
        <ResponsiveDropdownMenuSeparator />
        <ResponsiveDropdownMenuItem
          onSelect={() => navigateWithTransition(router, hrefOf(null))}
        >
          <RiChatHistoryLine />
          {copy.all}
        </ResponsiveDropdownMenuItem>
      </ResponsiveDropdownMenuContent>
    </ResponsiveDropdownMenu>
  );
}

function PanelHeader({
  panel,
  onClose,
}: {
  panel: ConversationPanelState;
  onClose: () => void;
}) {
  const { messages, setPanel, hrefOf } = useConversations();
  const copy = messages.conversations;
  const router = useRouter();
  const detail = useConversation(panel.id);
  const conversation = detail.data?.conversation;
  return (
    <header
      className={cn(
        "flex h-10 shrink-0 items-center gap-1 border-b ps-4 pe-2 transition-colors duration-200",
        panel.collapsed && "border-transparent",
      )}
    >
      <AutoTransition
        initial={false}
        transitionKey={panel.collapsed ? "folded" : "open"}
        duration={0.12}
        className="flex h-full min-w-0 flex-1 items-center gap-1"
      >
        <PanelTitle panel={panel} />
        {panel.collapsed ? (
          <PanelAction
            icon={RiArrowUpSLine}
            label={copy.expand}
            onClick={() => setPanel({ ...panel, collapsed: false })}
          />
        ) : (
          <>
            {panel.id !== null && conversation ? (
              <ConversationMenu conversation={conversation} />
            ) : null}
            <PanelAction
              icon={RiExpandDiagonalLine}
              label={copy.openPage}
              onClick={() => navigateWithTransition(router, hrefOf(panel.id))}
            />
            <PanelAction
              icon={RiSubtractLine}
              label={copy.collapse}
              onClick={() => setPanel({ ...panel, collapsed: true })}
            />
          </>
        )}
      </AutoTransition>
      <PanelAction icon={RiCloseLine} label={copy.close} onClick={onClose} />
    </header>
  );
}

function PanelBody({
  panel: { id, restored, collapsed },
}: {
  panel: ConversationPanelState;
}) {
  const shown = useShownConversation(id);
  return (
    <AutoTransition
      initial={false}
      transitionKey={collapsed ? "folded" : shown}
      duration={0.15}
      className="flex min-h-0 flex-1 flex-col"
    >
      {collapsed ? null : (
        <OverlayScrollbar
          axis="vertical"
          className="min-h-0 flex-1"
          viewportClassName="h-full min-h-0"
          contentClassName="flex min-h-full flex-col px-4 pt-4"
          options={VERTICAL_SCROLLBAR_OPTIONS}
        >
          <ConversationView id={id} autoFocus={!restored} />
        </OverlayScrollbar>
      )}
    </AutoTransition>
  );
}

function DockedPanel({
  panel,
  onClose,
}: {
  panel: ConversationPanelState;
  onClose: () => void;
}) {
  const copy = useConversations().messages.conversations;
  const reducedMotion = useReducedMotion();
  const element = useRef<HTMLElement>(null);
  const drag = useRef<{ y: number; height: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  /** Null takes all the height there is. */
  const [height, setHeight] = useState<number | null>(() => {
    try {
      return Number(localStorage.getItem(HEIGHT_KEY)) || null;
    } catch {
      return null;
    }
  });
  const resize = (next: number) => {
    const clamped = clampPanelHeight(next, window.innerHeight);
    setHeight(clamped);
    try {
      if (clamped === null) localStorage.removeItem(HEIGHT_KEY);
      else localStorage.setItem(HEIGHT_KEY, String(clamped));
    } catch {
      // Browser storage may be unavailable.
    }
  };
  const heightNow = () => element.current?.offsetHeight ?? 0;
  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { y: event.clientY, height: heightNow() };
    setDragging(true);
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (drag.current)
      resize(drag.current.height + drag.current.y - event.clientY);
  };
  const endDrag = () => {
    drag.current = null;
    setDragging(false);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const next = {
      ArrowUp: heightNow() + KEY_STEP,
      ArrowDown: heightNow() - KEY_STEP,
      Home: Number.POSITIVE_INFINITY,
      End: 0,
    }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    resize(next);
  };
  return (
    <motion.section
      ref={element}
      aria-label={copy.title}
      data-conversation-panel=""
      className={cn(
        "fixed right-4 bottom-4 z-30 flex max-h-[calc(100dvh-7rem)] w-[min(25rem,calc(100vw-2rem))] flex-col overflow-hidden border border-border bg-background shadow-lg",
        !dragging &&
          "transition-[height] duration-200 ease-out motion-reduce:transition-none",
      )}
      style={{
        height: panel.collapsed
          ? "2.625rem"
          : height === null
            ? "calc(100dvh - 7rem)"
            : `${height}px`,
      }}
      initial={reducedMotion ? false : { opacity: 0, x: 24 }}
      animate={{ opacity: 1, x: 0 }}
      exit={reducedMotion ? { opacity: 0 } : { opacity: 0, x: 24 }}
      transition={{ duration: 0.2, ease: "easeOut" }}
      onKeyDown={(event) => {
        if (
          event.key !== "Escape" ||
          event.defaultPrevented ||
          event.nativeEvent.isComposing ||
          // Menus and dialogs of the panel are elsewhere in the document.
          !element.current?.contains(event.target as Node)
        )
          return;
        event.preventDefault();
        onClose();
      }}
    >
      <AutoResizer initial={false} duration={0.2} className="shrink-0">
        {panel.collapsed ? null : (
          <div
            role="separator"
            aria-orientation="horizontal"
            aria-label={copy.resize}
            aria-valuenow={height ?? undefined}
            tabIndex={0}
            className="group/grip flex h-3 shrink-0 cursor-ns-resize touch-none items-center justify-center outline-none"
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={endDrag}
            onPointerCancel={endDrag}
            onKeyDown={onKeyDown}
          >
            <span className="h-0.5 w-9 bg-foreground/20 transition-colors group-hover/grip:bg-foreground/50 group-focus-visible/grip:bg-ring" />
          </div>
        )}
      </AutoResizer>
      <PanelHeader panel={panel} onClose={onClose} />
      <PanelBody panel={panel} />
    </motion.section>
  );
}

function DrawerPanel({
  panel,
  onClose,
}: {
  panel: ConversationPanelState;
  onClose: () => void;
}) {
  const { messages, setPanel } = useConversations();
  const copy = messages.conversations;
  const detail = useConversation(panel.id);
  // An answer in progress stays in sight.
  const dismiss = () =>
    detail.data?.conversation.running
      ? setPanel({ ...panel, collapsed: true })
      : onClose();
  return (
    <>
      {panel.collapsed ? (
        <section
          aria-label={copy.title}
          className="fixed inset-x-0 bottom-0 z-30 border-t border-border bg-background pb-[env(safe-area-inset-bottom)] shadow-lg"
        >
          <PanelHeader panel={panel} onClose={onClose} />
        </section>
      ) : null}
      <Drawer
        open={!panel.collapsed}
        onOpenChange={(open) => {
          if (!open) dismiss();
        }}
      >
        <DrawerContent
          aria-describedby={undefined}
          className="h-[85dvh] data-[vaul-drawer-direction=bottom]:max-h-[85dvh]"
        >
          <DrawerTitle className="sr-only">{copy.title}</DrawerTitle>
          <PanelHeader
            panel={{ ...panel, collapsed: false }}
            onClose={onClose}
          />
          <PanelBody panel={panel} />
        </DrawerContent>
      </Drawer>
    </>
  );
}

export default function ConversationPanel({
  panel,
}: {
  panel: ConversationPanelState;
}) {
  const { setPanel } = useConversations();
  const docked = useSyncExternalStore(subscribeDocked, isDocked, () => true);
  const Panel = docked ? DockedPanel : DrawerPanel;
  const close = () => {
    setPanel(null);
    // The focus would be lost with the panel.
    document.getElementById("main-content")?.focus({ preventScroll: true });
  };
  return <Panel panel={panel} onClose={close} />;
}
