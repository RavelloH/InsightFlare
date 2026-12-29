import type {
  ChartExplainInput,
  ChartRowKind,
} from "@/lib/ai/chart-explanation";
import { addZonedInterval } from "@/lib/analytics/time-zone";

/** Longer trends are described by their summary only. */
const MAX_LISTED_VALUES = 130;

type Trend = NonNullable<ChartExplainInput["trend"]>;
type Row = ChartExplainInput["rows"][number];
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

/** Halves of a period always differ a little, which is not worth a finding. */
function halvesChange(current: number, previous: number): Fact {
  return previous > 0 && Math.abs(current - previous) / previous < 0.05
    ? { direction: "about the same" }
    : change(current, previous);
}

/** Control characters and line breaks never belong in a name. */
export function cleanName(value: string): string {
  return value
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function dateFormatter(timeZone: string, withTime: boolean) {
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
  let position = 0;
  return input.rows.map((row) => ({
    // A row without a real name takes no place in the ranking.
    ...(row.kind ? {} : { position: (position += 1) }),
    ...rowName(row),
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

const KIND_MEANING: Record<ChartRowKind, string> = {
  direct:
    "visits without a recorded source, such as typed addresses, bookmarks and apps; not a source",
  unknown: "visits for which this could not be determined; not a name",
  other: "all remaining names together; not one name",
};

function rowName(row: Row): Fact {
  return {
    name: cleanName(row.label),
    ...(row.kind ? { meaning: KIND_MEANING[row.kind] } : {}),
  };
}

/** "1.3 times" is easily told as "1.3 times more", so small gaps are a percentage. */
function gap(first: number, second: number): Fact {
  if (first < second * 1.05) return { gap: "nearly equal" };
  return first < second * 2
    ? { higherBy: percent(first - second, second) }
    : { timesAsMany: round(first / second, 1) };
}

/** The comparisons worth mentioning, so that the model need not search. */
function rowHighlights(input: ChartExplainInput): Fact[] {
  if (input.rows.length < 2) return [];
  return input.metrics.flatMap((metric, index) => {
    const cells = input.rows
      .map((row) => ({ row, ...row.values[index]! }))
      .filter((cell) => cell.text !== "—");
    if (cells.length < 2) return [];
    // "No source" or "unknown" can be the largest row but is never the best.
    const ranked = cells
      .filter((cell) => !cell.row.kind)
      .sort((left, right) => right.value - left.value);
    const [first, second] = ranked;
    const show = (cell: (typeof cells)[number]) => ({
      ...rowName(cell.row),
      value: cell.text ?? round(cell.value),
    });
    // Like the ranking, movements are about real names only.
    const moved = ranked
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
      values.reduce((result, value) => result + value, 0);
    const total = sum(cells.map((cell) => cell.value));
    const unnamed = cells.filter((cell) => cell.row.kind && cell.value > 0);
    // Two of four rows, three of more.
    const top = ranked.slice(0, ranked.length > 4 ? 3 : 2);
    return {
      metric: cleanName(metric.label),
      ...(first ? { highest: show(first) } : {}),
      ...(first && second && second.value > 0
        ? {
            highestComparedWithSecond: {
              second: show(second),
              ...gap(first.value, second.value),
            },
          }
        : {}),
      ...(unnamed.length > 0
        ? {
            withoutRealName: unnamed.map((cell) => ({
              ...show(cell),
              ...(metric.additive && !input.truncated
                ? { share: percent(cell.value, total) }
                : {}),
            })),
          }
        : {}),
      ...(metric.additive && !input.truncated && ranked.length > 3 && total > 0
        ? {
            topRowsTogether: {
              names: top.map((cell) => cleanName(cell.row.label)),
              share: percent(sum(top.map((cell) => cell.value)), total),
            },
          }
        : {}),
      // Without a comparison the total only repeats what the card shows.
      ...(metric.additive &&
      !input.truncated &&
      cells.every((cell) => cell.previous !== undefined)
        ? {
            allRowsTogether: {
              value: round(total),
              ...change(total, sum(cells.map((cell) => cell.previous ?? 0))),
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
    const describe = (point: (typeof points)[number]) => ({
      time: formatDate(point.at),
      value: round(at(point)),
    });
    const total = sum(points);
    const previous = trend.previousTotals?.[index];
    const average = sum(complete) / complete.length;
    const highest = complete.reduce((best, point) =>
      at(point) > at(best) ? point : best,
    );
    return {
      name: cleanName(metric.label),
      highest: {
        ...describe(highest),
        ...(at(highest) >= average * 1.5 && average > 0
          ? at(highest) < average * 2
            ? {
                higherThanAverageBy: percent(at(highest) - average, average),
              }
            : { timesTheAverage: round(at(highest) / average, 1) }
          : {}),
      },
      averagePerInterval: round(average, 1),
      ...(metric.additive
        ? {
            ...(previous === undefined || previous === null
              ? {}
              : {
                  comparedWithPreviousPeriod: {
                    value: round(total),
                    ...change(total, previous),
                  },
                }),
            ...(half > 0
              ? {
                  secondHalfComparedWithFirstHalf: halvesChange(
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
          unfinishedInterval: `${formatDate(last.at)} is still collecting data and is left out of highest, average and halves`,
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
