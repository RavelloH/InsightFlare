import { calculatedParamsSchema } from "@/lib/custom-dashboards/calc/formula";
import type {
  DashboardCard,
  DataSource,
} from "@/lib/custom-dashboards/contract/config";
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
import type { SourceCatalog } from "./source-catalog";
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
  if (!catalog.scopeTeamId) return true;
  const allowedSites = new Set(
    catalog.sites
      .filter((site) => site.teamId === catalog.scopeTeamId)
      .map((site) => site.id),
  );
  const allowed = (source: DataSource) =>
    source.type === "team"
      ? source.teamId === catalog.scopeTeamId
      : source.type === "site"
        ? allowedSites.has(source.siteId)
        : source.siteIds.every((id) => allowedSites.has(id));
  for (const slot of Object.values(card.slots)) {
    if (slot.bindings.some((binding) => !allowed(binding.source))) return false;
    if (slot.type?.definitionId === "calculated") {
      const params = calculatedParamsSchema.safeParse(slot.type.semanticParams);
      if (
        params.success &&
        Object.values(params.data.operands).some(
          (operand) =>
            operand && operand.source !== "inherit" && !allowed(operand.source),
        )
      )
        return false;
    }
  }
  return true;
}

/** Picks the renderer for a card; unknown types show "unsupported". */
export function CardRenderer(props: CardRenderProps) {
  const { card, messages, catalog } = props;
  if (
    catalog.scopeTeamId &&
    card.visualization.type !== "text" &&
    (catalog.loading || !cardSourcesInScope(card, catalog))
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
    case "time-series":
      return (
        <TimeSeriesCard
          // Remount when bindings change so per-binding hooks stay ordered.
          key={`${card.slots.series?.bindings.length ?? 0}:${card.slots.series?.type?.definitionId === "calculated"}`}
          {...props}
          sourceName={(binding) => catalog.label(binding.source)}
        />
      );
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
