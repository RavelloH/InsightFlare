import { eventKeySql } from "@/lib/edge/analytics/contract/event-identity";
import { runWithQueryIdentity } from "@/lib/edge/analytics-engine/query-registry";
import type { Env } from "@/lib/edge/types";

import type {
  EventSummaryRow,
  FilterDocument,
  Interval,
  QueryWindow,
} from "./core";
import {
  buildEventFilteredSourceCte,
  buildTimeBuckets,
  queryD1All,
  timeBucketCase,
} from "./core";
import { createConversionBatch } from "./core-sources";
import type { TimeBucket } from "./core-time";

interface EventTotals {
  /** Absent if only the trend was read. */
  readonly summary?: EventSummaryRow;
  /** The events of each bucket that has any, by the index of the bucket. */
  readonly events: ReadonlyMap<number, number>;
}
interface EventTotalsInput {
  readonly env: Env;
  readonly source: ReturnType<typeof buildEventFilteredSourceCte>;
  /** Set for a trend. */
  readonly buckets?: TimeBucket[];
}

/** The summary, and the events of each bucket, in one scan of the events. */
async function readEventTotals(
  env: Env,
  source: EventTotalsInput["source"],
  buckets?: TimeBucket[],
): Promise<EventTotals> {
  const bucket =
    buckets && timeBucketCase(buckets, "occurred_at", { compactUniform: true });
  const sql = `${source.cte},
event_identities AS MATERIALIZED (
  SELECT ${bucket ? `${bucket.sql} AS bucket, ` : ""}${eventKeySql()} AS event_key,
    session_id, visitor_id, count(*) AS events
  FROM filtered_events
  GROUP BY ${bucket ? "bucket, " : ""}event_key, session_id, visitor_id
)
SELECT NULL AS bucket, COALESCE(sum(events), 0) AS events,
  count(DISTINCT event_key) AS eventTypes,
  count(DISTINCT CASE WHEN session_id != '' THEN session_id END) AS sessions,
  count(DISTINCT CASE WHEN visitor_id != '' THEN visitor_id END) AS visitors
FROM event_identities${
    bucket
      ? `
UNION ALL
SELECT bucket, sum(events), NULL, NULL, NULL
FROM event_identities WHERE bucket IS NOT NULL
GROUP BY bucket`
      : ""
  }`;
  const rows = await runWithQueryIdentity(
    { id: "analytics.event-summary", variant: "batch" },
    () => queryD1All<Record<string, unknown>>(env, sql, source.bindings),
  );
  const total = rows.find((row) => row.bucket == null);
  return {
    summary: {
      events: Number(total?.events ?? 0),
      eventTypes: Number(total?.eventTypes ?? 0),
      sessions: Number(total?.sessions ?? 0),
      visitors: Number(total?.visitors ?? 0),
    },
    events: new Map(
      rows.flatMap((row) =>
        row.bucket == null ? [] : [[Number(row.bucket), Number(row.events)]],
      ),
    ),
  };
}

/** Without a summary, the buckets need no distinct counts. */
async function readEventTrend(
  env: Env,
  source: EventTotalsInput["source"],
  buckets: TimeBucket[],
): Promise<EventTotals> {
  const bucket = timeBucketCase(buckets, "occurred_at", {
    compactUniform: true,
  });
  const rows = await queryD1All<{ bucket: number; events: number }>(
    env,
    `${source.cte},
bucketed AS (
  SELECT ${bucket.sql} AS bucket, count(*) AS events
  FROM filtered_events
  GROUP BY bucket
)
SELECT bucket, events FROM bucketed
WHERE bucket IS NOT NULL
ORDER BY bucket ASC`,
    [...source.bindings, ...bucket.bindings],
  );
  return {
    events: new Map(
      rows.map((row) => [Number(row.bucket), Number(row.events ?? 0)]),
    ),
  };
}

const eventTotalsBatch = createConversionBatch<EventTotalsInput, EventTotals>(
  async (inputs) => {
    const { env, source } = inputs[0]!;
    // The trends of a period normally have the same buckets.
    const buckets = inputs.find((item) => item.buckets)?.buckets;
    const sameBuckets = JSON.stringify(buckets);
    if (
      inputs.some(
        (item) =>
          item.env.DB !== env.DB ||
          (item.buckets && JSON.stringify(item.buckets) !== sameBuckets),
      )
    )
      return "sourceFallback";
    const totals = await readEventTotals(env, source, buckets);
    return inputs.map(() => totals);
  },
);
export const runWithEventTotalsBatch = eventTotalsBatch.run;

const sourceKey = ({ cte, bindings }: EventTotalsInput["source"]) =>
  JSON.stringify([cte, bindings]);

/** What `queryEventsSummaryFromD1` counts, without its cards. */
export async function queryEventTotalsFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
): Promise<EventSummaryRow> {
  const source = buildEventFilteredSourceCte(siteId, window, filters);
  const totals = await eventTotalsBatch.read(
    siteId,
    window,
    { input: { env, source }, group: sourceKey(source) },
    () => readEventTotals(env, source),
  );
  return totals.summary!;
}

/** The points of `queryEventsTrendFromD1`, without its series. */
export async function queryEventTotalsTrendFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  interval: Interval,
  filters: FilterDocument,
): Promise<
  readonly { bucket: number; timestampMs: number; totalEvents: number }[]
> {
  const source = buildEventFilteredSourceCte(siteId, window, filters);
  const buckets = buildTimeBuckets(window, interval);
  const { events } = await eventTotalsBatch.read(
    siteId,
    window,
    { input: { env, source, buckets }, group: sourceKey(source) },
    () => readEventTrend(env, source, buckets),
  );
  return buckets.map((item) => ({
    bucket: item.index,
    timestampMs: item.timestampMs,
    totalEvents: events.get(item.index) ?? 0,
  }));
}
