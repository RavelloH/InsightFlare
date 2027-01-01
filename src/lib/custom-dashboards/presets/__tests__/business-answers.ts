import type { DatabaseSync } from "node:sqlite";

import { expect } from "vitest";

import type { DatasetInterval, TypedDataset } from "@/lib/analytics/dataset";

import { REPORT } from "./real-data";

const dayMs = 86_400_000;
type Cell = string | number | null;
type Row = readonly Cell[];
type Answer = {
  readonly fields: readonly string[];
  readonly rows: readonly Row[];
};

export function expectDataset(
  dataset: TypedDataset | undefined,
  { fields, rows }: Answer,
) {
  if (!dataset) throw new Error("Expected dataset for " + fields.join(", "));
  expect(dataset.columns.map(({ id }) => id)).toEqual(fields);
  const actual = dataset.rows.map(({ values }) =>
    fields.map((field, index) => {
      const cell = values[field];
      if (!cell) throw new Error("Missing field " + field);
      if (cell.kind !== "value") return null;
      return dataset.columns[index]?.role === "measure"
        ? Number(cell.value)
        : cell.value;
    }),
  );
  expect(actual).toHaveLength(rows.length);
  const projected = rows.map((row) =>
    row.map((cell) =>
      typeof cell === "number" && !Number.isInteger(cell)
        ? expect.closeTo(cell, 10)
        : cell,
    ),
  );
  expect(actual).toEqual(expect.arrayContaining(projected));
}

type Fact = {
  readonly time: number;
  readonly key: string;
  readonly source: string;
  readonly visitor: string | null;
  readonly session: string | null;
  readonly visit: string | null;
  readonly page: string | null;
  readonly device: string | null;
  readonly country: string | null;
  readonly plan: string | null;
  readonly property: number | null;
};

/** Deliberately simple row selection and join, separate from the Explore compiler. */
export function presetFacts(
  db: DatabaseSync,
  selections: readonly string[],
  from = REPORT.from,
  to = REPORT.to,
): readonly Fact[] {
  const placeholders = selections.map(() => "?").join(",");
  return db
    .prepare(
      `SELECT e.occurred_at AS time, 'custom:' || n.name AS key,
      e.source, v.visitor_id AS visitor, v.session_id AS session, v.visit_id AS visit,
      v.pathname AS page, v.device_type AS device, v.country,
      json_extract(properties_json, '$.plan') AS plan,
      json_extract(properties_json, '$.property') AS property
    FROM events e JOIN event_names n ON n.id = e.event_name_id AND n.site_pk = e.site_pk
    LEFT JOIN visits v ON v.visit_id = e.visit_id AND v.site_pk = e.site_pk
    WHERE e.site_pk = 1 AND e.occurred_at >= ? AND e.occurred_at < ?
      AND ('custom:' || n.name) IN (${placeholders})`,
    )
    .all(from, to, ...selections) as unknown as Fact[];
}

function counts(facts: readonly Fact[], category: (fact: Fact) => Row): Row[] {
  const groups: Record<string, { key: Row; count: number }> = {};
  for (const fact of facts) {
    const key = category(fact);
    const group = (groups[JSON.stringify(key)] ??= { key, count: 0 });
    group.count += 1;
  }
  return Object.values(groups).map(({ key, count }) => [...key, count]);
}

export function overviewAnswers(
  facts: readonly Fact[],
  multi: boolean,
): Readonly<Record<string, Answer>> {
  const unique = (field: "visitor" | "session" | "visit") =>
    new Set(facts.map((row) => row[field]).filter((value) => value !== null))
      .size;
  const day = (time: number) => Math.floor(time / dayMs) * dayMs;
  return {
    activity: {
      fields: ["events", "visitors", "sessions", "visits"],
      rows: [
        [facts.length, unique("visitor"), unique("session"), unique("visit")],
      ],
    },
    "activity-over-time": {
      fields: multi ? ["time", "series", "value"] : ["time", "value"],
      rows: counts(facts, ({ time, key }) =>
        multi ? [day(time), key] : [day(time)],
      ),
    },
    ...(multi
      ? {
          "by-event": {
            fields: ["category", "value"],
            rows: counts(facts, ({ key }) => [key]),
          },
        }
      : {}),
    "by-source": {
      fields: ["category", "value"],
      rows: counts(facts, ({ source }) => [source]),
    },
    "by-page": {
      fields: ["category", "value"],
      rows: counts(facts, ({ page }) => [page]),
    },
    "by-device": {
      fields: ["category", "value"],
      rows: counts(facts, ({ device }) => [device]),
    },
    "by-country": {
      fields: ["category", "value"],
      rows: counts(facts, ({ country }) => [country]),
    },
  };
}

export function categoryAnswer(facts: readonly Fact[]): Answer {
  return {
    fields: ["category", "value"],
    rows: counts(facts, ({ plan }) => [plan]),
  };
}

function numbers(facts: readonly Fact[]) {
  return facts
    .flatMap(({ property }) => (typeof property === "number" ? [property] : []))
    .sort((left, right) => left - right);
}

export function statisticsAnswer(facts: readonly Fact[]): Answer {
  const values = numbers(facts);
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  const percentile = (fraction: number) => {
    const rank = (values.length - 1) * fraction;
    const below = Math.floor(rank);
    const a = values[below]!;
    const b = values[Math.ceil(rank)]!;
    return a + (rank - below) * (b - a);
  };
  return {
    fields: ["present", "average", "median", "p90"],
    rows: [[values.length, mean, percentile(0.5), percentile(0.9)]],
  };
}

export function verifyHistogram(
  dataset: TypedDataset | undefined,
  facts: readonly Fact[],
) {
  if (!dataset) throw new Error("Expected a histogram dataset");
  expect(dataset.columns.map(({ id, type }) => [id, type])).toEqual([
    ["range_bin", "interval"],
    ["range_frequency", "integer"],
  ]);
  const values = numbers(facts);
  const intervals: DatasetInterval[] = [];
  let total = 0;
  for (const { values: row } of dataset.rows) {
    const bin = row.range_bin;
    if (bin?.kind !== "value" || typeof bin.value !== "object")
      throw new Error("Expected a numeric bin");
    const { lower, upper, upperInclusive } = bin.value;
    const count = values.filter(
      (value) =>
        value >= lower &&
        (value < upper || (upperInclusive && value === upper)),
    ).length;
    expect(row.range_frequency).toEqual({ kind: "value", value: count });
    expect(upper).toBeGreaterThan(lower);
    total += count;
    intervals.push(bin.value);
  }
  expect(total).toBe(values.length);
  expect(intervals.length).toBeGreaterThan(1);
  expect(intervals.length).toBeLessThanOrEqual(12);
  for (const [index, interval] of intervals.entries()) {
    expect(interval.upperInclusive).toBe(index === intervals.length - 1);
    if (index > 0) expect(interval.lower).toBe(intervals[index - 1]?.upper);
  }
}

export function conversionAnswers(
  db: DatabaseSync,
  from = REPORT.from,
  to = REPORT.to,
) {
  const visits = `SELECT session_id, pathname, started_at FROM visits
    WHERE site_pk = 1 AND started_at >= ? AND started_at < ?`;
  const goal = db
    .prepare(
      `SELECT COUNT(DISTINCT session_id) AS total,
      COUNT(DISTINCT CASE WHEN pathname = '/pricing' THEN session_id END) AS converted
      FROM (${visits})`,
    )
    .get(from, to)!;
  const first = db
    .prepare(
      `SELECT COUNT(DISTINCT session_id) AS n
      FROM (${visits}) WHERE pathname = '/'`,
    )
    .get(from, to)!;
  const second = db
    .prepare(
      `WITH scoped AS (${visits})
    SELECT COUNT(DISTINCT entrance.session_id) AS n
    FROM scoped entrance JOIN scoped pricing ON entrance.session_id = pricing.session_id
      AND entrance.started_at < pricing.started_at
    WHERE entrance.pathname = '/' AND pricing.pathname = '/pricing'`,
    )
    .get(from, to)!;
  return {
    goal: {
      fields: ["value"],
      rows: [[Number(goal.converted) / Number(goal.total)]],
    },
    funnel: {
      fields: ["step", "count", "conversion"],
      rows: [
        ["one", Number(first.n), 1],
        ["two", Number(second.n), Number(second.n) / Number(first.n)],
      ],
    },
  } satisfies Record<string, Answer>;
}
