import {
  type CSSProperties,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import type { DashboardLayout } from "@/lib/custom-dashboards/contract/config";
import {
  BASE_LAYOUT_COLUMNS,
  type LayoutColumnCount,
} from "@/lib/custom-dashboards/contract/sizes";
import {
  columnsForWidth,
  effectiveLayoutItems,
  type PlacedCard,
  solveLayout,
} from "@/lib/custom-dashboards/layout/solver";

const GAP_PX = 12;

/**
 * Square-cell dashboard grid. The column count follows the grid's own width;
 * placement comes from the shared solver and is rendered with explicit CSS
 * grid coordinates, so cards never reflow while their data loads.
 */
export function DashboardGrid({
  layout,
  renderCard,
  onColumnsChange,
}: {
  readonly layout: DashboardLayout;
  readonly renderCard: (placement: PlacedCard) => ReactNode;
  readonly onColumnsChange?: (columns: LayoutColumnCount) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [columns, setColumns] =
    useState<LayoutColumnCount>(BASE_LAYOUT_COLUMNS);

  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const update = (width: number) => {
      if (width > 0) setColumns(columnsForWidth(width));
    };
    update(element.getBoundingClientRect().width);
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry) update(entry.contentRect.width);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    onColumnsChange?.(columns);
  }, [columns, onColumnsChange]);

  const solved = useMemo(
    () => solveLayout(effectiveLayoutItems(layout, columns), columns),
    [layout, columns],
  );

  // Cells stay square: the row height is one column's width, computed from
  // the container width so it needs no JavaScript measurement.
  const style = {
    "--dashboard-columns": columns,
    "--dashboard-gap": `${GAP_PX}px`,
    gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
    gridAutoRows:
      "calc((100cqw - (var(--dashboard-columns) - 1) * var(--dashboard-gap)) / var(--dashboard-columns))",
    gap: "var(--dashboard-gap)",
  } as CSSProperties;

  return (
    <div ref={ref} className="@container w-full">
      <div
        className="grid w-full"
        style={style}
        data-dashboard-columns={columns}
      >
        {solved.placements.map((placement) => (
          <div
            key={placement.cardId}
            className="min-h-0 min-w-0"
            style={{
              gridColumn: `${placement.x + 1} / span ${placement.columns}`,
              gridRow: `${placement.y + 1} / span ${placement.rows}`,
            }}
            data-card-id={placement.cardId}
            data-card-size={placement.size}
          >
            {renderCard(placement)}
          </div>
        ))}
      </div>
    </div>
  );
}
