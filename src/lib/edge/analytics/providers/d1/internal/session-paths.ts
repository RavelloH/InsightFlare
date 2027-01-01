import { eventKeySql } from "@/lib/edge/analytics/contract/event-identity";
import { SITE_PK_FROM_SITE_ID_SQL } from "@/lib/edge/sites/identity-sql";
import type { Env } from "@/lib/edge/types";
import {
  MORE_STEPS,
  normalizeSessionPathAnchor,
  OTHER_NODE,
  PASSIVE_EVENT_KEYS,
  SESSION_PATH_NODE_LIMIT,
  type SessionPathOptions,
  type SessionPathPosition,
  type SessionPathReport,
  type SessionPathSelection,
  sessionPathTarget,
} from "@/lib/session-paths/report";

import type { FilterDocument, QueryWindow } from "./core";
import { queryD1All } from "./core";
import { baseGoalDataset } from "./goal-timeseries";
import type { ScopedDatasetSql } from "./scoped-dataset";

/** `mergePathIds` in SQL. Most addresses have no such segment, and the first
 * condition is quick to check. */
const mergedPathSql = (path: string) => `CASE
    WHEN ${path} GLOB '*/[0-9]*' OR ${path} GLOB '*-*-*-*-*' THEN (
      SELECT group_concat(CASE
        WHEN part.value != '' AND part.value NOT GLOB '*[^0-9]*' THEN ':id'
        WHEN length(part.value) = 36
          AND substr(part.value, 9, 1) || substr(part.value, 14, 1)
            || substr(part.value, 19, 1) || substr(part.value, 24, 1) = '----'
          AND length(replace(part.value, '-', '')) = 32
          AND replace(part.value, '-', '') NOT GLOB '*[^0-9a-fA-F]*' THEN ':id'
        ELSE part.value END, '/')
      FROM json_each('[' || replace(json_quote(${path}), '/', '","') || ']') part)
    ELSE ${path} END`;

/** Cuts addresses off after some directories, as `mergePath` does. */
function directoryPathSql(path: string, directories: number) {
  // Where the slash after the last of them is.
  let slash = "1";
  for (let index = 0; index < directories; index += 1)
    slash = `(${slash} + instr(substr(${path}, ${slash} + 1), '/'))`;
  return `CASE WHEN ${path} GLOB '/${"*/".repeat(directories)}?*'
        THEN substr(${path}, 1, ${slash}) || '*' ELSE ${path} END`;
}

const HAS_SESSION = "TRIM(COALESCE(o.session_id, '')) != ''";

/**
 * `path_steps` has the steps of each session from its start to its end,
 * numbered in the direction of the report and without a limit.
 *
 * Window functions number them, so the work grows with the pages and events,
 * not with their pairs. Its bindings come after those of the dataset.
 */
function sessionPathStepsSql(
  dataset: ScopedDatasetSql,
  options: SessionPathOptions,
) {
  const { nodes, direction, mergeIds, directories, exclude, missed } = options;
  const start = normalizeSessionPathAnchor(options.start, options);
  const end = normalizeSessionPathAnchor(options.end, options);
  const anchored = (kind: string) =>
    [start, end].some((anchor) => anchor?.startsWith(kind));
  // A page can start or end a path of events, and the other way round. It is
  // no other step then.
  const showsPages = nodes !== "events";
  const showsEvents = nodes !== "pages";
  const readsEvents = showsEvents || anchored("event:");
  const passive = PASSIVE_EVENT_KEYS.map((key) => `'event:${key}'`).join(", ");
  const observations = [
    ...(showsPages || anchored("page:")
      ? [
          `SELECT o.session_id, o.started_at AS at, 0 AS kind, 0 AS sequence, o.visit_id AS id,
    'page:' || ${mergeIds ? mergedPathSql("o.pathname") : "o.pathname"} AS node,
    ${Number(showsPages)} AS shown
  FROM ${
    directories
      ? `(
    SELECT v.session_id, v.started_at, v.visit_id,
      ${directoryPathSql("v.pathname", directories)} AS pathname
    FROM ${dataset.visitRelation} v
  )`
      : dataset.visitRelation
  } o WHERE ${HAS_SESSION}`,
        ]
      : []),
    ...(readsEvents
      ? [
          `SELECT session_id, at, kind, sequence, id, node,
    ${showsEvents ? `node NOT IN (${passive})` : "0"} AS shown
  FROM (
    SELECT o.session_id, o.occurred_at AS at, 1 AS kind, COALESCE(o.sequence, 0) AS sequence,
      o.event_id AS id, 'event:' || ${eventKeySql("o")} AS node
    FROM ${dataset.eventRelation} o WHERE ${HAS_SESSION}
  )`,
        ]
      : []),
  ].join("\n  UNION ALL\n  ");
  const countsStarted = Boolean(start && (end || options.through.length));
  const order = direction === "backward" ? "DESC" : "ASC";
  const report = {
    start,
    target: sessionPathTarget({ direction, start, end, missed }),
    readsEvents,
    /** Whether `path_started` has to answer how many sessions have the start. */
    countsStarted,
  };
  // Whole sessions have no bounds to look for, so one pass finds the steps
  // that differ from the one before, and another numbers them.
  if (start === null && end === null && !missed)
    return {
      ...report,
      /** Every session with an observation, shown or not. */
      observed: "path_observations",
      ctes: `path_observations AS (
  ${observations}
),
path_ordered AS (
  SELECT session_id, node, row_number() OVER ordered AS position,
    lag(node) OVER ordered AS previous
  FROM path_observations
  WHERE shown = 1${exclude.length ? " AND node NOT IN (SELECT value FROM json_each(?))" : ""}
  WINDOW ordered AS (PARTITION BY session_id ORDER BY at, kind, sequence, id)
),
path_steps AS (
  SELECT session_id, node, row_number() OVER (
    PARTITION BY session_id ORDER BY position ${order}
  ) AS step
  FROM path_ordered WHERE previous IS NOT node
)`,
      bindings: exclude.length ? [{ value: JSON.stringify(exclude) }] : [],
    };
  return {
    ...report,
    observed: "path_numbered",
    ctes: `path_observations AS (
  ${observations}
),
path_numbered AS (
  SELECT session_id, node, node = ? AS is_start, node = ? AS is_end, ${
    exclude.length
      ? "CASE WHEN node IN (SELECT value FROM json_each(?)) THEN 0 ELSE shown END AS shown"
      : "shown"
  },
    row_number() OVER (PARTITION BY session_id ORDER BY at, kind, sequence, id) AS position
  FROM path_observations
),
path_started AS ${countsStarted ? "MATERIALIZED " : ""}(
  SELECT *, lag(node) OVER (PARTITION BY session_id ORDER BY position) AS previous, ${
    start === null
      ? "0"
      : "min(CASE WHEN is_start = 1 THEN position END) OVER (PARTITION BY session_id)"
  } AS start_at
  FROM path_numbered WHERE shown = 1 OR is_start = 1 OR is_end = 1
),
path_bounded AS (
  SELECT *, ${
    end === null
      ? `${Number.MAX_SAFE_INTEGER}`
      : // To see the same page again is not to come back to it.
        `min(CASE WHEN is_end = 1 AND previous IS NOT node AND position > start_at
      THEN position END) OVER (PARTITION BY session_id)`
  } AS end_at
  FROM path_started
),
path_distinct AS (
  SELECT session_id, node, position,
    lag(node) OVER (PARTITION BY session_id ORDER BY position) AS previous
  FROM path_bounded
  WHERE position >= start_at AND ${
    missed
      ? "(shown = 1 OR position = start_at) AND end_at IS NULL"
      : "(shown = 1 OR position = start_at OR position = end_at) AND position <= end_at"
  }
),
path_steps AS (
  SELECT session_id, node, row_number() OVER (
    PARTITION BY session_id ORDER BY position ${order}
  ) AS step
  FROM path_distinct WHERE previous IS NOT node
)`,
    bindings: [
      start,
      end,
      ...(exclude.length ? [JSON.stringify(exclude)] : []),
    ].map((value) => ({ value })),
  };
}

/** Selects the sessions at all of the places, in a query of `path_steps` by
 * session. */
function pathPositionsSql(
  positions: readonly SessionPathPosition[],
  target: string | null,
) {
  return {
    condition:
      positions
        .map(({ step, node }) =>
          node === null
            ? `count(*) = ${step - 1}`
            : `max(CASE WHEN step = ${step} THEN node END) = ?${
                // The target is no step in the diagram.
                target === null ? "" : ` AND count(*) > ${step}`
              }`,
        )
        .join(" AND ") || "1",
    bindings: positions.flatMap(({ node }) =>
      node === null ? [] : [{ value: node }],
    ),
  };
}

/** Selects the sessions with exactly this path, in the same query. */
function pathShapeSql(
  { steps, more }: Exclude<SessionPathSelection, SessionPathPosition>,
  target: string | null,
  direction: SessionPathOptions["direction"],
) {
  const nodes = direction === "backward" ? [...steps].reverse() : steps;
  // All paths have the target as their last step.
  const checked = target === null ? nodes : nodes.slice(0, -1);
  return {
    condition: [
      ...checked.map(
        (_, index) => `max(CASE WHEN step = ${index + 1} THEN node END) = ?`,
      ),
      `count(*) ${more ? ">" : "="} ${nodes.length}`,
    ].join(" AND "),
    bindings: checked.map((value) => ({ value })),
  };
}

/** The sessions at one place of the paths, those with one path, or all. */
export function sessionPathMembershipSql(
  siteId: string,
  dataset: ScopedDatasetSql,
  options: SessionPathOptions,
  selection: SessionPathSelection | null,
) {
  const { ctes, bindings, target } = sessionPathStepsSql(dataset, options);
  const relation = "path_matches";
  const matches = [
    pathPositionsSql(
      [
        ...options.through,
        ...(selection && "step" in selection ? [selection] : []),
      ],
      target,
    ),
    ...(selection && "steps" in selection
      ? [pathShapeSql(selection, target, options.direction)]
      : []),
  ];
  return {
    ctes: `${ctes},
${relation} AS MATERIALIZED (
  SELECT ${SITE_PK_FROM_SITE_ID_SQL} AS site_pk, session_id
  FROM path_steps GROUP BY session_id HAVING ${matches.map(({ condition }) => condition).join(" AND ")}
)`,
    bindings: [
      ...bindings,
      { value: siteId },
      ...matches.flatMap(({ bindings }) => bindings),
    ],
    relation,
    column: "session_id" as const,
  };
}

type Row = Record<string, string | number | null>;

/**
 * The paths of the sessions that the filter selects.
 * Equal paths are added up before anything else is counted.
 */
export async function querySessionPathsFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  options: SessionPathOptions & { readonly limit: number },
): Promise<SessionPathReport> {
  const dataset = baseGoalDataset(siteId, window, filters);
  const { steps: length } = options;
  const backward = options.direction === "backward";
  const {
    start,
    target,
    ctes,
    bindings,
    readsEvents,
    countsStarted,
    observed,
  } = sessionPathStepsSql(dataset, options);
  const through = pathPositionsSql(options.through, target);
  const indexes = Array.from({ length }, (_, index) => index + 1);
  const columns = indexes.map((step) => `step${step}`).join(", ");
  // The node of a path at a step. The step before nothing is the target, which
  // is no node.
  const nodeAt = (step: number) =>
    target === null
      ? `g.step${step}`
      : `CASE WHEN g.step${step + 1} IS NOT NULL THEN g.step${step} END`;
  const last = target === null ? length : length - 1;
  const sourceOfStep = indexes
    .slice(0, last)
    .map((step) => `WHEN ${step} THEN ${nodeAt(step)}`)
    .join(" ");
  const targetOfStep = indexes
    .slice(0, length - 1)
    .map((step) => {
      const next = step < last ? nodeAt(step + 1) : "NULL";
      return `WHEN ${step} THEN ${
        target !== null && step === length - 1
          ? `CASE WHEN g.more THEN '${MORE_STEPS}' ELSE ${next} END`
          : next
      }`;
    })
    .join(" ");
  const noColumns = indexes.map(() => "NULL").join(", ");

  // D1 accepts at most five terms in a compound SELECT, so the sums share a row.
  const rows = await queryD1All<Row>(
    env,
    `WITH ${dataset.ctes.trim()},
${ctes},
path_sessions AS MATERIALIZED (
  SELECT session_id, count(*) AS length,
    ${indexes
      .map((step) => {
        const node = `max(CASE WHEN step = ${step} THEN node END)`;
        // The last place belongs to the target, even if the path is too long.
        return target !== null && step === length
          ? `CASE WHEN count(*) > ${length} THEN ? ELSE ${node} END AS step${step}`
          : `${node} AS step${step}`;
      })
      .join(",\n    ")}
  FROM path_steps GROUP BY session_id HAVING ${through.condition}
),
path_groups AS MATERIALIZED (
  SELECT row_number() OVER (ORDER BY count(*) DESC, ${columns}, length > ${length}) AS id,
    ${columns}, length > ${length} AS more, count(*) AS sessions, sum(length) AS steps
  FROM path_sessions GROUP BY ${columns}, length > ${length}
),
path_nodes AS (
  SELECT g.sessions, n.value AS step,
    CASE n.value ${sourceOfStep} END AS node,
    CASE n.value ${targetOfStep} END AS target
  FROM path_groups g CROSS JOIN json_each('${JSON.stringify(indexes)}') n
),
path_pairs AS MATERIALIZED (
  SELECT step, node, target, sum(sessions) AS sessions
  FROM path_nodes WHERE node IS NOT NULL GROUP BY step, node, target
),
path_named AS MATERIALIZED (
  SELECT step, node FROM (
    SELECT step, node, row_number() OVER (
      PARTITION BY step ORDER BY sum(sessions) DESC, node
    ) AS place
    FROM path_pairs GROUP BY step, node
  ) WHERE place <= ${SESSION_PATH_NODE_LIMIT}
),
path_flows AS (
  SELECT step, sessions, CASE
      WHEN (step, node) IN (SELECT step, node FROM path_named) THEN node
      ELSE '${OTHER_NODE}' END AS node,
    CASE WHEN target IS NULL OR target = '${MORE_STEPS}'
        OR (step + 1, target) IN (SELECT step, node FROM path_named) THEN target
      ELSE '${OTHER_NODE}' END AS target
  FROM path_pairs WHERE step < ${length}
)
SELECT 'total' AS section, count(*) AS sessions, 0 AS steps, 0 AS more, 0 AS paths,
  ${indexes.map((step) => `NULL AS step${step}`).join(", ")}
FROM (
  SELECT DISTINCT o.session_id FROM ${dataset.visitRelation} o WHERE ${HAS_SESSION}
${
  // A session can have events in the period, but no page.
  readsEvents ? `  UNION SELECT session_id FROM ${observed}\n` : ""
})
${
  countsStarted
    ? `UNION ALL
SELECT 'started', count(DISTINCT session_id), 0, 0, 0, ${noColumns}
FROM path_started WHERE start_at IS NOT NULL
`
    : ""
}UNION ALL
SELECT 'path', sessions, steps, more, 1, ${columns}
FROM path_groups WHERE id <= ${options.limit}
UNION ALL
SELECT 'groups', sum(sessions) FILTER (WHERE id > ${options.limit}),
  sum(steps) FILTER (WHERE id > ${options.limit}), 0,
  count(*) FILTER (WHERE id > ${options.limit}),
  sum(sessions) FILTER (WHERE step2 IS NULL),
  sum(sessions) FILTER (WHERE step2 IS NOT NULL AND step3 IS NULL)${", NULL".repeat(length - 2)}
FROM path_groups
UNION ALL
SELECT 'flow', sum(sessions), step, 0, 0, node, target${", NULL".repeat(length - 2)}
FROM path_flows GROUP BY step, node, target`,
    [
      ...[...dataset.bindings, ...bindings].map(({ value }) => value),
      ...(target === null ? [] : [target]),
      ...through.bindings.map(({ value }) => value),
    ],
  );
  const section = (name: string) => rows.filter((row) => row.section === name);
  const sum = (name: string, key = "sessions") =>
    section(name).reduce((total, row) => total + Number(row[key]), 0);
  const sessions = sum("path") + sum("groups");
  const otherPaths = sum("groups", "paths");
  return {
    total: sum("total"),
    started:
      start === null ? sum("total") : countsStarted ? sum("started") : sessions,
    sessions,
    averageSteps: sessions
      ? (sum("path", "steps") + sum("groups", "steps")) / sessions
      : null,
    single: sum("groups", "step1"),
    direct: sum("groups", "step2"),
    flows: section("flow")
      .map((row) => ({
        step: Number(row.steps),
        source: String(row.step1),
        target: row.step2 === null ? null : String(row.step2),
        sessions: Number(row.sessions),
      }))
      .sort((a, b) => a.step - b.step || b.sessions - a.sessions),
    paths: section("path")
      .map((row) => {
        const steps = indexes.flatMap((step) => {
          const node = row[`step${step}`];
          return typeof node === "string" ? [node] : [];
        });
        return {
          steps: backward ? steps.reverse() : steps,
          more: Boolean(row.more),
          sessions: Number(row.sessions),
        };
      })
      .sort((a, b) => b.sessions - a.sessions),
    other: otherPaths ? { paths: otherPaths, sessions: sum("groups") } : null,
  };
}
