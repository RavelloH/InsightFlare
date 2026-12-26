import type { NotificationChart } from "./chart";

const HOUR = 3600;
const DAY = 24 * HOUR;

/** Up and down as traffic goes, but the same every time. */
const wave = (index: number, usual: number) =>
  Math.round(
    usual * (1 + 0.14 * Math.sin(index * 1.7) + 0.08 * Math.cos(index * 0.9)),
  );
const series = (count: number, usual: number, seed = 0) =>
  Array.from({ length: count }, (_, index) => wave(index + seed, usual));
const HOURS_OF_DAY = [
  22, 14, 10, 8, 9, 14, 26, 44, 66, 82, 90, 86, 78, 84, 92, 94, 88, 80, 76, 82,
  86, 74, 54, 34,
];
const timesFrom = (start: number, count: number, width: number) =>
  Array.from({ length: count }, (_, index) => start + index * width);

const REPORTS = {
  daily: { days: 1, interval: "hour", count: 24, width: HOUR },
  weekly: { days: 7, interval: "day", count: 7, width: DAY },
  monthly: { days: 30, interval: "day", count: 30, width: DAY },
} as const;

/** A report about the days before a time, and those before them. */
export function sampleReport(
  reportType: keyof typeof REPORTS,
  before: number,
  visitors: number,
): { reportType: string; range: object; chart: NotificationChart } {
  const { days, interval, count, width } = REPORTS[reportType];
  const to = Math.floor(before / DAY) * DAY;
  const from = to - days * DAY;
  const course = (scale: number, seed: number) =>
    interval === "hour"
      ? HOURS_OF_DAY.map((height, index) =>
          Math.round((wave(index + seed, height) * visitors * scale) / 900),
        )
      : series(count, (visitors * scale * 1.2) / count, seed);
  const date = (time: number) => new Date(time * 1000).toISOString();
  return {
    reportType,
    range: {
      from,
      to,
      label:
        reportType === "daily"
          ? date(from).slice(0, 10)
          : reportType === "weekly"
            ? `${date(from).slice(0, 10)} to ${date(to - 1).slice(0, 10)}`
            : date(from).slice(0, 7),
    },
    chart: {
      kind: "lines",
      metric: "visitors",
      interval,
      timeZone: "UTC",
      times: timesFrom(from, count, width),
      values: course(1, 0),
      previous: course(0.86, 3),
    },
  };
}

/** The windows of a rule up to the one that made it send a message. */
export function sampleWindows(input: {
  readonly metric: string;
  readonly now: number;
  readonly hours: number;
  readonly usual: number;
  readonly current: number;
  /** The threshold of the rule, if it has one. */
  readonly level?: number;
}): NotificationChart {
  const { metric, now, hours, usual, current, level } = input;
  const count = hours === 1 ? 24 : 14;
  const end = Math.floor(now / HOUR) * HOUR;
  const width = hours * HOUR;
  return {
    kind: "bars",
    metric,
    interval: hours < 24 ? "hour" : "day",
    times: timesFrom(end - count * width, count, width),
    values: [...series(count - 1, usual), current],
    ...(level === undefined ? {} : { level }),
    marks: [count - 1],
  };
}

/** The last day and the one before, hour by hour. */
export function sampleComparison(input: {
  readonly metric: string;
  readonly now: number;
  readonly current: number;
  readonly previous: number;
}): NotificationChart {
  const start = Math.floor(input.now / HOUR) * HOUR - DAY;
  const course = (total: number, seed: number) =>
    HOURS_OF_DAY.map((height, index) =>
      Math.round((wave(index + seed, height) * total) / 1100),
    );
  return {
    kind: "lines",
    metric: input.metric,
    interval: "hour",
    times: timesFrom(start, 24, HOUR),
    values: course(input.current, 0),
    previous: course(input.previous, 5),
  };
}

export function sampleTotal(input: {
  readonly metric: string;
  readonly now: number;
  readonly value: number;
  readonly bucket: number;
}): NotificationChart {
  const { metric, now, value, bucket } = input;
  const daily = series(30, value / 140);
  // Counted back from what had been reached in the end.
  const values = daily
    .reduceRight<number[]>(
      (totals, day) => [totals[0]! - day, ...totals],
      [value],
    )
    .slice(1);
  return {
    kind: "lines",
    metric,
    interval: "day",
    times: timesFrom(Math.floor(now / HOUR) * HOUR - 29 * DAY, 30, DAY),
    values,
    level: bucket,
    marks: [values.findIndex((total) => total >= bucket)],
    total: true,
  };
}

export function sampleSilence(
  now: number,
  lastSeenAt: number,
): NotificationChart {
  const start = Math.floor(now / HOUR) * HOUR - 48 * HOUR;
  const times = timesFrom(start, 48, HOUR);
  const values = times.map((time, index) =>
    time < lastSeenAt ? wave(index, HOURS_OF_DAY[index % 24]!) : 0,
  );
  const from = times.filter((time) => time < lastSeenAt).length;
  return {
    kind: "bars",
    metric: "views",
    interval: "hour",
    times,
    values,
    ...(from < values.length ? { range: [from, values.length - 1] } : {}),
  };
}

/** The days up to a change that lasts until the last of them. */
export function sampleInsightSeries(input: {
  readonly startDay: number;
  readonly lastDay: number;
  readonly value: number;
  readonly expected: number;
}) {
  const { startDay, lastDay, value, expected } = input;
  const first = lastDay - 29;
  return {
    first,
    values: series(30, expected).map((usual, index) =>
      first + index >= startDay ? wave(index, value) : usual,
    ),
  };
}

/** For messages that only test whether they arrive. */
export function sampleTestChart(now: number): NotificationChart {
  const { chart } = sampleReport("monthly", now, 6200);
  return chart;
}
