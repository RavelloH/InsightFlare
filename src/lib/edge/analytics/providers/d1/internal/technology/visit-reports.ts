import type {
  FilterDocument,
  Interval,
  QueryWindow,
  TimeBucket,
} from "@/lib/edge/analytics/providers/d1/internal/core";
import {
  buildTimeBuckets,
  queryD1All,
  sessionEntryValueSql,
  timeBucketCase,
  usesSessionEntryAttribution,
} from "@/lib/edge/analytics/providers/d1/internal/core";
import {
  createConversionBatch,
  fitsConversionBatch,
  VISIT_SOURCE_COLUMNS,
} from "@/lib/edge/analytics/providers/d1/internal/core-sources";
import { unionRowsSql } from "@/lib/edge/analytics/providers/d1/internal/union-rows";
import { runWithQueryIdentity } from "@/lib/edge/analytics-engine/query-registry";
import type { Env } from "@/lib/edge/types";

import { technologyVisitSource } from "./scoped-source";

export type ReportRow = Record<string, unknown>;

/** What a report can read of the visits that its statement groups. */
export interface VisitGroupsSql {
  /** Makes the names of the tables of one report its own. */
  readonly slot: number;
  /** The column of `visit_groups` with this value of a visit. */
  value(expression: string): string;
  /** The columns of `ranked_groups` with the value of the latest visit of the
   * visitor, in the whole report and in the bucket of the row. */
  latestValue(expression: string): { overall: string; inBucket: string };
  /** `visit_groups` also has the added up time of the visits, `duration`. */
  needsDuration(): void;
}

/** One card of the technology pages: its rows, and what it makes of them. */
export interface VisitReport<Result> {
  /** Reports with a trend share a statement if their buckets are the same. */
  readonly interval?: Interval;
  /** Selects `columns` and `rowOrder` from `rows`, the last of the tables. */
  readonly build: (groups: VisitGroupsSql) => {
    readonly ctes: string;
    readonly rows: string;
    readonly columns: readonly string[];
    readonly bindings: readonly (string | number)[];
  };
  readonly read: (
    rows: readonly ReportRow[],
    buckets: readonly TimeBucket[],
  ) => Result;
}

export const VISITORS_SQL =
  "count(DISTINCT CASE WHEN visitorId != '' THEN visitorId ELSE NULL END)";
export const SESSIONS_SQL =
  "count(DISTINCT CASE WHEN sessionId != '' THEN sessionId ELSE NULL END)";

const VISIT_COLUMNS = VISIT_SOURCE_COLUMNS.split(",").map((name) =>
  name.trim(),
);

/**
 * All reports read one scan of the visits. It groups them by visitor, session
 * and the plain columns that the reports ask for, which hardly change during a
 * session. Every other step then reads the few groups that are left. Sums and
 * distinct counts stay exact, because everything that a report separates is
 * part of the key.
 */
export function buildVisitReportsSql(
  source: {
    readonly ctes: string;
    readonly relation: string;
    readonly filterClause: string;
    readonly bindings: readonly (string | number | null)[];
    readonly filterBindings: readonly (string | number)[];
  },
  buckets: readonly TimeBucket[] | null,
  reports: readonly VisitReport<unknown>[],
) {
  const values = new Map<string, string>();
  const latest = new Set<string>();
  let hasDuration = false;
  const value = (expression: string) => {
    const name = values.get(expression) ?? `value_${values.size}`;
    values.set(expression, name);
    return name;
  };
  const parts = reports.map((report, slot) =>
    report.build({
      slot,
      value,
      latestValue: (expression) => {
        const name = value(expression);
        latest.add(name);
        return { overall: `overall_${name}`, inBucket: `bucket_${name}` };
      },
      needsDuration: () => {
        hasDuration = true;
      },
    }),
  );
  const expressions = [...values];
  const plain = VISIT_COLUMNS.filter((name) =>
    expressions.some(([expression]) =>
      new RegExp(`\\b${name}\\b`).test(expression),
    ),
  );
  const bySession = expressions.some(([expression]) =>
    usesSessionEntryAttribution(expression),
  );
  const ranked = latest.size > 0;
  const bucket =
    buckets &&
    timeBucketCase([...buckets], "started_at", {
      compactUniform: true,
    });
  const keys = [
    ...new Set([
      ...(ranked ? ["bucket"] : []),
      ...(bySession ? ["site_pk"] : []),
      "visitor_id",
      "session_id",
      ...plain,
    ]),
  ];
  const carried = [
    "visitCount",
    ...(ranked ? ["bucket", "latest"] : []),
    ...(hasDuration ? ["duration"] : []),
  ];
  const sql = `
WITH
${source.ctes},
visit_groups AS MATERIALIZED (
  SELECT visitor_id AS visitorId, session_id AS sessionId, ${carried.join(", ")},
    ${expressions
      .map(
        ([expression, name]) =>
          `${
            usesSessionEntryAttribution(expression)
              ? sessionEntryValueSql("grouped", expression, expression)
              : expression
          } AS ${name}`,
      )
      .join(",\n    ")}
  FROM (
    SELECT ${[
      ...keys.map((name) =>
        name === "bucket" ? `${bucket!.sql} AS bucket` : name,
      ),
      "count(*) AS visitCount",
      ...(ranked
        ? ["max(printf('%015d', started_at) || visit_id) AS latest"]
        : []),
      ...(hasDuration
        ? [
            "sum(CASE WHEN duration_ms >= 0 THEN duration_ms ELSE 0 END) AS duration",
          ]
        : []),
    ].join(", ")}
    FROM ${source.relation}
    ${source.filterClause}
    GROUP BY ${keys.map((_, index) => index + 1).join(", ")}
  ) grouped
)${
    ranked
      ? `,
ranked_groups AS MATERIALIZED (
  SELECT bucket, visitorId, sessionId, visitCount,
    ${[...latest]
      .map(
        (name) => `FIRST_VALUE(${name}) OVER overall AS overall_${name},
    FIRST_VALUE(${name}) OVER in_bucket AS bucket_${name}`,
      )
      .join(",\n    ")}
  FROM visit_groups
  WHERE visitorId != ''
  WINDOW overall AS (PARTITION BY visitorId ORDER BY latest DESC),
    in_bucket AS (PARTITION BY visitorId, bucket ORDER BY latest DESC)
)`
      : ""
  },
${parts.map((part) => part.ctes).join(",\n")}
SELECT * FROM (
${unionRowsSql(
  parts.map(({ columns, rows }) => ({
    columns: [...columns, "rowOrder"],
    rows,
  })),
)}
)
ORDER BY slot ASC, rowOrder ASC`;
  return {
    sql,
    bindings: [
      ...source.bindings,
      ...source.filterBindings,
      ...parts.flatMap((part) => part.bindings),
    ],
  };
}

interface VisitReportInput {
  readonly env: Env;
  readonly source: ReturnType<typeof technologyVisitSource>;
  readonly window: QueryWindow;
  readonly reports: readonly VisitReport<unknown>[];
}

async function runReports(
  inputs: readonly VisitReportInput[],
): Promise<unknown[][] | "budgetFallback" | "sourceFallback"> {
  const { env, source, window } = inputs[0]!;
  const reports = inputs.flatMap((input) => input.reports);
  const [interval, ...others] = new Set(
    reports.flatMap((report) => report.interval ?? []),
  );
  if (others.length || inputs.some((input) => input.env.DB !== env.DB))
    return "sourceFallback";
  const buckets = interval ? buildTimeBuckets(window, interval) : null;
  const { sql, bindings } = buildVisitReportsSql(source, buckets, reports);
  if (inputs.length > 1 && !fitsConversionBatch(sql, bindings.length))
    return "budgetFallback";
  const rows = await queryD1All<ReportRow>(env, sql, bindings);
  let slot = 0;
  return inputs.map((input) =>
    input.reports.map((report) => {
      const own = slot++;
      return report.read(
        rows.filter((row) => (row.slot ?? 0) === own),
        buckets ?? [],
      );
    }),
  );
}

const visitReportBatch = createConversionBatch<VisitReportInput, unknown[]>(
  (inputs) =>
    runWithQueryIdentity(
      { id: "analytics.share-trend", variant: "batch" },
      () => runReports(inputs),
    ),
);
/** Lets the technology reports of one request share a statement. */
export const runWithVisitReportBatch = visitReportBatch.run;

export async function readVisitReports<Result>(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  reports: readonly VisitReport<Result>[],
): Promise<Result[]> {
  const source = technologyVisitSource(siteId, window, filters);
  const input = { env, source, window, reports };
  return (await visitReportBatch.read(
    siteId,
    window,
    { input, group: JSON.stringify(source) },
    async () => ((await runReports([input])) as unknown[][])[0]!,
  )) as Result[];
}

export async function readVisitReport<Result>(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  report: VisitReport<Result>,
): Promise<Result> {
  const [result] = await readVisitReports(env, siteId, window, filters, [
    report,
  ]);
  return result!;
}
