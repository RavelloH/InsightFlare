import { type RefObject, useEffect, useRef, useState } from "react";
import { DetailDrawer } from "@insightflare/product-ui/detail-drawer";
import {
  ResponsiveDropdownMenu,
  ResponsiveDropdownMenuContent,
  ResponsiveDropdownMenuItem,
  ResponsiveDropdownMenuLabel,
  ResponsiveDropdownMenuSeparator,
  ResponsiveDropdownMenuTrigger,
} from "@insightflare/ui/responsive-dropdown-menu";
import {
  RiEyeOffLine,
  RiFileList3Line,
  RiFlagLine,
  RiFocus3Line,
  RiPlayCircleLine,
} from "@remixicon/react";

import { AnalysisJourneyTable } from "@/components/dashboard/site-pages/journeys/analysis-journey-table";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import type { FilterDocument } from "@/lib/filter-contract";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import type {
  SessionPathOptions,
  SessionPathPosition,
} from "@/lib/session-paths/report";

/** A node that was chosen, with what the diagram said about it. */
export interface ChosenPathNode {
  readonly node: string | null;
  readonly position: SessionPathPosition | null;
  readonly label: string;
  /** Which step it is, and how many sessions it has. */
  readonly detail: string;
  /** The report that has this node. */
  readonly options: SessionPathOptions;
  readonly window: TimeWindow;
  readonly filters: FilterDocument;
  readonly element: SVGElement;
  /** Where the node is within the diagram. */
  readonly box: Pick<DOMRect, "left" | "top" | "width" | "height">;
}

/** Measures a node against the element that the menu is placed in. */
export function boxWithin(element: Element, frame: RefObject<Element | null>) {
  const { left, top, width, height } = element.getBoundingClientRect();
  const outer = frame.current?.getBoundingClientRect();
  return {
    left: left - (outer?.left ?? 0),
    top: top - (outer?.top ?? 0),
    width,
    height,
  };
}

/** What can be done with a node of the diagram. Its parent has to be
 * positioned. */
export function PathNodeMenu({
  locale,
  messages,
  siteId,
  pathname,
  chosen,
  start,
  end,
  through,
  onClose,
  onAnchor,
  onThrough,
  onExclude,
}: {
  readonly locale: Locale;
  readonly messages: AppMessages;
  readonly siteId: string;
  readonly pathname: string;
  /** Null while the menu is closed. */
  readonly chosen: ChosenPathNode | null;
  readonly start: string | null;
  readonly end: string | null;
  readonly through: readonly SessionPathPosition[];
  readonly onClose: () => void;
  readonly onAnchor: (side: "start" | "end", node: string) => void;
  /** Limits the page to certain sessions. */
  readonly onThrough: (through: readonly SessionPathPosition[]) => void;
  /** Not set if nothing more can be left out. */
  readonly onExclude?: (node: string) => void;
}) {
  const labels = messages.sessionPaths;
  // Stays while the menu fades out.
  const [last, setLast] = useState(chosen);
  if (chosen && chosen !== last) setLast(chosen);
  const isOpen = useRef(false);
  useEffect(() => {
    isOpen.current = chosen !== null;
  }, [chosen]);
  const [listed, setListed] = useState<ChosenPathNode | null>(null);
  const node = last?.node ?? null;
  const position = last?.position ?? null;
  const others = through.filter(({ step }) => step !== position?.step);
  const isOnly = through.some(
    (item) => item.step === position?.step && item.node === position.node,
  );
  // All paths are at the chosen start or end.
  const isEverywhere =
    position === null ||
    (position.step === 1 &&
      position.node === (last?.options.direction === "backward" ? end : start));
  return (
    <>
      {last ? (
        <ResponsiveDropdownMenu
          open={chosen !== null}
          onOpenChange={(open) => {
            if (!open) onClose();
          }}
        >
          <ResponsiveDropdownMenuTrigger asChild>
            <span
              aria-hidden
              className="pointer-events-none absolute"
              style={last.box}
            />
          </ResponsiveDropdownMenuTrigger>
          <ResponsiveDropdownMenuContent
            title={last.label}
            className="w-56"
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              // This comes late. The menu may be open for another node by then,
              // and would close if the focus left it.
              if (!listed && !isOpen.current) last.element.focus();
            }}
          >
            <ResponsiveDropdownMenuLabel className="space-y-0.5">
              <span className="block truncate" title={last.label}>
                {last.label}
              </span>
              <span className="block font-normal text-muted-foreground">
                {last.detail}
              </span>
            </ResponsiveDropdownMenuLabel>
            <ResponsiveDropdownMenuSeparator />
            <ResponsiveDropdownMenuItem onSelect={() => setListed(last)}>
              <RiFileList3Line /> {labels.viewSessions}
            </ResponsiveDropdownMenuItem>
            {isEverywhere ? null : (
              <ResponsiveDropdownMenuItem
                onSelect={() =>
                  onThrough(isOnly ? others : [...others, position])
                }
              >
                <RiFocus3Line /> {isOnly ? labels.showAll : labels.showOnly}
              </ResponsiveDropdownMenuItem>
            )}
            {node !== null && node !== start ? (
              <ResponsiveDropdownMenuItem
                onSelect={() => onAnchor("start", node)}
              >
                <RiPlayCircleLine /> {labels.setAsStart}
              </ResponsiveDropdownMenuItem>
            ) : null}
            {node !== null && node !== end ? (
              <ResponsiveDropdownMenuItem
                onSelect={() => onAnchor("end", node)}
              >
                <RiFlagLine /> {labels.setAsEnd}
              </ResponsiveDropdownMenuItem>
            ) : null}
            {onExclude && node !== null && node !== start && node !== end ? (
              <ResponsiveDropdownMenuItem onSelect={() => onExclude(node)}>
                <RiEyeOffLine /> {labels.excludeNode}
              </ResponsiveDropdownMenuItem>
            ) : null}
          </ResponsiveDropdownMenuContent>
        </ResponsiveDropdownMenu>
      ) : null}
      {listed ? (
        <DetailDrawer
          ariaLabel={labels.viewSessions}
          drawerKey="path-sessions"
          open
          onOpenChange={(open) => {
            if (!open) setListed(null);
          }}
        >
          <div className="min-w-0 space-y-6 p-4 md:p-6">
            <div className="min-w-0 space-y-2">
              <h2 className="text-xl font-semibold break-words">
                {listed.label}
              </h2>
              <p className="text-sm text-muted-foreground">{listed.detail}</p>
            </div>
            <AnalysisJourneyTable
              entity="session"
              siteId={siteId}
              pathname={pathname}
              locale={locale}
              messages={messages}
              window={listed.window}
              filters={listed.filters}
              analysisContext={{
                type: "path",
                options: listed.options,
                position: listed.position,
              }}
            />
          </div>
        </DetailDrawer>
      ) : null}
    </>
  );
}
