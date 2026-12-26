import { MAX_CHART_VALUES, type NotificationChart } from "./chart";

export type NotificationTone = "neutral" | "positive" | "negative" | "warning";

/**
 * What is needed to draw a chart, and nothing else: heights in thousandths
 * instead of numbers, and no names. It is part of a public address.
 */
export interface NotificationChartShape {
  readonly kind: "bars" | "lines";
  readonly tone: NotificationTone;
  readonly values: readonly (number | null)[];
  readonly previous?: readonly (number | null)[];
  readonly level?: number;
  readonly marks?: readonly number[];
  readonly range?: readonly [number, number];
}

const FULL = 1000;
const TONES = ["neutral", "positive", "negative", "warning"] as const;
const COLORS: Record<NotificationTone, string> = {
  neutral: "#159a75",
  positive: "#159a75",
  negative: "#dc2626",
  warning: "#d97706",
};
/** In the middle between light and dark, as some mail apps change the paper. */
const QUIET = "#b9b9c0";
const LINE = "#8b8b93";

export function notificationChartShape(
  chart: NotificationChart,
  tone: NotificationTone,
): NotificationChartShape {
  const { kind, values, previous, level, marks, range, total } = chart;
  const known = [...values, ...(previous ?? []), level ?? null].filter(
    (value) => value !== null,
  );
  const bottom = total ? Math.min(...known) : 0;
  const size = Math.max(...known) - bottom || 1;
  const height = (value: number) =>
    Math.min(FULL, Math.max(0, Math.round(((value - bottom) / size) * FULL)));
  const heights = (of: readonly (number | null)[]) =>
    of.map((value) => (value === null ? null : height(value)));
  return {
    kind,
    tone,
    values: heights(values),
    ...(previous ? { previous: heights(previous) } : {}),
    ...(level === undefined ? {} : { level: height(level) }),
    ...(marks?.length ? { marks } : {}),
    ...(range ? { range } : {}),
  };
}

/** A list without names, to keep addresses short. */
export function encodeNotificationChart(shape: NotificationChartShape): string {
  return btoa(
    JSON.stringify([
      shape.kind === "lines" ? 1 : 0,
      TONES.indexOf(shape.tone),
      shape.values,
      shape.previous ?? 0,
      shape.level ?? -1,
      shape.marks ?? 0,
      shape.range ?? 0,
    ]),
  )
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

const isWithin = (value: unknown, limit: number): value is number =>
  Number.isInteger(value) && Number(value) >= 0 && Number(value) <= limit;

const isHeights = (
  value: unknown,
  length: number,
): value is (number | null)[] =>
  Array.isArray(value) &&
  value.length === length &&
  value.every((item) => item === null || isWithin(item, FULL));

const isPlaces = (value: unknown, length: number): value is number[] =>
  Array.isArray(value) &&
  value.length <= length &&
  value.every((at) => isWithin(at, length - 1));

/** Null for anything that this version cannot draw. */
export function decodeNotificationChart(
  data: string,
): NotificationChartShape | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(atob(data.replaceAll("-", "+").replaceAll("_", "/")));
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length !== 7) return null;
  const [lines, tone, values, previous, level, marks, range] =
    parsed as unknown[];
  const length = Array.isArray(values) ? values.length : 0;
  if (
    length < 2 ||
    length > MAX_CHART_VALUES ||
    !isWithin(lines, 1) ||
    !isWithin(tone, TONES.length - 1) ||
    !isHeights(values, length) ||
    !(previous === 0 || isHeights(previous, length)) ||
    !(level === -1 || isWithin(level, FULL)) ||
    !(marks === 0 || isPlaces(marks, length)) ||
    !(range === 0 || (isPlaces(range, length) && range.length === 2))
  )
    return null;
  return {
    kind: lines ? "lines" : "bars",
    tone: TONES[tone]!,
    values,
    ...(previous === 0 ? {} : { previous }),
    ...(level === -1 ? {} : { level }),
    ...(marks === 0 ? {} : { marks }),
    ...(range === 0 ? {} : { range: [range[0]!, range[1]!] as const }),
  };
}

export const CHART_WIDTH = 600;
export const CHART_HEIGHT = 120;
/** Room for half of the thickest line. */
const EDGE = 4;

const round = (value: number) => Math.round(value * 10) / 10;

type Point = readonly [x: number, y: number];
const path = (run: readonly Point[]) =>
  `M${run.map((point) => point.join(" ")).join("L")}`;
const stroke = (d: string, style: string) =>
  `<path d="${d}" fill="none" stroke-linejoin="round" ${style}/>`;
const DASHED = `stroke="${LINE}" stroke-width="1.5" stroke-dasharray="5 4"`;

/** Without any words: they stand next to the picture, for those without it. */
export function drawNotificationChart(shape: NotificationChartShape): string {
  const { values, previous, level, marks = [], range } = shape;
  const color = COLORS[shape.tone];
  const isLines = shape.kind === "lines";
  const slot = CHART_WIDTH / values.length;
  const x = (at: number) =>
    round(EDGE + (at * (CHART_WIDTH - 2 * EDGE)) / (values.length - 1));
  const y = (value: number) =>
    round(CHART_HEIGHT - EDGE - (value / FULL) * (CHART_HEIGHT - 2 * EDGE));
  const bottom = y(0);
  /** Unknown values leave a gap. */
  const runs = (heights: readonly (number | null)[]) => {
    const found: Point[][] = [[]];
    heights.forEach((value, at) => {
      if (value === null) found.push([]);
      else found.at(-1)!.push([x(at), y(value)]);
    });
    return found.filter((run) => run.length > 0);
  };

  const dot = ([left, top]: Point, size: number, fill: string) =>
    `<circle cx="${left}" cy="${top}" r="${size}" fill="${fill}"/>`;

  const parts: string[] = [];
  if (range) {
    const from = isLines ? x(range[0]) : range[0] * slot;
    const to = isLines ? x(range[1]) : (range[1] + 1) * slot;
    parts.push(
      `<rect x="${round(from)}" y="0" width="${round(to - from)}" height="${CHART_HEIGHT}" fill="${color}" fill-opacity="0.12"/>`,
    );
  }
  if (isLines) {
    for (const run of previous ? runs(previous) : [])
      parts.push(
        run.length > 1 ? stroke(path(run), DASHED) : dot(run[0]!, 2, LINE),
      );
    for (const run of runs(values)) {
      if (run.length === 1) {
        parts.push(dot(run[0]!, 3, color));
        continue;
      }
      parts.push(
        `<path d="${path(run)}L${run.at(-1)![0]} ${bottom}L${run[0]![0]} ${bottom}Z" fill="${color}" fill-opacity="0.12"/>`,
        stroke(path(run), `stroke="${color}" stroke-width="2.5"`),
      );
    }
    for (const at of marks) {
      const value = values[at];
      if (typeof value === "number")
        parts.push(dot([x(at), y(value)], 4, color));
    }
  } else {
    values.forEach((value, at) => {
      if (value === null) return;
      const top = y(value);
      // Without marks, a chart is not about some of its values.
      const isQuiet = marks.length === 0 ? range : !marks.includes(at);
      parts.push(
        `<rect x="${round((at + 0.1) * slot)}" y="${top}" width="${round(slot * 0.8)}" height="${round(bottom - top)}" fill="${isQuiet ? QUIET : color}"/>`,
      );
    });
  }
  if (level !== undefined)
    parts.push(stroke(`M0 ${y(level)}H${CHART_WIDTH}`, DASHED));
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${CHART_WIDTH}" height="${CHART_HEIGHT}" viewBox="0 0 ${CHART_WIDTH} ${CHART_HEIGHT}">${parts.join("")}</svg>`;
}
