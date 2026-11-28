import type { DashboardCard } from "@/lib/custom-dashboards/contract/config";
import type { CardSize } from "@/lib/custom-dashboards/contract/sizes";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";

import {
  FunnelCard,
  GeoMapCard,
  HeatmapCard,
  RadarCard,
  RetentionCard,
} from "./analysis-cards";
import { CardShell } from "./card-shell";
import { DonutCard, RankingCard } from "./category-cards";
import {
  CategoryBarCard,
  RatioBarCard,
  TableCard,
} from "./category-extra-cards";
import { MetricCard } from "./metric-card";
import { MetricListCard } from "./metric-list-card";
import { bindingSourcesInScope, type SourceCatalog } from "./source-catalog";
import { TimeSeriesCard } from "./time-series-card";

export interface CardRenderProps {
  readonly card: DashboardCard;
  readonly size: CardSize;
  readonly locale: Locale;
  readonly messages: AppMessages;
  readonly showComparison: boolean;
  readonly catalog: SourceCatalog;
}

function TextCard({ card, messages }: CardRenderProps) {
  const body =
    typeof card.visualization.options.text === "string"
      ? card.visualization.options.text
      : "";
  return (
    <CardShell title={card.title} status="ready" messages={messages}>
      {/* Plain text only: never interpreted as HTML or Markdown. */}
      <p className="h-full overflow-hidden whitespace-pre-wrap break-words px-3 pb-3 text-sm text-foreground/90">
        {body}
      </p>
    </CardShell>
  );
}

/** Gate team cards before mounting any data hooks, including fixed formula operands.
 * The private query API still authorizes each individual read as the viewer.
 */
export function cardSourcesInScope(
  card: DashboardCard,
  catalog: SourceCatalog,
): boolean {
  return Object.values(card.slots).every((slot) =>
    slot.bindings.every((binding) =>
      bindingSourcesInScope(binding, slot, catalog),
    ),
  );
}

/** Picks the renderer for a card; unknown types show "unsupported". */
export function CardRenderer(props: CardRenderProps) {
  const { card, messages, catalog } = props;
  const partial =
    card.visualization.type === "time-series" ||
    card.visualization.type === "metric-list";
  if (
    catalog.scopeTeamId &&
    card.visualization.type !== "text" &&
    (catalog.loading || (!partial && !cardSourcesInScope(card, catalog)))
  ) {
    return (
      <CardShell
        title={card.title}
        status={catalog.loading ? "loading" : "unavailable"}
        messages={messages}
      >
        {null}
      </CardShell>
    );
  }
  switch (card.visualization.type) {
    case "metric":
      return <MetricCard {...props} />;
    case "time-series": {
      const slot = card.slots.series;
      const bindings = slot?.bindings ?? [];
      const available = slot
        ? bindings.filter((binding) =>
            bindingSourcesInScope(binding, slot, catalog),
          )
        : [];
      const missing = bindings.filter(
        (binding) => !available.includes(binding),
      );
      if (missing.length && !available.length)
        return (
          <CardShell
            title={card.title}
            status="unavailable"
            messages={messages}
          >
            {null}
          </CardShell>
        );
      const projected =
        slot && missing.length
          ? {
              ...card,
              slots: {
                ...card.slots,
                series: { ...slot, bindings: available },
              },
            }
          : card;
      return (
        <TimeSeriesCard
          // Remount when bindings change so per-binding hooks stay ordered.
          key={`${available.map((binding) => binding.id).join(",")}:${slot?.type?.definitionId === "calculated"}`}
          {...props}
          card={projected}
          unavailableSources={missing.map(
            (binding) => binding.label || catalog.label(binding.source),
          )}
          sourceName={(binding) => catalog.label(binding.source)}
        />
      );
    }
    case "metric-list":
      return <MetricListCard {...props} />;
    case "ranking":
      return <RankingCard {...props} />;
    case "category-bar":
      return <CategoryBarCard {...props} />;
    case "ratio-bar":
      return <RatioBarCard {...props} />;
    case "table":
      return <TableCard {...props} />;
    case "donut":
      return <DonutCard {...props} />;
    case "funnel":
      return <FunnelCard {...props} />;
    case "retention":
      return <RetentionCard {...props} />;
    case "geo-map":
      return <GeoMapCard {...props} />;
    case "heatmap":
      return <HeatmapCard {...props} />;
    case "radar":
      return <RadarCard {...props} />;
    case "text":
      return <TextCard {...props} />;
    default:
      return (
        <CardShell
          title={card.title || card.visualization.type}
          status="unsupported"
          messages={messages}
        >
          {null}
        </CardShell>
      );
  }
}
