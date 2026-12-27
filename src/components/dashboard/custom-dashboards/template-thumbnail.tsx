import { RiAddLine } from "@remixicon/react";

import { BASE_LAYOUT_COLUMNS } from "@/lib/custom-dashboards/contract/sizes";
import type { PresetId } from "@/lib/custom-dashboards/contract/visualization-v2";
import { solveLayout } from "@/lib/custom-dashboards/layout/solver";
import { getCardPreset } from "@/lib/custom-dashboards/presets/cards";
import type { DashboardPreset } from "@/lib/custom-dashboards/presets/dashboards";

import { CanvasPresetGlyph } from "./canvas-preset-glyph";

const GAP_PX = 3;
const LINE = "0,16 10,11 20,13 30,6 40,9 50,3 60,7";

/** A schematic of the card's chart; decorative and data-free. */
function Glyph({ type, large }: { type: PresetId; large: boolean }) {
  const stroke = "currentColor";
  switch (type) {
    case "metric":
      return (
        <div className="flex h-full flex-col justify-between px-1.5 py-1">
          <span className="block h-1 w-1/2 bg-foreground/30" />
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
    case "heatmap":
    case "calendar-heatmap":
    case "retention":
      return (
        <svg
          viewBox={large ? "0 0 59 59" : "0 0 59 29"}
          preserveAspectRatio="none"
          className="size-full p-1"
        >
          {Array.from({ length: large ? 144 : 72 }, (_, index) => {
            const x = index % 12,
              y = Math.floor(index / 12);
            if (type === "retention" && x + y * (large ? 1 : 2) >= 12)
              return null;
            return (
              <rect
                key={index}
                x={x * 5}
                y={y * 5}
                width={4}
                height={4}
                fill={stroke}
                opacity={
                  type === "retention"
                    ? 1 - x / 14
                    : 0.14 + ((index * 17 + x * x + 3 * y) % 11) / 14
                }
              />
            );
          })}
        </svg>
      );
    case "scatter":
    case "bubble":
      return (
        <svg
          viewBox={large ? "0 0 80 80" : "0 0 80 32"}
          className="size-full p-1"
        >
          {[
            [6, 26],
            [10, 17],
            [19, 20],
            [24, 9],
            [32, 16],
            [37, 23],
            [45, 13],
            [55, 8],
            [63, 17],
            [73, 4],
          ].map(([x, y], index) => (
            <circle
              key={x}
              cx={x}
              cy={large ? y * 2.5 : y}
              r={type === "bubble" ? 2 + (index % 4) : 1.8}
              fill={stroke}
              opacity={0.45 + (index % 4) / 6}
            />
          ))}
        </svg>
      );
    case "time-bar":
    case "histogram":
    case "combo":
      return (
        <svg
          viewBox="0 0 60 22"
          preserveAspectRatio="none"
          className="size-full p-1.5"
        >
          {[8, 12, 9, 6, 13, 18, 11, 15, 10, 17, 13, 19].map((height, i) => (
            <rect
              key={i}
              x={i * 5}
              y={22 - height}
              width={3.8}
              height={height}
              fill={stroke}
              opacity={type === "combo" ? 0.36 : 0.75}
            />
          ))}
          {type === "combo" ? (
            <polyline
              points={LINE}
              stroke={stroke}
              fill="none"
              vectorEffect="non-scaling-stroke"
              strokeWidth={1.5}
            />
          ) : null}
        </svg>
      );
    case "line":
    case "area":
    case "range-band":
    case "streamgraph":
      return (
        <svg
          viewBox="0 0 60 18"
          preserveAspectRatio="none"
          className="h-full w-full p-1"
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
    case "lollipop":
    case "category-bar":
    case "table":
    case "metric-list": {
      const widths = large
        ? [100, 84, 72, 60, 50, 42, 34, 26]
        : [100, 72, 50, 34];
      return (
        <svg
          viewBox={`0 0 100 ${widths.length * 7 - 3}`}
          preserveAspectRatio="none"
          className="h-full w-full p-1"
        >
          {widths.map((width, index) => (
            <rect
              key={width}
              y={index * 7}
              width={width}
              height={4}
              fill={stroke}
              opacity={0.6 - (index / widths.length) * 0.4}
            />
          ))}
        </svg>
      );
    }
    default:
      return (
        <div className="flex h-full items-center justify-center">
          <CanvasPresetGlyph preset={type} className="size-1/2" />
        </div>
      );
  }
}

/** Static footprint preview of a template: never queries data. */
export function TemplateThumbnail({
  template,
}: {
  readonly template: DashboardPreset;
}) {
  const cards = template.cards.flatMap(({ preset, size }) => {
    const card = getCardPreset(preset);
    return card ? [{ chart: card.chart, size: size ?? card.size }] : [];
  });
  const solved = solveLayout(
    cards.map(({ size }, index) => ({ cardId: String(index), size })),
    BASE_LAYOUT_COLUMNS,
  );
  return (
    <div
      className="grid w-full"
      style={{
        gridTemplateColumns: `repeat(${BASE_LAYOUT_COLUMNS}, minmax(0, 1fr))`,
        // Match DashboardGrid's square cells at the width of the preview.
        gridAutoRows: `calc((100cqw - ${(BASE_LAYOUT_COLUMNS - 1) * GAP_PX}px) / ${BASE_LAYOUT_COLUMNS})`,
        gap: GAP_PX,
      }}
      aria-hidden
    >
      {solved.placements.length === 0 ? (
        <div className="col-span-full row-span-4 flex items-center justify-center border border-dashed border-border text-muted-foreground">
          <RiAddLine className="size-5" />
        </div>
      ) : null}
      {solved.placements.map((placement) => {
        const card = cards[Number(placement.cardId)];
        return (
          <div
            key={placement.cardId}
            className={
              placement.rows === 2
                ? "min-h-0 overflow-hidden border border-chart-3/35 bg-chart-3/5 text-chart-3"
                : "min-h-0 overflow-hidden border border-border bg-card text-muted-foreground/70 group-hover:text-foreground/65 group-aria-checked:text-chart-3/80"
            }
            style={{
              gridColumn: `${placement.x + 1} / span ${placement.columns}`,
              gridRow: `${placement.y + 1} / span ${placement.rows}`,
            }}
          >
            {card ? (
              <Glyph type={card.chart} large={placement.rows === 2} />
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
