import {
  type ReactNode,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { ScaledCharts } from "@insightflare/ui/chart";

import type { DataSource } from "@/lib/custom-dashboards/contract/config";
import type { DashboardCardV2 } from "@/lib/custom-dashboards/contract/config-v2";
import type { CardSize } from "@/lib/custom-dashboards/contract/sizes";
import {
  sampleCardData,
  sampleSourceName,
} from "@/lib/custom-dashboards/presets/sample";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";

import { canvasDefaultTitle, canvasSeriesLabels } from "./canvas-card-heading";
import { relabelCanvasDatasets } from "./canvas-column-labels";
import { CanvasRender } from "./canvas-render";
import { cardPreviewBox } from "./card-editor-frame";

/**
 * A card at its size on a dashboard, shrunk as a whole to the width it is
 * given: its text, spacing and chart keep their proportions, where a narrower
 * card would lay the same text out in less room. The frame takes its height
 * from the footprint alone, so a list does not move as its cards load.
 */
export function ScaledCard({
  size,
  children,
}: {
  readonly size: CardSize;
  readonly children?: ReactNode;
}) {
  const { width, height } = cardPreviewBox(size);
  const frame = useRef<HTMLDivElement>(null);
  const [scale, setScale] = useState(1);
  // Before paint, so a card is never seen at another size first.
  useLayoutEffect(() => {
    const element = frame.current;
    if (!element) return;
    // Layout widths, which a dialog zooming in as it opens does not change.
    const fit = (given: number) => {
      if (given > 0) setScale(given / width);
    };
    fit(element.offsetWidth);
    const observer = new ResizeObserver(([entry]) =>
      fit(entry?.contentRect.width ?? 0),
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [width]);
  return (
    <div
      ref={frame}
      className="relative w-full overflow-hidden"
      style={{ aspectRatio: `${width} / ${height}` }}
    >
      <div
        className="absolute top-0 left-0 origin-top-left"
        style={{ width, height, transform: `scale(${scale})` }}
      >
        <ScaledCharts>{children}</ScaledCharts>
      </div>
    </div>
  );
}

/**
 * A preset's card drawn by the ordinary renderer over sample figures. It
 * reads nothing. The picture is inert: it cannot be focused or clicked, and
 * assistive technology hears the preset's name and description instead.
 */
export function CardPresetPreview({
  card,
  size,
  name,
  sourceLabel = sampleSourceName,
  locale,
  messages,
}: {
  readonly card: DashboardCardV2;
  readonly size: CardSize;
  readonly name: string;
  readonly sourceLabel?: (source: DataSource) => string;
  readonly locale: Locale;
  readonly messages: AppMessages;
}) {
  const sample = useMemo(() => {
    const { datasets, reference } = sampleCardData(card);
    return {
      datasets: relabelCanvasDatasets(card, datasets, locale),
      reference: relabelCanvasDatasets(card, reference, locale),
    };
  }, [card, locale]);
  const seriesLabels = useMemo(
    () => canvasSeriesLabels(card, sourceLabel, messages, sample.datasets),
    [card, sourceLabel, messages, sample.datasets],
  );
  return (
    <div inert aria-hidden className="size-full">
      <CanvasRender
        visual={card.visualization}
        datasets={sample.datasets}
        reference={sample.reference}
        title={canvasDefaultTitle(card, messages, sample.datasets) || name}
        size={size}
        locale={locale}
        messages={messages}
        seriesLabels={seriesLabels}
      />
    </div>
  );
}
