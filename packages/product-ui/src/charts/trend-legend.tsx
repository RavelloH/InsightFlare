import type { ReactNode } from "react";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Skeleton } from "@insightflare/ui/skeleton";
import { RiSearchLine } from "@remixicon/react";

import { cn } from "../utils/cn";

export interface TrendLegendItem {
  readonly key: string;
  readonly label: string;
  readonly color: string;
  readonly value: string;
  readonly onSelect?: () => void;
}

/**
 * Legend below a trend chart. Its values are totals of the range, or those of
 * the bucket under the pointer.
 */
export function TrendLegend({
  items,
  hoveredTimestampMs,
  cumulativeLabel,
  dateFormatter,
  loading = false,
  aside,
}: {
  readonly items: readonly TrendLegendItem[];
  readonly hoveredTimestampMs: number | null;
  readonly cumulativeLabel: string;
  readonly dateFormatter: Intl.DateTimeFormat;
  readonly loading?: boolean;
  readonly aside?: ReactNode;
}) {
  const showSkeleton = loading && items.length === 0;
  return (
    <div className="flex flex-col gap-4 border-t border-border/40 pt-4">
      <div className="flex items-center justify-between text-xs">
        <span className="font-medium text-muted-foreground">
          <AutoTransition>
            {hoveredTimestampMs !== null ? (
              <span
                key={`trend-hovered-${hoveredTimestampMs}`}
                className="inline-flex items-center gap-1.5 font-medium text-primary"
              >
                <span className="relative flex h-2 w-2">
                  <span className="absolute inline-flex h-full w-full animate-ping rounded-none bg-primary/60 opacity-75" />
                  <span className="relative inline-flex h-2 w-2 rounded-none bg-primary" />
                </span>
                {dateFormatter.format(new Date(hoveredTimestampMs))}
              </span>
            ) : (
              <span key="trend-cumulative">{cumulativeLabel}</span>
            )}
          </AutoTransition>
        </span>
        {aside}
      </div>

      <AutoTransition
        initial={false}
        className="grid grid-cols-1 gap-x-6 gap-y-0.5 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5"
        aria-busy={loading}
        transitionKey={showSkeleton ? "loading" : "ready"}
        duration={0.2}
        presenceMode="wait"
      >
        {showSkeleton
          ? Array.from({ length: 5 }, (_, index) => (
              <div
                key={`trend-legend-skeleton-${index}`}
                className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 px-2.5 py-1"
                aria-hidden="true"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <Skeleton className="size-2.5 shrink-0" />
                  <Skeleton className="h-4 w-20" />
                </div>
                <Skeleton className="h-4 w-12" />
              </div>
            ))
          : items.map((item) => (
              <button
                key={item.key}
                type="button"
                disabled={!item.onSelect}
                onClick={item.onSelect}
                className={cn(
                  "group/trend-item grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 rounded-none border-0 bg-transparent px-2.5 py-1 text-left transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring/60",
                  item.onSelect
                    ? "cursor-pointer hover:bg-accent/40"
                    : "cursor-default text-muted-foreground",
                )}
              >
                <div className="flex min-w-0 items-center gap-2">
                  <span
                    className="size-2.5 shrink-0 rounded-none"
                    style={{ backgroundColor: item.color }}
                  />
                  <span className="truncate text-xs font-medium text-foreground">
                    {item.label}
                  </span>
                  {item.onSelect ? (
                    <RiSearchLine className="size-[1.2em] shrink-0 text-muted-foreground opacity-0 transition-opacity duration-150 group-hover/trend-item:opacity-100 group-focus-visible/trend-item:opacity-100" />
                  ) : null}
                </div>
                <AutoTransition>
                  <span
                    key={`${item.key}/${item.value}`}
                    className="font-mono text-xs font-semibold tabular-nums text-foreground"
                  >
                    {item.value}
                  </span>
                </AutoTransition>
              </button>
            ))}
      </AutoTransition>
    </div>
  );
}
