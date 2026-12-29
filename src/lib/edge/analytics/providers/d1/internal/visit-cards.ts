import {
  sessionEntryValueSql,
  usesSessionEntryAttribution,
} from "./core-dimensions";
import { unionSelects } from "./union-rows";

/** One table card: its rollup, and the page of it that the card shows. */
export interface VisitTableCard {
  readonly selectExpr: string;
  readonly primary: string;
  readonly secondary: string;
  readonly sortDirection: "asc" | "desc";
  readonly pageBindings: readonly (string | number | null)[];
  readonly includeTotalViews: boolean;
  /** Selects the card's page from the rollup of this name. */
  readonly page: (rollup: string) => string;
}
export type VisitCard =
  | { readonly kind: "table"; readonly table: VisitTableCard }
  /** The points of the map and the totals of each country. */
  | {
      readonly kind: "map";
      readonly pointLimit: number;
      readonly includePoints?: boolean;
    };
export const MAP_COUNTRY_LIMIT = 300;

export interface VisitCardSource {
  readonly ctes: string;
  readonly relation: string;
  readonly bindings: readonly (string | number | null)[];
  /** Finding the visits costs more than reading them. */
  readonly filtered: boolean;
}

/** Without a filter, grouping reads all visits twice, as each card alone does.
 * It pays off with three cards, unless hardly any session has a second visit. */
const MIN_GROUP_READS = 3;

const VISITORS_AND_SESSIONS = `
    count(DISTINCT CASE WHEN session_id != '' THEN session_id ELSE NULL END) AS sessions,
    count(DISTINCT CASE WHEN visitor_id != '' THEN visitor_id ELSE NULL END) AS visitors`;

const VARIES_WITHIN_SESSION =
  /\b(?:pathname|title|hostname|query_string|hash_fragment)\b/;

/**
 * Several cards of one report, in one statement.
 *
 * Each card alone scans every visit and sorts them by its value. The browser,
 * the place and the source hardly change during a session, so these cards
 * read visits that are grouped by session once. Page values differ from visit
 * to visit, and their cards keep their own scan.
 *
 * Every other column of the groups is part of their key, which makes the sums
 * and the distinct counts exact even when a session does change its browser.
 * With a filter, the cards also share the search for the matching visits, which
 * pays off for any two. Returns null when too few cards could share enough.
 */
export function buildVisitCardsSql(
  source: VisitCardSource,
  cards: readonly VisitCard[],
): {
  readonly sql: string;
  readonly bindings: readonly (string | number | null)[];
} | null {
  const keys = new Map<string, string>();
  const key = (expression: string) => {
    const name = keys.get(expression) ?? `card_value_${keys.size}`;
    keys.set(expression, name);
    return name;
  };
  const bindings = [...source.bindings];
  const rollups: string[] = [];
  const selects: string[] = [];
  const primary: string[] = [];
  const secondary: string[] = [];
  let groupReads = 0;
  const hasTotalViews = cards.some(
    (card) => card.kind === "table" && card.table.includeTotalViews,
  );
  const hasMap = cards.some((card) => card.kind === "map");
  const hasMapPoints = cards.some(
    (card) => card.kind === "map" && card.includePoints !== false,
  );
  const mapColumns = (values: string) => (hasMap ? `, ${values}` : "");
  const emptyMap =
    "NULL AS rowKind, NULL AS latitude, NULL AS longitude, NULL AS region, NULL AS regionCode, NULL AS city";
  const noTotalViews = hasTotalViews ? ", NULL AS total_views" : "";

  const rollup = (name: string, expression: string) => {
    if (usesSessionEntryAttribution(expression)) {
      groupReads++;
      const raw = key(
        `CASE WHEN COALESCE(session_id, '') = '' THEN COALESCE(${expression}, '') ELSE '' END`,
      );
      return `${name} AS (
  SELECT value, SUM(pv) AS views,${VISITORS_AND_SESSIONS}
  FROM (
    SELECT g.session_id, g.visitor_id, g.pv,
      COALESCE(${sessionEntryValueSql("g", expression, `g.${raw}`)}, '') AS value
    FROM visit_groups g
  )
  GROUP BY value
)`;
    }
    if (VARIES_WITHIN_SESSION.test(expression))
      return `${name} AS (
  SELECT COALESCE(${expression}, '') AS value, count(*) AS views,${VISITORS_AND_SESSIONS}
  FROM ${source.relation}
  GROUP BY value
)`;
    groupReads++;
    return `${name} AS (
  SELECT ${key(`COALESCE(${expression}, '')`)} AS value, SUM(pv) AS views,${VISITORS_AND_SESSIONS}
  FROM visit_groups
  GROUP BY value
)`;
  };

  cards.forEach((card, slot) => {
    if (card.kind === "map") return;
    const { table } = card;
    rollups.push(rollup(`card_rollup_${slot}`, table.selectExpr));
    rollups.push(`card_page_${slot} AS (${table.page(`card_rollup_${slot}`)})`);
    bindings.push(...table.pageBindings);
    selects.push(
      `SELECT ${slot} AS slot, value, views, sessions, visitors${table.includeTotalViews ? ", total_views" : noTotalViews}${mapColumns(emptyMap)} FROM card_page_${slot}`,
    );
    const sign = table.sortDirection === "desc" ? "-" : "";
    primary.push(`WHEN ${slot} THEN ${sign}${table.primary}`);
    secondary.push(`WHEN ${slot} THEN ${sign}${table.secondary}`);
  });
  cards.forEach((card, slot) => {
    if (card.kind === "table") return;
    const includePoints = card.includePoints !== false;
    // Alone, the map reads the visits once for its points (when included) and
    // once for the countries, also when the country card can count those for it.
    groupReads += includePoints ? 2 : 1;
    if (includePoints) {
      rollups.push(`map_points_${slot} AS (
  SELECT ROUND(latitude, 3) AS latitude, ROUND(longitude, 3) AS longitude,
    country, region, region_code AS regionCode, city,
    MAX(latest_at) AS latest_at, SUM(pv) AS point_count
  FROM visit_groups
  WHERE latitude IS NOT NULL AND longitude IS NOT NULL
    AND ABS(latitude) <= 90 AND ABS(longitude) <= 180
  GROUP BY 1, 2, country, region, region_code, city
  ORDER BY latest_at DESC
  LIMIT ?
)`);
      bindings.push(card.pointLimit);
    }
    // The country card has the same totals, so read its rollup when it is here.
    const countrySlot = cards.findIndex(
      (other) => other.kind === "table" && other.table.selectExpr === "country",
    );
    const countries =
      countrySlot >= 0
        ? `card_rollup_${countrySlot}`
        : `map_country_rollup_${slot}`;
    if (countrySlot < 0) {
      rollups.push(rollup(countries, "country"));
      groupReads--;
    }
    rollups.push(`map_countries_${slot} AS (
  SELECT value, views, sessions, visitors FROM ${countries}
  ORDER BY views DESC, sessions DESC, value ASC
  LIMIT ${MAP_COUNTRY_LIMIT}
)`);
    // D1 allows five terms in a compound SELECT, so the map takes one of them.
    rollups.push(
      includePoints
        ? `map_rows_${slot} AS (
  SELECT country AS value, point_count AS views, latest_at AS sessions, NULL AS visitors,
    'point' AS rowKind, latitude, longitude, region, regionCode, city
  FROM map_points_${slot}
  UNION ALL
  SELECT value, views, sessions, visitors, 'count', NULL, NULL, NULL, NULL, NULL
  FROM map_countries_${slot}
)`
        : `map_rows_${slot} AS (
  SELECT value, views, sessions, visitors, 'count' AS rowKind,
    NULL AS latitude, NULL AS longitude, NULL AS region, NULL AS regionCode, NULL AS city
  FROM map_countries_${slot}
)`,
    );
    selects.push(
      `SELECT ${slot} AS slot, value, views, sessions, visitors${noTotalViews}, rowKind, latitude, longitude, region, regionCode, city FROM map_rows_${slot}`,
    );
    primary.push(
      `WHEN ${slot} THEN CASE rowKind WHEN 'point' THEN -sessions ELSE -views END`,
    );
    secondary.push(
      `WHEN ${slot} THEN CASE rowKind WHEN 'point' THEN 0 ELSE -sessions END`,
    );
  });
  if (source.filtered ? cards.length < 2 : groupReads < MIN_GROUP_READS)
    return null;

  const groupKeys = [
    "site_pk, session_id, visitor_id",
    ...keys.values(),
    ...(hasMapPoints
      ? ["latitude, longitude, country, region, region_code, city"]
      : []),
  ].join(", ");
  const groupColumns = [
    "site_pk, session_id, visitor_id",
    ...[...keys].map(([expression, name]) => `${expression} AS ${name}`),
    ...(hasMapPoints
      ? ["latitude, longitude, country, region, region_code, city"]
      : []),
  ].join(",\n    ");
  return {
    sql: `WITH
${source.ctes},
visit_groups AS MATERIALIZED (
  SELECT ${groupColumns},
    count(*) AS pv, MAX(started_at) AS latest_at
  FROM ${source.relation}
  GROUP BY ${groupKeys}
),
${rollups.join(",\n")}
SELECT * FROM (
${unionSelects(selects)}
)
ORDER BY slot ASC, CASE slot ${primary.join(" ")} END ASC, CASE slot ${secondary.join(" ")} END ASC, value ASC`,
    bindings,
  };
}
