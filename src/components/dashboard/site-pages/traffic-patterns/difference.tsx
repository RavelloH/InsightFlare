import { memo } from "react";
import { AnalyticsTooltipTarget } from "@insightflare/product-ui/analytics-tooltip";

import { formatI18nTemplate } from "@/lib/i18n/template";

import { hourLabel, type PatternFormats } from "./format";
import { HourAxis, WEEK_COLUMNS } from "./heatmap";

const MORE = "var(--primary)";
const LESS = "var(--color-data-comparison)";

const color = (share: number) =>
  share
    ? `color-mix(in oklab, ${share > 0 ? MORE : LESS} ${Math.round(10 + Math.abs(share) * 90)}%, var(--muted))`
    : "var(--muted)";

export function DifferenceLegend({
  less,
  more,
}: {
  readonly less: string;
  readonly more: string;
}) {
  return (
    <div className="flex items-center gap-1 text-xs text-muted-foreground">
      <span className="mr-1">{less}</span>
      {[-1, -0.5, 0, 0.5, 1].map((share) => (
        <span
          key={share}
          className="size-3"
          style={{ background: color(share) }}
        />
      ))}
      <span className="ml-1">{more}</span>
    </div>
  );
}

interface Pair {
  readonly grid: readonly number[];
  readonly hours: readonly number[];
}

/**
 * This period minus the other one, both as means per hour. Without `weekly`
 * only the hours of the day are compared, as single slots would be noise.
 */
export const DifferencePattern = memo(function DifferencePattern({
  current,
  reference,
  weekly,
  formats,
  cellLabel,
  referenceLabel,
  allDays,
}: {
  readonly current: Pair;
  readonly reference: Pair;
  readonly weekly: boolean;
  readonly formats: PatternFormats;
  /** With `{day}`, `{hour}`, `{change}`, `{now}`, `{label}` and `{before}`. */
  readonly cellLabel: string;
  readonly referenceLabel: string;
  readonly allDays: string;
}) {
  const signed = (value: number) =>
    `${value > 0 ? "+" : ""}${formats.average(value)}`;
  const describe = (day: string, hour: number, now: number, before: number) =>
    formatI18nTemplate(cellLabel, {
      day,
      hour: hourLabel(hour),
      change: signed(now - before),
      now: formats.average(now),
      before: formats.average(before),
      label: referenceLabel,
    });
  const hours = current.hours.map((value, hour) => ({
    hour,
    value: value - reference.hours[hour]!,
  }));
  const tallest = Math.max(...hours.map((item) => Math.abs(item.value)), 0);
  const cells = current.grid.map(
    (value, slot) => value - reference.grid[slot]!,
  );
  const widest = Math.max(...cells.map(Math.abs), 0);
  const weekdays = Array.from({ length: 7 }, (_, row) =>
    cells
      .slice(row * 24, row * 24 + 24)
      .reduce((total, value) => total + value),
  );

  const bars = (
    <div
      className={`grid grid-cols-24 gap-px sm:gap-0.5 ${weekly ? "h-20" : "h-48"}`}
    >
      {hours.map(({ hour, value }) => {
        const label = describe(
          allDays,
          hour,
          current.hours[hour]!,
          reference.hours[hour]!,
        );
        const height = `${tallest ? (Math.abs(value) / tallest) * 100 : 0}%`;
        return (
          <AnalyticsTooltipTarget
            key={hour}
            content={label}
            contentKey={`difference-${hour}`}
            className="block h-full"
          >
            <span
              aria-label={label}
              role="img"
              className="grid h-full grid-rows-2"
            >
              <span className="flex items-end border-b">
                {value > 0 ? (
                  <span className="w-full bg-primary" style={{ height }} />
                ) : null}
              </span>
              <span className="flex items-start">
                {value < 0 ? (
                  <span
                    className="w-full bg-data-comparison"
                    style={{ height }}
                  />
                ) : null}
              </span>
            </span>
          </AnalyticsTooltipTarget>
        );
      })}
    </div>
  );

  if (!weekly) {
    return (
      <div className="space-y-2">
        {bars}
        <HourAxis />
      </div>
    );
  }
  return (
    <div className="space-y-2">
      <div className={WEEK_COLUMNS}>
        <span />
        {bars}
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
                const label = describe(
                  name,
                  hour,
                  current.grid[slot]!,
                  reference.grid[slot]!,
                );
                return (
                  <AnalyticsTooltipTarget
                    key={hour}
                    content={label}
                    contentKey={`difference-slot-${slot}`}
                    className="block"
                  >
                    <span
                      aria-label={label}
                      role="img"
                      className="block h-7 hover:outline-1 hover:outline-foreground"
                      style={{
                        background: color(widest ? cells[slot]! / widest : 0),
                      }}
                    />
                  </AnalyticsTooltipTarget>
                );
              })}
            </div>
            <span className="hidden text-right text-xs tabular-nums sm:block">
              {signed(total)}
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
  );
});
