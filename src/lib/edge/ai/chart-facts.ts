import type { ChartExplainInput } from "@/lib/ai/chart-explanation";
import { addZonedInterval } from "@/lib/analytics/time-zone";

/** Longer trends are described by their summary only. */
const MAX_LISTED_VALUES = 130;

type Trend = NonNullable<ChartExplainInput["trend"]>;
type Fact = Record<string, unknown>;

function round(value: number, digits = 2): number {
  return Number(value.toFixed(digits));
}

function percent(part: number, whole: number): string | undefined {
  return whole > 0 ? `${round((part / whole) * 100, 1)}%` : undefined;
}

function change(
  current: number,
  previous: number,
  previousText?: string,
): Fact {
  // Not rounded: a share of 0.104 after 0.1 did go up. Sums of fractions can
  // still differ by a tiny amount that is no change.
  const exact = current - previous;
  const difference = Math.abs(exact) < 1e-9 ? 0 : exact;
  return {
    previous: previousText ?? round(previous),
    direction: difference > 0 ? "up" : difference < 0 ? "down" : "unchanged",
    // Unsigned, so that nobody writes "fell by -5%".
    // Raw money and durations are in another unit than the shown text.
    ...(previousText === undefined
      ? { changeAmount: round(Math.abs(difference)) }
      : {}),
    changePercent: percent(Math.abs(difference), previous),
  };
}

/** Control characters and line breaks never belong in a name. */
function cleanName(value: string): string {
  return value
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function dateFormatter(timeZone: string, withTime: boolean) {
  const format = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    ...(withTime
      ? { hour: "2-digit", minute: "2-digit", hourCycle: "h23" as const }
      : {}),
  });
  return (at: number) => {
    const parts = Object.fromEntries(
      format.formatToParts(at).map(({ type, value }) => [type, value]),
    );
    const day = `${parts.year}-${parts.month}-${parts.day}`;
    return withTime ? `${day} ${parts.hour}:${parts.minute}` : day;
  };
}

function rowFacts(input: ChartExplainInput): Fact[] {
  const totals = input.metrics.map((metric, index) =>
    metric.additive && !input.truncated
      ? input.rows.reduce((sum, row) => sum + row.values[index]!.value, 0)
      : null,
  );
  return input.rows.map((row, position) => ({
    position: position + 1,
    name: cleanName(row.label),
    ...Object.fromEntries(
      row.values.map((cell, index) => {
        const total = totals[index];
        return [
          cleanName(input.metrics[index]!.label),
          {
            value: cell.text ?? round(cell.value),
            ...(total ? { share: percent(cell.value, total) } : {}),
            ...(cell.previous === undefined
              ? {}
              : change(cell.value, cell.previous, cell.previousText)),
          },
        ];
      }),
    ),
  }));
}

/** The comparisons worth mentioning, so that the model need not search. */
function rowHighlights(input: ChartExplainInput): Fact[] {
  if (input.rows.length < 2) return [];
  return input.metrics.flatMap((metric, index) => {
    const cells = input.rows
      .map((row) => ({ name: cleanName(row.label), ...row.values[index]! }))
      .filter((cell) => cell.text !== "—");
    if (cells.length < 2) return [];
    const ranked = [...cells].sort((left, right) => right.value - left.value);
    const [first, second] = ranked as [
      (typeof cells)[number],
      (typeof cells)[number],
    ];
    const last = ranked.at(-1)!;
    const show = (cell: (typeof cells)[number]) => ({
      name: cell.name,
      value: cell.text ?? round(cell.value),
    });
    const moved = cells
      .flatMap((cell) =>
        cell.previous === undefined
          ? []
          : [{ cell, by: cell.value - cell.previous, previous: cell.previous }],
      )
      .sort((left, right) => right.by - left.by);
    const describeMove = (move: (typeof moved)[number]) => ({
      ...show(move.cell),
      ...change(move.cell.value, move.previous, move.cell.previousText),
    });
    const up = moved[0];
    const down = moved.at(-1);
    const sum = (values: readonly number[]) =>
      values.reduce((total, value) => total + value, 0);
    return {
      metric: cleanName(metric.label),
      highest: show(first),
      ...(input.truncated ? {} : { lowest: show(last) }),
      ...(second.value > 0 && first.value > second.value
        ? {
            highestComparedWithSecond: {
              second: second.name,
              multiple: round(first.value / second.value, 1),
            },
          }
        : {}),
      ...(metric.additive && !input.truncated
        ? {
            allRowsTogether: {
              value: round(sum(cells.map((cell) => cell.value))),
              ...(moved.length === cells.length
                ? change(
                    sum(cells.map((cell) => cell.value)),
                    sum(moved.map((move) => move.previous)),
                  )
                : {}),
            },
          }
        : {}),
      ...(up && up.by > 0 ? { largestIncrease: describeMove(up) } : {}),
      ...(down && down.by < 0 ? { largestDecrease: describeMove(down) } : {}),
    };
  });
}

function trendFacts(
  input: ChartExplainInput,
  trend: Trend,
  formatDate: (at: number) => string,
  end: number,
): Fact {
  const sorted = [...trend.points].sort((left, right) => left.at - right.at);
  // A period may reach into the future, where every value is still zero.
  const started = sorted.filter((point) => point.at <= end);
  const points = started.length > 0 ? started : sorted;
  const last = points.at(-1)!;
  // A bucket still being filled is not a drop.
  const unfinished =
    points.length > 1 &&
    addZonedInterval(last.at, trend.interval, input.timeZone) > end + 1;
  const complete = unfinished ? points.slice(0, -1) : points;
  const half = Math.floor(complete.length / 2);
  const series = trend.series.map((metric, index) => {
    const at = (point: (typeof points)[number]) => point.values[index]!;
    const sum = (list: typeof points) =>
      list.reduce((total, point) => total + at(point), 0);
    const pick = (better: (value: number, best: number) => boolean) =>
      complete.reduce((best, point) =>
        better(at(point), at(best)) ? point : best,
      );
    const describe = (point: (typeof points)[number]) => ({
      time: formatDate(point.at),
      value: round(at(point)),
    });
    const total = sum(points);
    const previous = trend.previousTotals?.[index];
    return {
      name: cleanName(metric.label),
      highest: describe(pick((value, best) => value > best)),
      lowest: describe(pick((value, best) => value < best)),
      averagePerInterval: round(sum(complete) / complete.length, 1),
      ...(metric.additive
        ? {
            total: round(total),
            ...(previous === undefined || previous === null
              ? {}
              : { comparedWithPreviousPeriod: change(total, previous) }),
            ...(half > 0
              ? {
                  secondHalfComparedWithFirstHalf: change(
                    sum(complete.slice(-half)),
                    sum(complete.slice(0, half)),
                  ),
                }
              : {}),
          }
        : { note: "Unique per interval, so intervals cannot be added up." }),
    };
  });
  return {
    interval: trend.interval,
    ...(unfinished
      ? {
          unfinishedInterval: `${formatDate(last.at)} is still collecting data and is left out of highest, lowest, average and halves`,
        }
      : {}),
    series,
    ...(points.length * trend.series.length <= MAX_LISTED_VALUES
      ? {
          pointColumns: [
            "time",
            ...trend.series.map((metric) => cleanName(metric.label)),
          ],
          points: points.map((point) =>
            [
              formatDate(point.at),
              ...point.values.map((value) => round(value)),
            ].join(" | "),
          ),
        }
      : {}),
  };
}

/**
 * Everything the model may quote. Shares, changes, ranks and dates are worked
 * out here because small models get arithmetic and calendars wrong.
 * Throws RangeError for an unknown time zone.
 */
export function buildChartFacts(
  input: ChartExplainInput,
  now = Date.now(),
): string {
  const end = Math.max(input.period.from, Math.min(input.period.to, now));
  const day = dateFormatter(input.timeZone, false);
  const withTime =
    input.trend?.interval === "hour" || input.trend?.interval === "minute";
  const range = ({ from, to }: ChartExplainInput["period"]) => ({
    from: day(from),
    to: day(to),
  });
  return JSON.stringify({
    chart: cleanName(input.title),
    period: range({ from: input.period.from, to: end }),
    ...(input.comparison ? { previousPeriod: range(input.comparison) } : {}),
    ...(input.filtered
      ? { note: "Filters are active: this is only part of the traffic." }
      : {}),
    ...(input.rows.length > 0
      ? {
          ...(input.dimension ? { rowsAre: cleanName(input.dimension) } : {}),
          moreRowsNotShown: input.truncated,
          highlights: rowHighlights(input),
          rows: rowFacts(input),
        }
      : {}),
    ...(input.trend
      ? {
          trend: trendFacts(
            input,
            input.trend,
            dateFormatter(input.timeZone, withTime),
            end,
          ),
        }
      : {}),
  });
}
