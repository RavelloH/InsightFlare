import type { FormFieldReport } from "@/lib/edge/analytics/contract/operation-results";
import type { Env } from "@/lib/edge/types";
import { safeObservationKey } from "@/lib/events/form-copy-observations";

import { buildEventFilteredSourceCte, queryD1All } from "./core-sources";
import type { FilterDocument, QueryWindow } from "./core-types";

/** Only exact registered and already eligible summaries; never joins raw page/visitor evidence. */
export async function readFormFieldReport(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
): Promise<FormFieldReport> {
  const source = buildEventFilteredSourceCte(
    siteId,
    window,
    filters,
    { system: true, name: "#form_field" },
    { materialize: true },
  );
  const rows = await queryD1All<{
    kind: "total" | "field";
    formKey: string | null;
    fieldKey: string | null;
    observed: number;
    avgInteractions: number | null;
    changed: number;
    unchanged: number;
    passed: number;
    failed: number;
    b0: number;
    b1: number;
    b2: number;
    b3: number;
    bUnknown: number;
  }>(
    env,
    `${source.cte},
 measurements AS MATERIALIZED (
   SELECT json_extract(e.properties_json,'$.formKey') formKey,
     json_extract(e.properties_json,'$.fieldKey') fieldKey,
     CASE WHEN json_type(e.properties_json,'$.interactionCount')='integer'
      AND json_extract(e.properties_json,'$.interactionCount') BETWEEN 1 AND 1000
      THEN json_extract(e.properties_json,'$.interactionCount') END interactions,
     CASE WHEN json_type(e.properties_json,'$.focusDurationMs')='integer'
      AND json_extract(e.properties_json,'$.focusDurationMs') BETWEEN 0 AND 86400000
      THEN json_extract(e.properties_json,'$.focusDurationMs') END focus,
     json_type(e.properties_json,'$.changed') changed,
     json_type(e.properties_json,'$.valid') valid
   FROM filtered_events f JOIN events e ON e.event_pk=f.event_pk
 ), top_fields AS (
   SELECT formKey,fieldKey,count(*) observed,avg(interactions) avgInteractions
   FROM measurements WHERE typeof(formKey)='text' AND typeof(fieldKey)='text'
   GROUP BY formKey,fieldKey ORDER BY observed DESC,formKey,fieldKey LIMIT 20
 )
 SELECT 'total' kind,NULL formKey,NULL fieldKey,count(*) observed,avg(interactions) avgInteractions,
   count(CASE WHEN changed='true' THEN 1 END) changed,count(CASE WHEN changed='false' THEN 1 END) unchanged,
   count(CASE WHEN valid='true' THEN 1 END) passed,count(CASE WHEN valid='false' THEN 1 END) failed,
   count(CASE WHEN focus<1000 THEN 1 END) b0,
   count(CASE WHEN focus>=1000 AND focus<5000 THEN 1 END) b1,
   count(CASE WHEN focus>=5000 AND focus<30000 THEN 1 END) b2,
   count(CASE WHEN focus>=30000 THEN 1 END) b3,
   count(CASE WHEN focus IS NULL THEN 1 END) bUnknown
 FROM measurements
 UNION ALL
 SELECT 'field',formKey,fieldKey,observed,avgInteractions,0,0,0,0,0,0,0,0,0 FROM top_fields`,
    source.bindings,
  );
  const t = rows.find((r) => r.kind === "total");
  const observed = t?.observed ?? 0,
    changed = t?.changed ?? 0,
    unchanged = t?.unchanged ?? 0,
    passed = t?.passed ?? 0,
    failed = t?.failed ?? 0;
  return {
    observed,
    interacted: t?.avgInteractions ?? null,
    changed,
    unchanged,
    unknownChanged: observed - changed - unchanged,
    passed,
    failed,
    unknownValidity: observed - passed - failed,
    focusBuckets: [
      t?.b0 ?? 0,
      t?.b1 ?? 0,
      t?.b2 ?? 0,
      t?.b3 ?? 0,
      t?.bUnknown ?? 0,
    ],
    fields: rows.flatMap((r) =>
      r.kind === "field" &&
      safeObservationKey(r.formKey) &&
      safeObservationKey(r.fieldKey)
        ? [
            {
              formKey: r.formKey,
              fieldKey: r.fieldKey,
              observed: r.observed,
              avgInteractions: r.avgInteractions,
            },
          ]
        : [],
    ),
  };
}
