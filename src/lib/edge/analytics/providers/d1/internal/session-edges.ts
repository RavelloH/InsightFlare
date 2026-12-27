import { unionSelects } from "./union-rows";

type Binding = string | number | null;
export type SessionEdge = "entry" | "exit";

/** The visits whose sessions are ranked by their first or last page. */
export interface SessionEdgeSource {
  readonly ctes: string;
  readonly relation: string;
  readonly filterClause: string;
  readonly bindings: readonly Binding[];
}
/** One ranking, and the page of it that the card shows. */
export interface SessionEdgePage {
  readonly edge: SessionEdge;
  readonly where: string;
  readonly orderBy: string;
  readonly limited: boolean;
  readonly bindings: readonly Binding[];
}

// Visits of a session in order. char(1) ends the ID before any longer one.
const VISIT_KEY = "printf('%015d',started_at)||visit_id||char(1)";
/** The bytes of a key before its ID and after it. */
const KEY_EXTRA = 16;

/**
 * The first page and visitor of each session, and its last page. A window
 * function would read the visits several times to rank them. Here one GROUP BY
 * keeps the lowest and the highest key, and each carries what is asked of its
 * visit. The lengths at the end tell the parts of a key apart.
 */
function sessionEdgesSql(withExit: boolean): string {
  if (!withExit)
    // Next to a single min(), SQLite takes plain columns from its row.
    return `
  SELECT session_id, visitor_id, pathname AS entry,
    min(${VISIT_KEY}) AS first_visit
  FROM edge_visits
  GROUP BY session_id`;
  // Bytes, since a NUL character ends a text for length() and substr().
  const bytes = (field: string) => `length(CAST(${field} AS BLOB))`;
  const first = `min(CAST(${VISIT_KEY}||visitor_id||pathname
      ||printf('%06d%06d',${bytes("visit_id")},${bytes("visitor_id")}) AS BLOB))`;
  const last = `max(CAST(${VISIT_KEY}||pathname||printf('%06d',${bytes("visit_id")}) AS BLOB))`;
  return `
  SELECT session_id,
    CAST(substr(first_visit, ${KEY_EXTRA + 1} + first_id, visitor_length) AS TEXT) AS visitor_id,
    CAST(substr(first_visit, ${KEY_EXTRA + 1} + first_id + visitor_length,
      length(first_visit) - ${KEY_EXTRA + 12} - first_id - visitor_length) AS TEXT) AS entry,
    CAST(substr(last_visit, ${KEY_EXTRA + 1} + last_id,
      length(last_visit) - ${KEY_EXTRA + 6} - last_id) AS TEXT) AS exit
  FROM (
    SELECT *,
      CAST(substr(first_visit, -12, 6) AS INTEGER) AS first_id,
      CAST(substr(first_visit, -6) AS INTEGER) AS visitor_length,
      CAST(substr(last_visit, -6) AS INTEGER) AS last_id
    FROM (
      SELECT session_id, ${first} AS first_visit,
        ${last} AS last_visit
      FROM edge_visits
      GROUP BY session_id
    )
  )`;
}

/** Rankings of the same visits in one statement, each row with its `slot`. */
export function buildSessionEdgePagesSql(
  source: SessionEdgeSource,
  pages: readonly SessionEdgePage[],
): { readonly sql: string; readonly bindings: Binding[] } {
  const rankings = pages.map(
    ({ edge, where, orderBy, limited }, slot) => `
edge_rollup_${slot} AS (
  SELECT ${edge} AS value, count(*) AS views, count(*) AS sessions,
    count(DISTINCT CASE WHEN visitor_id != '' THEN visitor_id ELSE NULL END) AS visitors
  FROM session_edges
  WHERE TRIM(${edge}) != ''
  GROUP BY ${edge}
),
edge_page_${slot} AS (
  SELECT value, views, sessions, visitors,
    ROW_NUMBER() OVER (ORDER BY ${orderBy}) AS rowOrder
  FROM (
    SELECT * FROM edge_rollup_${slot}
    WHERE 1 = 1
    ${where}
    ORDER BY ${orderBy}${limited ? "\n    LIMIT ?" : ""}
  )
)`,
  );
  return {
    sql: `
WITH
${source.ctes},
edge_visits AS (
  SELECT visitor_id, session_id, started_at, visit_id,
    TRIM(COALESCE(pathname, '')) AS pathname
  FROM (SELECT * FROM ${source.relation} ${source.filterClause})
  WHERE session_id != '' AND TRIM(COALESCE(pathname, '')) != ''
),
session_edges AS ${pages.length > 1 ? "MATERIALIZED " : ""}(${sessionEdgesSql(pages.some(({ edge }) => edge === "exit"))}
),${rankings.join(",")}
SELECT * FROM (
${unionSelects(
  pages.map(
    (_, slot) =>
      `SELECT ${slot} AS slot, value, views, sessions, visitors, rowOrder FROM edge_page_${slot}`,
  ),
)}
)
ORDER BY slot ASC, rowOrder ASC`,
    bindings: [...source.bindings, ...pages.flatMap((page) => page.bindings)],
  };
}
