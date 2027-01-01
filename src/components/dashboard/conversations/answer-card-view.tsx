import { type ComponentProps, type ReactNode, useMemo, useState } from "react";
import { Clickable } from "@insightflare/ui/clickable";
import {
  ResponsiveDialog,
  ResponsiveDialogBody,
  ResponsiveDialogContent,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
} from "@insightflare/ui/responsive-dialog";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@insightflare/ui/tooltip";
import { RiDashboardLine, RiFullscreenLine } from "@remixicon/react";

import { SaveCardsDialog } from "@/components/dashboard/conversations/save-cards-dialog";
import { canvasSeriesLabels } from "@/components/dashboard/custom-dashboards/canvas-card-heading";
import {
  nameCanvasSites,
  relabelCanvasDatasets,
} from "@/components/dashboard/custom-dashboards/canvas-column-labels";
import { canvasHeaderIcon } from "@/components/dashboard/custom-dashboards/canvas-preset-glyph";
import { CanvasRender } from "@/components/dashboard/custom-dashboards/canvas-render";
import { CardChromeProvider } from "@/components/dashboard/custom-dashboards/card-shell";
import { formatDateSpan } from "@/components/dashboard/shell/dashboard-header-controls/range";
import { type AnswerCard, canSaveCard } from "@/lib/ai/conversations";
import type { TypedDataset } from "@/lib/analytics/dataset";
import { getCanvasPreset } from "@/lib/custom-dashboards/contract/visualization-v2";

import { useConversations } from "./conversations-provider";

function CardAction({
  icon: Icon,
  label,
  onClick,
}: {
  icon: typeof RiDashboardLine;
  label: string;
  onClick: () => void;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Clickable
          className="size-6 text-muted-foreground hover:text-foreground"
          aria-label={label}
          onClick={onClick}
        >
          <Icon className="size-3.5" />
        </Clickable>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

/** A card of an answer, drawn like on a dashboard from what it read then. */
export function AnswerCardView({
  item,
  wide = false,
}: {
  item: AnswerCard;
  wide?: boolean;
}): ReactNode {
  const { locale, messages } = useConversations();
  const { card, sites, window } = item;
  const [expanded, setExpanded] = useState(false);
  const [saving, setSaving] = useState(false);
  const { datasets, reference, seriesLabels } = useMemo(() => {
    const names = new Map(sites.map(({ id, name }) => [id, name]));
    const read = (data: readonly TypedDataset[]) =>
      nameCanvasSites(relabelCanvasDatasets(card, data, locale), names);
    return {
      datasets: read(item.datasets),
      reference: read(item.reference),
      seriesLabels: canvasSeriesLabels(
        card,
        (source) =>
          source.type === "site"
            ? (names.get(source.siteId) ?? "")
            : [...names.values()].join(", "),
        messages,
        item.datasets,
      ),
    };
  }, [card, item, locale, messages, sites]);
  const about = sites.map(({ name }) => name).join(", ");
  const time = formatDateSpan(
    locale,
    window.timeZone,
    window.from,
    window.to - 1,
  );
  const shown = useMemo(
    (): ComponentProps<typeof CanvasRender> => ({
      visual: card.visualization,
      datasets,
      reference,
      seriesLabels,
      title: card.title,
      size:
        wide &&
        card.visualization.mode === "preset" &&
        getCanvasPreset(card.visualization.presetId)?.allowedSizes.includes(
          "fat",
        )
          ? "fat"
          : item.size,
      locale,
      messages,
    }),
    [card, datasets, item, locale, messages, reference, seriesLabels, wide],
  );
  // Charts are slow to draw again whenever something else changes.
  const drawn = useMemo(
    () => (
      <CardChromeProvider
        value={{
          icon: canvasHeaderIcon(card),
          actions: (
            // Over the end of the title, which has little room in the panel.
            <div className="absolute end-2 top-2 flex bg-card opacity-0 transition-opacity group-hover/card:opacity-100 focus-within:opacity-100 pointer-coarse:static pointer-coarse:opacity-100">
              <CardAction
                icon={RiFullscreenLine}
                label={messages.customDashboards.card.expand}
                onClick={() => setExpanded(true)}
              />
              {canSaveCard(item) ? (
                <CardAction
                  icon={RiDashboardLine}
                  label={messages.conversations.cards.add}
                  onClick={() => setSaving(true)}
                />
              ) : null}
            </div>
          ),
        }}
      >
        <CanvasRender {...shown} note={`${about} · ${time}`} />
      </CardChromeProvider>
    ),
    [about, card, item, messages, shown, time],
  );
  return (
    <div className="group/card h-full">
      {drawn}
      <ResponsiveDialog open={expanded} onOpenChange={setExpanded}>
        <ResponsiveDialogContent
          // Charts measure themselves while a zoom still runs.
          desktopClassName="max-w-6xl px-0 data-open:zoom-in-100 data-closed:zoom-out-100"
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            (event.currentTarget as HTMLElement).focus();
          }}
        >
          <ResponsiveDialogHeader className="md:px-4">
            <ResponsiveDialogTitle icon={RiFullscreenLine}>
              {card.title}
            </ResponsiveDialogTitle>
          </ResponsiveDialogHeader>
          <ResponsiveDialogBody className="px-0">
            <div className="h-[min(75dvh,46rem)]">
              <CanvasRender {...shown} context={[about]} focus />
            </div>
          </ResponsiveDialogBody>
        </ResponsiveDialogContent>
      </ResponsiveDialog>
      <SaveCardsDialog
        cards={[item]}
        name={card.title}
        open={saving}
        onOpenChange={setSaving}
      />
    </div>
  );
}
