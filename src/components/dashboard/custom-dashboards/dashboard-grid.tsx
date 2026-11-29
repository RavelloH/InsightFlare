import {
  type CSSProperties,
  type ReactNode,
  type RefObject,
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

import { CardReadVisibilityProvider } from "./read-transport";

const GAP_PX = 12;
const MOVE_DURATION_MS = 220;

/**
 * FLIP: when cards change place (reorder, resize, add, remove), each moved
 * card glides from its previous box instead of jumping. Pure visual; it
 * never re-renders cards or touches data reads.
 */
function useCardMoveAnimation(
  container: RefObject<HTMLDivElement | null>,
  layoutKey: string,
  columns: LayoutColumnCount,
) {
  // Offsets within the grid: content above it (e.g. the edit toolbar) may
  // move the whole grid without any card changing place.
  const previous = useRef(new Map<string, { left: number; top: number }>());
  const previousColumns = useRef(columns);
  useLayoutEffect(() => {
    const root = container.current;
    if (!root) return;
    // A breakpoint change reflows everything: record, never sweep.
    const reflow = previousColumns.current !== columns;
    previousColumns.current = columns;
    const reduced =
      reflow ||
      (typeof window.matchMedia === "function" &&
        window.matchMedia("(prefers-reduced-motion: reduce)").matches);
    const origin = root.getBoundingClientRect();
    const next = new Map<string, { left: number; top: number }>();
    for (const element of Array.from(
      root.querySelectorAll<HTMLElement>("[data-card-id]"),
    )) {
      const id = element.dataset.cardId;
      if (!id) continue;
      const box = element.getBoundingClientRect();
      const rect = { left: box.left - origin.left, top: box.top - origin.top };
      next.set(id, rect);
      const before = previous.current.get(id);
      if (reduced || !before || typeof element.animate !== "function") continue;
      const dx = before.left - rect.left;
      const dy = before.top - rect.top;
      if (Math.abs(dx) < 1 && Math.abs(dy) < 1) continue;
      element.animate(
        [
          { transform: `translate(${dx}px, ${dy}px)` },
          { transform: "translate(0, 0)" },
        ],
        { duration: MOVE_DURATION_MS, easing: "cubic-bezier(0.2, 0, 0, 1)" },
      );
    }
    previous.current = next;
  }, [columns, container, layoutKey]);
}
const PREFETCH_MARGIN = "240px 0px";

/** A single observer per grid, not per card. Visited cards stay mounted so
 * scrolling does not recreate charts; distant cards stop active reads. */
function useGridReadVisibility() {
  const [near, setNear] = useState<ReadonlySet<string> | null>(null);
  const [foreground, setForeground] = useState(true);
  const observer = useRef<IntersectionObserver | null>(null);
  const elements = useRef(new Map<string, HTMLDivElement>());
  const refs = useRef(new Map<string, (node: HTMLDivElement | null) => void>());
  useEffect(() => {
    const syncVisibility = () => setForeground(!document.hidden);
    syncVisibility();
    document.addEventListener("visibilitychange", syncVisibility);
    if (typeof IntersectionObserver !== "undefined") {
      observer.current = new IntersectionObserver(
        (entries) => {
          setNear((previous) => {
            const next = new Set(previous ?? []);
            let changed = previous === null;
            for (const entry of entries) {
              const id = (entry.target as HTMLElement).dataset.cardId;
              if (!id || elements.current.get(id) !== entry.target) continue;
              if (entry.isIntersecting && !next.has(id)) {
                next.add(id);
                changed = true;
              } else if (!entry.isIntersecting && next.delete(id)) {
                changed = true;
              }
            }
            return changed ? next : previous;
          });
        },
        { rootMargin: PREFETCH_MARGIN },
      );
      for (const node of elements.current.values())
        observer.current.observe(node);
    }
    return () => {
      document.removeEventListener("visibilitychange", syncVisibility);
      observer.current?.disconnect();
      observer.current = null;
    };
  }, []);
  const refFor = (id: string) => {
    let callback = refs.current.get(id);
    if (!callback) {
      callback = (node) => {
        const previous = elements.current.get(id);
        if (previous) observer.current?.unobserve(previous);
        if (node) {
          elements.current.set(id, node);
          observer.current?.observe(node);
        } else {
          elements.current.delete(id);
        }
      };
      refs.current.set(id, callback);
    }
    return callback;
  };
  // React StrictMode can detach and reattach a ref in one commit.
  // Prune only after the commit, and never replace a still-mounted callback.
  useEffect(() => {
    for (const id of refs.current.keys())
      if (!elements.current.has(id)) refs.current.delete(id);
  });
  return { near, foreground, refFor };
}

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
  const { near, foreground, refFor } = useGridReadVisibility();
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
  const placementKey = useMemo(
    () =>
      solved.placements
        .map((item) => `${item.cardId}:${item.x}:${item.y}:${item.size}`)
        .join(","),
    [solved],
  );
  const gridRef = useRef<HTMLDivElement>(null);
  useCardMoveAnimation(gridRef, placementKey, columns);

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
        ref={gridRef}
        className="grid w-full"
        style={style}
        data-dashboard-columns={columns}
      >
        {solved.placements.map((placement) => (
          <div
            key={placement.cardId}
            ref={refFor(placement.cardId)}
            className="min-h-0 min-w-0"
            style={{
              gridColumn: `${placement.x + 1} / span ${placement.columns}`,
              gridRow: `${placement.y + 1} / span ${placement.rows}`,
            }}
            data-card-id={placement.cardId}
            data-card-size={placement.size}
          >
            <CardReadVisibilityProvider
              active={
                foreground &&
                (near
                  ? near.has(placement.cardId)
                  : placement.y < 2 ||
                    typeof IntersectionObserver === "undefined")
              }
            >
              {renderCard(placement)}
            </CardReadVisibilityProvider>
          </div>
        ))}
      </div>
    </div>
  );
}
