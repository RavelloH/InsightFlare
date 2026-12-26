import { memo } from "react";
import { AnalyticsTooltipTarget } from "@insightflare/product-ui/analytics-tooltip";

import { formatI18nTemplate } from "@/lib/i18n/template";
import type { HourWindow } from "@/lib/traffic-patterns/analysis";

import { hourLabel, type PatternFormats } from "./format";

export const heatColor = (share: number) =>
  share > 0
    ? `color-mix(in oklab, var(--primary) ${Math.round(10 + share * 90)}%, var(--muted))`
    : "var(--muted)";

export function HeatLegend({
  less,
  more,
}: {
  readonly less: string;
  readonly more: string;
}) {
  return (
    <div className="flex items-center gap-1 text-xs text-muted-foreground">
      <span className="mr-1">{less}</span>
      {[0, 0.25, 0.5, 0.75, 1].map((share) => (
        <span
          key={share}
          className="size-3"
          style={{ background: heatColor(share) }}
        />
      ))}
      <span className="ml-1">{more}</span>
    </div>
  );
}

const inWindow = (window: HourWindow | undefined, hour: number) =>
  !!window && (hour - window.start + 24) % 24 < window.hours;

/** 24 bars, one per hour; the busiest hours stand out. */
export const HourBars = memo(function HourBars({
  values,
  formats,
  cellLabel,
  name,
  busiest,
  quietest,
  className = "h-24",
}: {
  readonly values: readonly number[];
  readonly formats: PatternFormats;
  readonly cellLabel: string;
  /** What the values are of, for the tooltip. */
  readonly name: string;
  readonly busiest?: HourWindow;
  readonly quietest?: HourWindow;
  readonly className?: string;
}) {
  const max = Math.max(...values, 0);
  return (
    <div
      className={`grid grid-cols-24 items-end gap-px sm:gap-0.5 ${className}`}
    >
      {values.map((value, hour) => {
        const label = formatI18nTemplate(cellLabel, {
          day: name,
          hour: hourLabel(hour),
          value: formats.average(value),
        });
        return (
          <AnalyticsTooltipTarget
            key={hour}
            content={label}
            contentKey={`${name}-${hour}`}
            className="block h-full"
          >
            <span
              aria-label={label}
              role="img"
              className="flex h-full items-end"
            >
              <span
                className={
                  inWindow(busiest, hour)
                    ? "w-full bg-primary"
                    : inWindow(quietest, hour)
                      ? "w-full bg-muted-foreground/40"
                      : "w-full bg-primary/40"
                }
                style={{ height: `${max ? (value / max) * 100 : 0}%` }}
              />
            </span>
          </AnalyticsTooltipTarget>
        );
      })}
    </div>
  );
});

export function HourAxis() {
  return (
    <div className="grid grid-cols-24 gap-px sm:gap-0.5 text-xs text-muted-foreground">
      {Array.from({ length: 24 }, (_, hour) => (
        <span key={hour}>
          {hour % 3 === 0 ? String(hour).padStart(2, "0") : ""}
        </span>
      ))}
    </div>
  );
}

// A narrow screen drops the weekday totals to keep all 24 hours in view.
export const WEEK_COLUMNS =
  "grid grid-cols-[2.5rem_minmax(0,1fr)] gap-x-2 sm:grid-cols-[3rem_minmax(0,1fr)_8.5rem] sm:gap-x-3";

/** Mean per weekday and hour, with what each hour and weekday add up to. */
export const WeekPattern = memo(function WeekPattern({
  grid,
  hours,
  busiest,
  quietest,
  busiestSlot,
  formats,
  cellLabel,
  allDays,
}: {
  readonly grid: readonly number[];
  readonly hours: readonly number[];
  readonly busiest: HourWindow;
  readonly quietest: HourWindow;
  readonly busiestSlot: number;
  readonly formats: PatternFormats;
  readonly cellLabel: string;
  readonly allDays: string;
}) {
  const max = Math.max(...grid, 0);
  const weekdays = Array.from({ length: 7 }, (_, row) =>
    grid.slice(row * 24, row * 24 + 24).reduce((total, value) => total + value),
  );
  const busiestDay = Math.max(...weekdays, 0);
  return (
    <div>
      <div className="space-y-2">
        <div className={WEEK_COLUMNS}>
          <span />
          <HourBars
            values={hours}
            formats={formats}
            cellLabel={cellLabel}
            name={allDays}
            busiest={busiest}
            quietest={quietest}
            className="h-16"
          />
          <span className="hidden sm:block" />
        </div>
        {weekdays.map((total, row) => {
          const name = formats.weekday(row);
          return (
            <div key={row} className={`${WEEK_COLUMNS} !mt-0.5 items-center`}>
              <span className="text-xs text-muted-foreground">{name}</span>
              <div className="grid grid-cols-24 gap-px sm:gap-0.5">
                {Array.from({ length: 24 }, (_, hour) => {
                  const slot = row * 24 + hour;
                  const value = grid[slot]!;
                  const label = formatI18nTemplate(cellLabel, {
                    day: name,
                    hour: hourLabel(hour),
                    value: formats.average(value),
                  });
                  return (
                    <AnalyticsTooltipTarget
                      key={hour}
                      content={label}
                      contentKey={String(slot)}
                      className="block"
                    >
                      <span
                        aria-label={label}
                        role="img"
                        className={
                          slot === busiestSlot
                            ? "block h-7 outline-2 -outline-offset-2 outline-foreground"
                            : "block h-7 hover:outline-1 hover:outline-foreground"
                        }
                        style={{
                          background: heatColor(max ? value / max : 0),
                        }}
                      />
                    </AnalyticsTooltipTarget>
                  );
                })}
              </div>
              <span className="hidden items-center gap-2 text-xs tabular-nums sm:flex">
                <span className="h-2 w-12 shrink-0 bg-muted">
                  <span
                    className="block h-full bg-primary/60"
                    style={{
                      width: `${busiestDay ? (total / busiestDay) * 100 : 0}%`,
                    }}
                  />
                </span>
                {formats.average(total)}
              </span>
            </div>
          );
        })}
        <div className={WEEK_COLUMNS}>
          <span />
          <HourAxis />
          <span className="hidden sm:block" />
        </div>
      </div>
    </div>
  );
});
