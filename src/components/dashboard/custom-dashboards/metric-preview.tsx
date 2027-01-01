import { useEffect, useMemo, useState } from "react";

import { readCustomAnalysisDraft } from "@/lib/custom-dashboards/client/custom-analyses";
import type { CanvasCardSelection } from "@/lib/custom-dashboards/contract/canvas-http";
import { analysisOfCards } from "@/lib/custom-dashboards/editor/metric-cards";
import type { CompiledMetric } from "@/lib/custom-dashboards/presets/metrics";
import { RECORDS } from "@/lib/custom-dashboards/presets/metrics";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";

import { CanvasCard, useCanvasCardData } from "./canvas-card";
import { CANVAS_PREVIEW_DELAY_MS } from "./canvas-editor-preview";
import type { CanvasReadHost } from "./canvas-read-host";

/** The figure as it stands now, a short pause after its last change. */
export function MetricPreview({
  siteId,
  viewer,
  card,
  selection,
  locale,
  messages,
}: {
  readonly siteId: string;
  readonly viewer: string;
  readonly card: CompiledMetric;
  readonly selection: CanvasCardSelection;
  readonly locale: Locale;
  readonly messages: AppMessages;
}) {
  const written = JSON.stringify(card);
  const [shown, setShown] = useState(written);
  useEffect(() => {
    const timer = setTimeout(() => setShown(written), CANVAS_PREVIEW_DELAY_MS);
    return () => clearTimeout(timer);
  }, [written]);
  const config = useMemo(
    () => analysisOfCards(siteId, [JSON.parse(shown) as CompiledMetric])!,
    [siteId, shown],
  );
  const host = useMemo<CanvasReadHost>(
    () => ({
      cacheScope: ["metric-preview", viewer, siteId, 0],
      read: (cardId, selected, { draft, signal }) =>
        readCustomAnalysisDraft(siteId, cardId, selected, draft!, signal),
    }),
    [siteId, viewer],
  );
  const drawn = {
    card: config.cards[0]!,
    draftConfig: config,
    host,
    selection,
  };
  const { data } = useCanvasCardData({ ...drawn, enabled: true });
  const [query, ...others] = data?.queries ?? [];
  // A figure of two reads names its records itself, and some have no number.
  const counts =
    query && !others.length && query.status !== "error"
      ? query.current.rows.flatMap(({ values }) => values[RECORDS] ?? [])
      : [];
  const records = counts.reduce(
    (sum, cell) => (cell.kind === "value" ? sum + Number(cell.value) : sum),
    0,
  );
  return (
    <div className="space-y-1">
      <div className="h-52 border">
        <CanvasCard
          {...drawn}
          size={config.layout.items[0]!.size}
          locale={locale}
          messages={messages}
        />
      </div>
      {counts.length > 0 && (
        <p className="text-xs text-muted-foreground">
          {formatI18nTemplate(messages.customAnalyses.metric.readFrom, {
            count: records.toLocaleString(locale),
          })}
        </p>
      )}
    </div>
  );
}
