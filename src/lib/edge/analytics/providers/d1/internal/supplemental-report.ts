import {
  SUPPLEMENTAL_EVENT_REPORTS,
  type SupplementalEventReport,
  type SupplementalRank,
  type SupplementalReportKind,
} from "@/lib/edge/analytics/contract/supplemental-event-report";
import type { Env } from "@/lib/edge/types";

import { buildEventFilteredSourceCte, queryD1All } from "./core-sources";
import type { FilterDocument, QueryWindow } from "./core-types";

type Row = { dimension: string; value: string | null; n: number | null };
export async function readSupplementalEventReport(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  kind: SupplementalReportKind,
): Promise<SupplementalEventReport> {
  const { name, id } = SUPPLEMENTAL_EVENT_REPORTS[kind];
  const source = buildEventFilteredSourceCte(
    siteId,
    window,
    filters,
    { system: true, name },
    { materialize: true },
  );
  // Paths and dimensions are fixed to the server-owned schema. Never select
  // contextual URLs, DOM values or the complete JSON object into report rows.
  const select =
    kind === "engagement"
      ? "json_extract(p,'$.activeMs') a,json_extract(p,'$.visibleMs') v,json_extract(p,'$.endReason') reason,json_extract(p,'$.method') method"
      : kind === "anchorNavigation"
        ? "json_extract(p,'$.anchorKey') symbol,json_extract(p,'$.method') method,json_extract(p,'$.action') action"
        : "json_extract(p,'$.componentKey') symbol,json_extract(p,'$.componentType') component_type,json_extract(p,'$.action') action,json_extract(p,'$.optionKey') option_key";
  const forSymbol = (value: "symbol" | "option_key") =>
    `typeof(${value})='text' AND length(${value}) BETWEEN 1 AND 64 AND ${value} GLOB '[A-Za-z]*' AND ${value} NOT GLOB '*[^A-Za-z0-9_-]*' AND lower(${value}) NOT IN('prototype','constructor')`;
  function ranking(dimension: string, value: string, condition: string) {
    return `SELECT * FROM (SELECT '${dimension}' AS dimension,${value} AS value,count(*) AS n FROM facts WHERE ${condition} GROUP BY ${value} ORDER BY n DESC,value LIMIT 10)`;
  }
  const common = `SELECT 'total' AS dimension,NULL AS value,count(*) AS n FROM facts`;
  const aggregates =
    kind === "engagement"
      ? [
          `SELECT 'segments',NULL,count(*) FROM valid`,
          `SELECT 'active',NULL,sum(a) FROM valid`,
          `SELECT 'visible',NULL,sum(v) FROM valid`,
          `SELECT 'reason',reason,count(*) FROM valid WHERE reason IN ('hidden','route','leave','manual') GROUP BY reason`,
        ]
      : [
          ranking("key", "symbol", forSymbol("symbol")),
          kind === "anchorNavigation"
            ? ranking("method", "method", "method IN('link','keyboard','app')")
            : ranking(
                "type",
                "component_type",
                "component_type IN('tab','accordion','dialog','dropdown','drawer','other')",
              ),
          kind === "anchorNavigation"
            ? ranking("action", "action", "action IN('navigate','back_to_top')")
            : ranking(
                "action",
                "action",
                "action IN('open','close','select','expand','collapse')",
              ),
          ...(kind === "uiInteraction"
            ? [ranking("option", "option_key", forSymbol("option_key"))]
            : []),
        ];
  const rows = await queryD1All<Row>(
    env,
    `${source.cte},
 properties AS (SELECT CASE WHEN json_valid(e.properties_json) THEN e.properties_json ELSE '{}' END p
 FROM filtered_events f JOIN events e ON e.event_pk=f.event_pk WHERE e.event_name_id=? AND e.source='browser'),
 facts AS MATERIALIZED (SELECT ${select} FROM properties)
 ${kind === "engagement" ? ",valid AS MATERIALIZED (SELECT a,v,reason FROM facts WHERE method='activity_timeout' AND reason IN ('hidden','route','leave','manual') AND typeof(a)='integer' AND typeof(v)='integer' AND a BETWEEN 1 AND v AND v BETWEEN 1 AND 86400000)" : ""}
 ${[common, ...aggregates].join(" UNION ALL ")}`,
    [...source.bindings, id],
  );
  const value = (dimension: string) =>
    rows.find((row) => row.dimension === dimension)?.n ?? null;
  const rank = (dimension: string): SupplementalRank[] =>
    rows
      .flatMap((row) =>
        row.dimension === dimension && row.value !== null && row.n !== null
          ? [{ value: row.value, events: row.n }]
          : [],
      )
      .sort((a, b) => b.events - a.events || (a.value < b.value ? -1 : 1));
  switch (kind) {
    case "engagement": {
      const activeMs = value("active"),
        visibleMs = value("visible");
      return {
        kind,
        segments: value("total") ?? 0,
        validSegments: value("segments") ?? 0,
        activeMs,
        visibleMs,
        activeRatio:
          activeMs !== null && visibleMs !== null && visibleMs > 0
            ? activeMs / visibleMs
            : null,
        endReasons: rank("reason"),
      };
    }
    case "anchorNavigation":
      return {
        kind,
        navigations: value("total") ?? 0,
        anchors: rank("key"),
        methods: rank("method"),
        actions: rank("action"),
      };
    case "uiInteraction":
      return {
        kind,
        changes: value("total") ?? 0,
        components: rank("key"),
        types: rank("type"),
        actions: rank("action"),
        options: rank("option"),
      };
  }
}
