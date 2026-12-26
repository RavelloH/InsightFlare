import { memo, useEffect, useRef } from "react";
import { AnalyticsTooltipTarget } from "@insightflare/product-ui/analytics-tooltip";

import { formatI18nTemplate } from "@/lib/i18n/template";
import {
  type DayValues,
  quantile,
  weekdayOf,
} from "@/lib/traffic-patterns/analysis";

import type { PatternFormats } from "./format";
import { heatColor } from "./heatmap";

/** A year of days, a column per week. */
export const DailyCalendar = memo(function DailyCalendar({
  series,
  today,
  selected,
  onSelect,
  formats,
  cellLabel,
}: {
  readonly series: readonly DayValues[];
  readonly today: number;
  readonly selected: number | null;
  readonly onSelect: (day: number) => void;
  readonly formats: PatternFormats;
  readonly cellLabel: string;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = scroller.current;
    if (element) element.scrollLeft = element.scrollWidth;
  }, [series.length]);
  // Shades by rank, so that one burst does not wash out every other day.
  const active = series.flatMap((day) => (day.total ? [day.total] : []));
  const steps = [0.25, 0.5, 0.75].map((q) => quantile(active, q));
  const shade = (total: number) =>
    total ? (steps.filter((step) => total > step).length + 1) / 4 : 0;

  // A full year even for a new site, so that the columns keep their size.
  const last = series.at(-1)?.day ?? today;
  const lastMonday = last - weekdayOf(last);
  const start = lastMonday - 52 * 7;
  const totals = new Map(series.map((day) => [day.day, day.total]));
  const weeks = Array.from({ length: 53 }, (_, week) => start + week * 7);
  const columns = { gridTemplateColumns: "repeat(53, minmax(0, 1fr))" };
  return (
    <div ref={scroller} className="overflow-x-auto">
      <div className="grid min-w-[760px] grid-cols-[2.5rem_minmax(0,1fr)] gap-x-2 gap-y-1">
        <span />
        <div className="grid gap-[3px] text-xs" style={columns}>
          {weeks.map((monday) => {
            const sunday = monday + 6;
            // Named over the week that holds the first of the month.
            const first = new Date(sunday * 86_400_000).getUTCDate() <= 7;
            return (
              <span
                key={monday}
                className="h-4 whitespace-nowrap text-muted-foreground"
              >
                {first ? formats.month(sunday) : ""}
              </span>
            );
          })}
        </div>
        <div className="grid grid-rows-7 gap-[3px] text-xs text-muted-foreground">
          {Array.from({ length: 7 }, (_, row) => (
            <span key={row} className="flex items-center leading-none">
              {row % 2 === 0 ? formats.weekday(row) : ""}
            </span>
          ))}
        </div>
        <div
          className="grid grid-flow-col grid-rows-7 gap-[3px]"
          style={columns}
        >
          {weeks.flatMap((monday) =>
            Array.from({ length: 7 }, (_, row) => {
              const day = monday + row;
              const total = totals.get(day);
              if (total === undefined)
                return (
                  <span
                    key={day}
                    className={
                      day > last ? "aspect-square" : "aspect-square bg-muted/40"
                    }
                  />
                );
              const label = formatI18nTemplate(cellLabel, {
                day: formats.day(day),
                value: formats.count(total),
              });
              return (
                <AnalyticsTooltipTarget
                  key={day}
                  content={label}
                  contentKey={String(day)}
                  className="block aspect-square"
                >
                  <button
                    type="button"
                    className="block size-full cursor-pointer outline-foreground hover:outline-1 aria-pressed:outline-2"
                    style={{ background: heatColor(shade(total)) }}
                    aria-label={label}
                    aria-pressed={selected === day}
                    onClick={() => onSelect(day)}
                  />
                </AnalyticsTooltipTarget>
              );
            }),
          )}
        </div>
      </div>
    </div>
  );
});
