import {
  type EventTargetInput,
  eventTargetIsSystem,
  eventTargetName,
} from "@/lib/edge/analytics/contract/event-identity";
import type {
  EventFieldSamples,
  EventPayload,
} from "@/lib/edge/analytics/contract/operation-results";
import { SITE_PK_FROM_SITE_ID_SQL } from "@/lib/edge/sites/identity-sql";
import type { Env } from "@/lib/edge/types";

import type { QueryWindow } from "./core";
import { mapEventFieldValue, queryD1All } from "./core";
import { EVENT_SESSION_ID_SQL, EVENT_VISITOR_ID_SQL } from "./core-sources";

/** As many (path, type) pairs as one page of the field catalog lists. */
const MAX_FIELDS = 200;
const MAX_VALUES = 20;
/** By the type code less one; containers and nulls are no values. */
const VALUE_TYPES = ["string", "number", "boolean"] as const;

/** The records of one event in the window, through its (site, name, time) index. */
function records(siteId: string, window: QueryWindow, event: EventTargetInput) {
  return {
    where: `ce.event_name_id = (
    SELECT id FROM event_names
    WHERE owner_scope = ${eventTargetIsSystem(event) ? "0" : SITE_PK_FROM_SITE_ID_SQL} AND name = ?
  )
  AND ce.site_pk = ${SITE_PK_FROM_SITE_ID_SQL}
  AND ce.occurred_at >= ? AND ce.occurred_at < ?`,
    bindings: [
      ...(eventTargetIsSystem(event) ? [] : [siteId]),
      eventTargetName(event),
      siteId,
      window.startMs,
      window.endExclusiveMs,
    ],
  };
}

/**
 * t.fullkey with every array index written as "[*]". A bracket within a quoted
 * key is none: an odd number of quotes comes before it.
 */
const ARRAY_STEPS_SQL = `(
  SELECT group_concat(CASE WHEN quotes % 2 = 0 THEN '*' || substr(part, instr(part, ']')) ELSE part END, '[')
  FROM (
    SELECT value AS part, sum(
      length(replace(replace(value, '\\\\', ''), '\\"', ''))
        - length(replace(replace(replace(value, '\\\\', ''), '\\"', ''), '"', ''))
    ) OVER (ORDER BY key ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS quotes
    FROM json_each('[' || replace(json_quote(t.fullkey), '[', '","') || ']')
  )
)`;

/**
 * A json_tree fullkey as the pointer that field discovery lists: "$.a", or
 * '$."a b"' for any key that is not a plain word, and "[*]" for an array step.
 */
export function pointerOfFullKey(fullKey: string): string {
  return fullKey
    .slice(1)
    .replace(
      /\[\*\]|\."((?:[^"\\]|\\.)*)"|\.([^.[]*)/g,
      (step, quoted?: string, plain?: string) => {
        if (step === "[*]") return "/*";
        const key = plain ?? (JSON.parse(`"${quoted}"`) as string);
        return "/" + key.replaceAll("~", "~0").replaceAll("/", "~1");
      },
    );
}

function jsonPathOf(pointer: string) {
  return (
    "$" +
    pointer
      .slice(1)
      .split("/")
      .map(
        (key) =>
          "." + JSON.stringify(key.replaceAll("~1", "/").replaceAll("~0", "~")),
      )
      .join("")
  );
}

interface FieldSampleRow {
  readonly fullKey: string;
  readonly valueType: number;
  readonly events: number;
  readonly occurrences: number;
  readonly kinds: number;
  /** [rank, value, events] of the most frequent values. */
  readonly top: string;
}

/** Null when a field's values cannot be read, which leaves the others alone. */
function readTop(row: FieldSampleRow) {
  try {
    return (JSON.parse(row.top) as [number, string | number, number][])
      .sort((a, b) => a[0] - b[0])
      .map(([, value, events]) => ({
        value: mapEventFieldValue({
          valueType: row.valueType,
          stringValue: row.valueType === 1 ? String(value) : null,
          numberValue: row.valueType === 2 ? Number(value) : null,
          booleanValue: row.valueType === 3 ? Number(value) : null,
          events,
          occurrences: events,
          firstSeenAt: 0,
          lastSeenAt: 0,
        }).value,
        events,
      }));
  } catch {
    return null;
  }
}

/**
 * Every field of one event with its most frequent values, and what its records
 * carry, from one pass over their payloads instead of one per field.
 *
 * The elements of an array are counted under one path, by distinct record, and
 * have no values. A filter on `t.type IN (…)` would cost another read per node,
 * so containers and nulls are left out by their missing atom. JSON keeps only 15
 * digits of a decimal in some SQLite versions, so those are written out.
 */
export async function queryEventFieldSamplesFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  event: EventTargetInput,
): Promise<EventFieldSamples> {
  const { where, bindings } = records(siteId, window, event);
  const [rows, sources] = await Promise.all([
    queryD1All<FieldSampleRow>(
      env,
      `WITH nodes AS (
  SELECT ce.event_pk, t.fullkey, t.atom,
    CASE t.type WHEN 'text' THEN 1 WHEN 'integer' THEN 2 WHEN 'real' THEN 2 ELSE 3 END AS value_type,
    CASE WHEN instr(t.fullkey, '[') THEN ${ARRAY_STEPS_SQL} ELSE t.fullkey END AS full_key
  FROM events ce, json_tree(ce.properties_json) t
  WHERE ${where} AND t.atom IS NOT NULL
),
field_values AS (
  SELECT full_key, value_type,
    CASE WHEN full_key = fullkey THEN atom END AS value,
    CASE WHEN full_key <> fullkey THEN event_pk END AS element_of,
    count(*) AS occurrences
  FROM nodes
  GROUP BY 1, 2, 3, 4
)
SELECT full_key AS fullKey, value_type AS valueType,
  sum(CASE WHEN element_of IS NULL THEN occurrences ELSE 1 END) AS events,
  sum(occurrences) AS occurrences,
  count(*) AS kinds,
  json_group_array(json_array(position, CASE typeof(value) WHEN 'real' THEN printf('%!.17g', value) ELSE value END, occurrences))
    FILTER (WHERE position <= ${MAX_VALUES} AND element_of IS NULL) AS top
FROM (
  SELECT *, row_number() OVER (
    PARTITION BY full_key, value_type ORDER BY occurrences DESC, value
  ) AS position
  FROM field_values
)
GROUP BY full_key, value_type
ORDER BY events DESC, occurrences DESC, replace(replace(replace(replace(full_key, '~', '~0'), '/', '~1'), '"', ''), '[*]', '.*'), value_type
LIMIT ${MAX_FIELDS + 1}`,
      bindings,
    ),
    queryD1All<EventFieldSamples["sources"][number]>(
      env,
      `SELECT ce.source, count(*) AS events,
  count(${EVENT_VISITOR_ID_SQL}) AS visitors,
  count(${EVENT_SESSION_ID_SQL}) AS sessions,
  count(DISTINCT ${EVENT_VISITOR_ID_SQL}) AS distinctVisitors,
  count(DISTINCT ${EVENT_SESSION_ID_SQL}) AS distinctSessions,
  count(nullif(v.pathname, '')) AS pages
FROM events ce
LEFT JOIN visits v ON v.site_pk = ce.site_pk AND v.visit_id = ce.visit_id
WHERE ${where}
GROUP BY ce.source`,
      bindings,
    ),
  ]);
  const fields = rows
    .slice(0, MAX_FIELDS)
    .map((row) => {
      const top = readTop(row);
      return {
        path: pointerOfFullKey(row.fullKey),
        valueTypeCode: row.valueType,
        valueType: VALUE_TYPES[row.valueType - 1]!,
        events: row.events,
        occurrences: row.occurrences,
        values: top ?? [],
        moreValues: !top || row.kinds > top.length,
        distinct: row.kinds,
      };
    })
    // The order in which the catalog lists fields.
    .sort(
      (a, b) =>
        b.events - a.events ||
        b.occurrences - a.occurrences ||
        (a.path < b.path ? -1 : a.path > b.path ? 1 : 0) ||
        a.valueTypeCode - b.valueTypeCode,
    )
    .map(({ path, valueType, events, values, moreValues, distinct }) => ({
      path,
      valueType,
      events,
      values,
      moreValues,
      distinct,
    }));
  return { fields, moreFields: rows.length > MAX_FIELDS, sources };
}

/** Records read to find a few that differ in their fields. */
const MAX_RECORDS = 12;
/** A longer payload is left out, not cut: half of it is no JSON. */
const MAX_RECORD_BYTES = 65_536;

/** The latest records of one event as they were sent, newest first. Their
 * index is in the order of time, so no more than these are read. */
export function queryEventPayloadsFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  event: EventTargetInput,
): Promise<EventPayload[]> {
  const { where, bindings } = records(siteId, window, event);
  return queryD1All<EventPayload>(
    env,
    `SELECT CASE WHEN length(CAST(ce.properties_json AS BLOB)) <= ${MAX_RECORD_BYTES}
  THEN ce.properties_json END AS payload
FROM events ce
WHERE ${where}
ORDER BY ce.occurred_at DESC
LIMIT ${MAX_RECORDS}`,
    bindings,
  );
}

/**
 * For each pair of fields, whether every value of one always comes with the
 * same value of the other. An absent, null or empty value is one value.
 */
export async function queryEventFieldTwinsFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  event: EventTargetInput,
  pairs: readonly (readonly [string, string])[],
): Promise<boolean[]> {
  if (!pairs.length) return [];
  const paths = [...new Set(pairs.flat())];
  const column = (path: string) => `f${paths.indexOf(path)}`;
  const { where, bindings } = records(siteId, window, event);
  const [row] = await queryD1All<Record<string, number>>(
    env,
    `SELECT ${[
      ...paths.map(
        (path) => `count(DISTINCT ${column(path)}) AS ${column(path)}`,
      ),
      ...pairs.map(
        ([first, second], index) =>
          // As digits, neither of them can hold what stands between.
          `count(DISTINCT hex(${column(first)}) || ' ' || hex(${column(second)})) AS p${index}`,
      ),
    ].join(", ")}
FROM (
  SELECT ${paths
    .map(
      (path) =>
        `coalesce(nullif(json_extract(ce.properties_json, ?), ''), char(2)) AS ${column(path)}`,
    )
    .join(", ")}
  FROM events ce
  WHERE ${where}
)`,
    [...paths.map(jsonPathOf), ...bindings],
  );
  return pairs.map(
    ([first, second], index) =>
      Number(row?.[`p${index}`]) > 0 &&
      row![column(first)] === row![`p${index}`] &&
      row![column(second)] === row![`p${index}`],
  );
}
