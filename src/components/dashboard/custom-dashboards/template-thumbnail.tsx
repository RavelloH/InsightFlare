import type { VisualizationType } from "@/lib/custom-dashboards/contract/config";
import { BASE_LAYOUT_COLUMNS } from "@/lib/custom-dashboards/contract/sizes";
import { solveLayout } from "@/lib/custom-dashboards/layout/solver";
import type { DashboardTemplate } from "@/lib/custom-dashboards/templates";

import { VISUALIZATION_ICONS } from "./visualization-icons";

const LINE = "0,16 10,11 20,13 30,6 40,9 50,3 60,7";

/** A schematic of the card's chart; decorative and data-free. */
function Glyph({ type }: { type: VisualizationType }) {
  const stroke = "var(--color-chart-3)";
  switch (type) {
    case "metric":
      return (
        <div className="flex h-full flex-col justify-between p-1.5">
          <span className="block h-1.5 w-1/2 bg-foreground/25" />
          <svg
            viewBox="0 0 60 18"
            preserveAspectRatio="none"
            className="h-1/2 w-full"
          >
            <polyline
              points={`${LINE} 60,18 0,18`}
              fill={stroke}
              fillOpacity={0.15}
              stroke="none"
            />
            <polyline
              points={LINE}
              fill="none"
              stroke={stroke}
              strokeWidth={1.5}
              vectorEffect="non-scaling-stroke"
            />
          </svg>
        </div>
      );
    case "time-series":
      return (
        <svg
          viewBox="0 0 60 18"
          preserveAspectRatio="none"
          className="h-full w-full p-1.5"
        >
          <polyline
            points={LINE}
            fill="none"
            stroke={stroke}
            strokeWidth={1.5}
            vectorEffect="non-scaling-stroke"
          />
        </svg>
      );
    case "ranking":
    case "category-bar":
    case "table":
    case "metric-list":
      return (
        <div className="flex h-full flex-col justify-center gap-1 p-1.5">
          {[100, 72, 50, 34].map((width) => (
            <span
              key={width}
              className="block h-1 bg-primary/30"
              style={{ width: `${width}%` }}
            />
          ))}
        </div>
      );
    default: {
      const Icon = VISUALIZATION_ICONS[type];
      return (
        <div className="flex h-full items-center justify-center text-muted-foreground/70">
          <Icon className="size-3.5" />
        </div>
      );
    }
  }
}

/** Static footprint preview of a template: never queries data. */
export function TemplateThumbnail({
  template,
}: {
  readonly template: DashboardTemplate;
}) {
  const solved = solveLayout(
    template.cards.map((card, index) => ({
      cardId: String(index),
      size: card.size,
    })),
    BASE_LAYOUT_COLUMNS,
  );
  const rows = Math.max(solved.rows, 2);
  return (
    <div
      className="grid h-28 w-full gap-1"
      style={{
        gridTemplateColumns: `repeat(${BASE_LAYOUT_COLUMNS}, minmax(0, 1fr))`,
        gridTemplateRows: `repeat(${rows}, minmax(0, 1fr))`,
      }}
      aria-hidden
    >
      {solved.placements.map((placement) => {
        const card = template.cards[Number(placement.cardId)];
        return (
          <div
            key={placement.cardId}
            className="min-h-0 overflow-hidden border border-border bg-card"
            style={{
              gridColumn: `${placement.x + 1} / span ${placement.columns}`,
              gridRow: `${placement.y + 1} / span ${placement.rows}`,
            }}
          >
            {card ? <Glyph type={card.visualization} /> : null}
          </div>
        );
      })}
    </div>
  );
}
