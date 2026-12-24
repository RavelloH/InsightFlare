import { useMemo } from "react";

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
  const box = cardPreviewBox(size);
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
    <div
      inert
      aria-hidden
      className="mx-auto"
      style={{
        width: `min(100%, ${box.width}px)`,
        aspectRatio: `${box.width} / ${box.height}`,
      }}
    >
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
