import { SITE_SEARCH_REPORT_NAME } from "@/lib/dashboard/site-search-report-key";
import type { SiteSearchReport } from "@/lib/edge/analytics/contract/operation-results";
import type { Env } from "@/lib/edge/types";

import { buildEventFilteredSourceCte, queryD1All } from "./core-sources";
import type { FilterDocument, QueryWindow } from "./core-types";

export async function readSiteSearchReport(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
): Promise<SiteSearchReport> {
  const source = buildEventFilteredSourceCte(
    siteId,
    window,
    filters,
    { system: true, name: SITE_SEARCH_REPORT_NAME },
    { materialize: true },
  );
  const rows = await queryD1All<{
    kind: "state" | "alias";
    value: string;
    count: number;
  }>(
    env,
    `${source.cte},
 search AS MATERIALIZED (
  SELECT json_extract(e.properties_json,'$.method') AS method,
         json_extract(e.properties_json,'$.state') AS state,
         CASE WHEN json_type(e.properties_json,'$.resultCount') = 'integer'
              THEN json_extract(e.properties_json,'$.resultCount') END AS result_count,
         CASE WHEN json_type(e.properties_json,'$.query') = 'text'
              THEN json_extract(e.properties_json,'$.query') END AS alias
  FROM filtered_events f JOIN events e ON e.event_pk=f.event_pk
 ),
 states AS (
  SELECT CASE
    WHEN method IN ('app','form') AND state='no_results' AND result_count=0 THEN 'no_results'
    WHEN method IN ('app','form') AND state='results' AND result_count BETWEEN 1 AND 10000 THEN 'results'
    ELSE 'unknown'
  END AS value FROM search
 ),
 aliases AS (
  SELECT alias AS value, count(*) AS count FROM search
   WHERE method IN ('app','form') AND length(alias) BETWEEN 2 AND 62
     AND alias NOT GLOB '*[^a-z_]*'
     AND substr(alias,1,1) <> '_'
     AND substr(alias,-1,1) <> '_'
     AND instr(alias,'__')=0
     AND length(alias) - length(replace(alias,'_','')) <= 2
   GROUP BY alias ORDER BY count DESC, alias LIMIT 10
 )
 SELECT 'state' AS kind,value,count(*) AS count FROM states GROUP BY value
 UNION ALL SELECT 'alias',value,count FROM aliases`,
    source.bindings,
  );
  const count = (value: string) =>
    rows.find((r) => r.kind === "state" && r.value === value)?.count ?? 0;
  const results = count("results");
  const noResults = count("no_results");
  const unknown = count("unknown");
  const known = results + noResults;
  return {
    searches: known + unknown,
    results,
    noResults,
    unknown,
    noResultRate: known > 0 ? noResults / known : null,
    aliases: rows.flatMap((row) =>
      row.kind === "alias" &&
      /^[a-z]{2,20}(?:_[a-z]{2,20}){0,2}$/.test(row.value)
        ? [{ key: row.value, searches: row.count }]
        : [],
    ),
  };
}
