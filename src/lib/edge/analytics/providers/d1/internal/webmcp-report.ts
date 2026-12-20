import type { WebMcpCallReport } from "@/lib/edge/analytics/contract/operation-results";
import type { Env } from "@/lib/edge/types";
import { safeToolKey, WEBMCP_EVENT_NAME } from "@/lib/events/webmcp";

import { buildEventFilteredSourceCte, queryD1All } from "./core-sources";
import type { FilterDocument, QueryWindow } from "./core-types";

export async function readWebMcpReport(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
): Promise<WebMcpCallReport> {
  const source = buildEventFilteredSourceCte(
    siteId,
    window,
    filters,
    { system: true, name: WEBMCP_EVENT_NAME },
    { materialize: true },
  );
  const rows = await queryD1All<{ kind: string; key: string; n: number }>(
    env,
    `${source.cte},
 calls AS MATERIALIZED (
 SELECT json_extract(e.properties_json,'$.toolKey') tool, json_extract(e.properties_json,'$.outcome') outcome,
 json_extract(e.properties_json,'$.durationMs') ms FROM filtered_events f JOIN events e ON f.event_pk=e.event_pk
 ), latency AS (
 SELECT ms,row_number() over(order by ms) pos,count(*) over() samples FROM calls WHERE typeof(ms)='integer' AND ms BETWEEN 0 AND 86400000
 ), tools AS (SELECT tool,count(*) n FROM calls GROUP BY tool ORDER BY n DESC,tool LIMIT 10)
 SELECT 'tool' kind,tool key,n FROM tools
 UNION ALL SELECT 'outcome',outcome,count(*) FROM calls GROUP BY outcome
 UNION ALL SELECT 'latency','samples',count(*) FROM latency
 UNION ALL SELECT 'latency','p50',ms FROM latency WHERE pos=(samples*50+99)/100
 UNION ALL SELECT 'latency','p95',ms FROM latency WHERE pos=(samples*95+99)/100`,
    source.bindings,
  );
  const value = (kind: string, key: string) =>
    rows.find((r) => r.kind === kind && r.key === key)?.n;
  const outcomes = {
    success: value("outcome", "success") ?? 0,
    failure: value("outcome", "failure") ?? 0,
    cancelled: value("outcome", "cancelled") ?? 0,
    unknown: value("outcome", "unknown") ?? 0,
  };
  const known = outcomes.success + outcomes.failure;
  return {
    calls: known + outcomes.cancelled + outcomes.unknown,
    outcomes,
    failureRate: known ? outcomes.failure / known : null,
    durationSamples: value("latency", "samples") ?? 0,
    p50Ms: value("latency", "p50") ?? null,
    p95Ms: value("latency", "p95") ?? null,
    tools: rows
      .filter((r) => r.kind === "tool" && safeToolKey(r.key))
      .map((r) => ({ key: r.key, calls: r.n }))
      .sort((a, b) => b.calls - a.calls || (a.key < b.key ? -1 : 1)),
  };
}
