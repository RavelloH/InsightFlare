import { activePlugins } from "@insightflare/sdk-config/plugin-settings";
import { systemEventRegistry } from "@insightflare/sdk-core/registry";

import type { OfficialAnalysis } from "@/lib/custom-dashboards/presets/official-analyses";
import { createDatabaseRuntime } from "@/lib/db";
import { parseEventKey } from "@/lib/edge/analytics/contract/event-identity";
import { readSiteTrackingConfig } from "@/lib/edge/sites/settings-store";
import type { Env } from "@/lib/edge/types";

type CollectionStatus = "on" | "off" | "partial" | "unknown";
type HistoryStatus = "present" | "absent" | "unknown" | "unavailable";

interface ObservationTime {
  readonly atMs: number;
  readonly precision: "event" | "hour";
}

interface History {
  readonly history: HistoryStatus;
  readonly latest?: ObservationTime;
}

export interface OfficialAnalysisStatus extends History {
  readonly collection: CollectionStatus;
}

interface HistoryRow {
  readonly latestEventMs: number | null;
  readonly hourBucket: number | null;
  readonly eventCount: number | null;
  readonly trustedHour: number;
}

const HOUR_MS = 3_600_000;

/** A fixed number of seeks per registry target. Looking beyond one untrusted
 * rollup could scan a site's history; that target's coverage stays unknown. */
const HISTORY_SQL = `WITH site AS (
    SELECT site_pk FROM site_identities WHERE site_id = ?
  ), identities AS (
    SELECT s.site_pk,
      coalesce(json_extract(t.value, '$.id'), (
        SELECT name.id FROM event_names AS name
        WHERE name.owner_scope = s.site_pk
          AND name.name = json_extract(t.value, '$.name')
      )) AS event_name_id
    FROM site AS s CROSS JOIN json_each(?) AS t
  )
  SELECT
    (SELECT event.occurred_at FROM events AS event
     WHERE event.site_pk = i.site_pk AND event.event_name_id = i.event_name_id
     ORDER BY event.occurred_at DESC LIMIT 1) AS latestEventMs,
    rollup.hour_bucket AS hourBucket,
    rollup.event_count AS eventCount,
    CASE WHEN rollup.count_complete = 1 AND dirty.hour_bucket IS NULL
      THEN 1 ELSE 0 END AS trustedHour
  FROM identities AS i
  LEFT JOIN event_hourly_rollups AS rollup
    ON rollup.site_pk = i.site_pk AND rollup.event_name_id = i.event_name_id
    AND rollup.hour_bucket = (
      SELECT latest.hour_bucket FROM event_hourly_rollups AS latest
      WHERE latest.site_pk = i.site_pk AND latest.event_name_id = i.event_name_id
      ORDER BY latest.hour_bucket DESC LIMIT 1
    )
  LEFT JOIN event_dirty_hours AS dirty
    ON dirty.site_pk = rollup.site_pk AND dirty.hour_bucket = rollup.hour_bucket`;

function eventIdentities(analysis: OfficialAnalysis) {
  return analysis.eventKeys.map((key) => {
    const event = parseEventKey(key);
    if (!event) throw new Error("Invalid official event identity");
    if (!event.system) return { name: event.name };
    const definition = systemEventRegistry.get(event.name);
    if (definition?.kind !== "observation")
      throw new Error("Invalid official observation");
    return { id: definition.id };
  });
}

async function readHistory(
  env: Env,
  siteId: string,
  analysis: OfficialAnalysis,
): Promise<History> {
  const result = await createDatabaseRuntime(env.DB).all<HistoryRow>({
    sql: HISTORY_SQL,
    bindings: [siteId, JSON.stringify(eventIdentities(analysis))],
    tag: "official-analysis.history",
  });
  if (!result.success) return { history: "unavailable" };

  let latest: ObservationTime | undefined;
  let incomplete = false;
  for (const row of result.results) {
    if (
      row.latestEventMs !== null &&
      (!latest || row.latestEventMs >= latest.atMs)
    ) {
      latest = { atMs: row.latestEventMs, precision: "event" };
    }
    if (row.hourBucket === null) continue;
    if (row.trustedHour !== 1 || !row.eventCount) {
      incomplete = true;
      continue;
    }
    const hour = row.hourBucket * HOUR_MS;
    if (!latest || hour > latest.atMs) {
      latest = { atMs: hour, precision: "hour" };
    }
  }
  if (latest) return { history: "present", ...(incomplete ? {} : { latest }) };
  return { history: incomplete ? "unknown" : "absent" };
}

async function readCollection(
  env: Env,
  siteId: string,
  analysis: OfficialAnalysis,
): Promise<CollectionStatus> {
  const settings = await readSiteTrackingConfig(env, siteId);
  if (!settings?.siteDomain) return "unknown";
  const active = activePlugins(settings.plugins);
  const enabled = analysis.plugins.filter((plugin) => Boolean(active[plugin]));
  if (enabled.length === 0) return "off";
  return enabled.length === analysis.plugins.length ? "on" : "partial";
}

/** Called by a private host after it authorizes the requested project. Producer
 * selection is separate from retained observation evidence and report filters. */
export async function readOfficialAnalysisStatus(
  env: Env,
  siteId: string,
  analysis: OfficialAnalysis,
): Promise<OfficialAnalysisStatus> {
  if (import.meta.env.VITE_DEMO_MODE === "1")
    return { collection: "unknown", history: "unknown" };

  const [history, collection] = await Promise.all([
    readHistory(env, siteId, analysis).catch(() => ({
      history: "unavailable" as const,
    })),
    readCollection(env, siteId, analysis).catch(() => "unknown" as const),
  ]);
  return { ...history, collection };
}
