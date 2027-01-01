import { useId, useState } from "react";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { Badge } from "@insightflare/ui/badge";
import { Button } from "@insightflare/ui/button";
import { Card } from "@insightflare/ui/card";
import { Clickable } from "@insightflare/ui/clickable";
import { RiArrowRightUpLine, RiLinksLine } from "@remixicon/react";

import { formatI18nTemplate } from "@/lib/i18n/template";
import type { InsightItem } from "@/lib/insights/api";
import { insightDayAt } from "@/lib/insights/calendar";
import {
  insightDayLabel,
  insightNumbers,
  type InsightTextContext,
  insightTitle,
} from "@/lib/insights/text";

import type { InsightViewSignal } from "./insight-data-target";

const SHOWN = 5;
const RECENT_DAYS = 30;

/** What is still shown above the changes. */
export const isRecentDiscovery = (
  { lastDay, timeZone }: InsightItem,
  now: number,
): boolean => insightDayAt(now, timeZone) - lastDay <= RECENT_DAYS;

/** Things seen for the first time, a line each. */
export function InsightDiscoveries<Item extends InsightItem>({
  items,
  text,
  collapsible = false,
  siteName,
  isNew,
  onView,
}: {
  /** The latest first. */
  readonly items: readonly Item[];
  readonly text: InsightTextContext;
  readonly collapsible?: boolean;
  /** Where several sites are listed together. */
  readonly siteName?: (item: Item) => string | undefined;
  readonly isNew: (item: Item) => boolean;
  readonly onView: (
    item: Item,
    signal: InsightViewSignal,
    timeZone: string,
  ) => void;
}) {
  const id = useId();
  const [isOpen, setIsOpen] = useState(false);
  const { locale, messages } = text;
  const copy = messages.insights;
  const canCollapse = collapsible && items.length > SHOWN;
  const shown = canCollapse && !isOpen ? items.slice(0, SHOWN) : items;
  return (
    <section aria-labelledby={id} className="space-y-3">
      <h2 id={id} className="text-sm font-medium">
        {copy.discoveries.title}
      </h2>
      <Card className="gap-0 py-0">
        <AutoResizer initial={false}>
          <ul className="divide-y">
            {shown.map((item) => {
              const lead = item.signals[0]!;
              const title = insightTitle(item, text);
              return (
                <li key={item.id} className="flex items-center gap-3 px-4 py-3">
                  <RiLinksLine
                    aria-hidden
                    className="size-4 shrink-0 text-muted-foreground"
                  />
                  <div className="min-w-0 flex-1 space-y-1">
                    <p className="flex flex-wrap items-center gap-2 text-sm font-medium break-all">
                      {title}
                      {isNew(item) ? <Badge>{copy.new}</Badge> : null}
                    </p>
                    <p className="text-xs break-words text-muted-foreground tabular-nums">
                      {[
                        siteName?.(item),
                        item.referrer
                          ? formatI18nTemplate(copy.discoveries.firstSeen, {
                              days: item.referrer.days,
                            })
                          : null,
                        insightNumbers(lead, text),
                        insightDayLabel(locale, item.startDay),
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </p>
                  </div>
                  <Clickable
                    className="size-8 shrink-0 text-muted-foreground hover:text-foreground"
                    aria-label={`${copy.discoveries.view} · ${title}`}
                    // Visits are stored by the host, not by the site it belongs to.
                    onClick={() =>
                      onView(
                        item,
                        {
                          ...lead,
                          name: item.referrer?.host ?? lead.name,
                          hosts: item.referrer?.hosts,
                        },
                        item.timeZone,
                      )
                    }
                  >
                    <RiArrowRightUpLine className="size-4" />
                  </Clickable>
                </li>
              );
            })}
          </ul>
        </AutoResizer>
        {canCollapse ? (
          <Button
            type="button"
            variant="ghost"
            className="w-full border-t"
            aria-expanded={isOpen}
            onClick={() => setIsOpen((value) => !value)}
          >
            {isOpen
              ? copy.discoveries.less
              : formatI18nTemplate(copy.discoveries.more, {
                  count: items.length,
                })}
          </Button>
        ) : null}
      </Card>
    </section>
  );
}
