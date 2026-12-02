import {
  type DurationFinalization,
  REALTIME_DURATION_FINALIZED,
} from "@/lib/realtime/duration-projection";
import {
  COMPACT_SNAPSHOT_PROTOCOL,
  encodeCompactRealtimeSnapshot,
  type RealtimeSnapshotProtocol,
  WS_SNAPSHOT_BYTES_LIMIT,
  WS_SNAPSHOT_EVENT_LIMIT,
  WS_SNAPSHOT_VISIT_LIMIT,
} from "@/lib/realtime/snapshot-codec";
import { REALTIME_BASELINE_SNAPSHOT_OVERLAP_MS } from "@/lib/realtime/types";

import {
  ACTIVE_NOW_WINDOW_MS,
  RECENT_EVENT_QUERY_SCAN_LIMIT,
  RECENT_EVENT_RETENTION_MS,
  WS_PRESENCE_LEAVE_EVENT,
} from "./constants";
import {
  type RealtimeSnapshotRecord,
  toRealtimePayload,
  toRealtimeVisitPayload,
} from "./normalize";
import type { SqlBinding } from "./sql";
import type { SqlReader, VisitRow } from "./types";
import { readWebSocketLease } from "./websocket-support";
type RealtimeContext = Pick<SqlReader, "sqlAll">;
export function snapshotQueryParams(url: URL): {
  fromMs: number;
  toMs: number;
  limit: number;
} {
  const fromMsRaw = Number(url.searchParams.get("from") || "0");
  const toMsRaw = Number(url.searchParams.get("to") || String(Date.now()));
  const limitRaw = Number(url.searchParams.get("limit") || "5000");

  const fromMs = Number.isFinite(fromMsRaw)
    ? Math.max(0, Math.floor(fromMsRaw))
    : 0;
  const toMs = Number.isFinite(toMsRaw)
    ? Math.max(fromMs, Math.floor(toMsRaw))
    : Date.now();
  const limit = Number.isFinite(limitRaw)
    ? Math.min(RECENT_EVENT_QUERY_SCAN_LIMIT, Math.max(1, Math.floor(limitRaw)))
    : 5000;

  return { fromMs, toMs, limit };
}
export function readRecentRealtimeEvents(
  context: Pick<SqlReader, "sqlAll">,
  fromMs: number,
  toMs: number,
  limit?: number,
  narrowCandidates = false,
): Array<Record<string, unknown>> {
  const narrow = narrowCandidates && typeof limit === "number";
  const limitClause =
    typeof limit === "number" && !narrow ? "\n        LIMIT ?\n      " : "";
  const bindings: SqlBinding[] = [fromMs, toMs, fromMs, toMs, fromMs, toMs];
  if (typeof limit === "number") {
    bindings.push(limit);
  }

  // Materialize only row identifiers and ordering keys before fetching wide
  // payloads and evaluating previous-visit lookups. This bounds projection,
  // not the underlying scan of unindexed started_at / ended_at predicates.
  const candidates = narrow
    ? `WITH candidates AS MATERIALIZED (
      SELECT rowid AS row_id, 0 AS source, started_at AS event_at, 1 AS priority
      FROM buffered_visits WHERE started_at BETWEEN ? AND ?
      UNION ALL
      SELECT rowid, 1, occurred_at, CASE WHEN event_name = '${WS_PRESENCE_LEAVE_EVENT}' THEN 0 ELSE 1 END FROM buffered_custom_events
      WHERE occurred_at BETWEEN ? AND ?
      UNION ALL
      SELECT rowid, 2, ended_at, 0 FROM buffered_visits
      WHERE status NOT IN ('open', 'hidden_pending')
        AND ended_at IS NOT NULL AND ended_at BETWEEN ? AND ?
      ORDER BY event_at DESC, priority DESC, source ASC, row_id ASC
      LIMIT ?
    )`
    : "";
  const rows = context.sqlAll<RealtimeSnapshotRecord>(
    `
      ${candidates}
      SELECT
        id,
        eventType,
        eventKind,
        eventAt,
        siteId,
        traceId,
        receivedAt,
        sequence,
        eventName,
        eventDataJson,
        visitId,
        sessionId,
        startedAt,
        previousVisitId,
        previousVisitStartedAt,
        pathname,
        queryString,
        hash,
        title,
        hostname,
        referrerUrl,
        referrerHost,
        utmSource,
        utmMedium,
        utmCampaign,
        utmTerm,
        utmContent,
        visitorId,
        userId,
        userName,
        isEU,
        country,
        region,
        regionCode,
        city,
        continent,
        postalCode,
        metroCode,
        timezone,
        organization,
        uaRaw,
        browser,
        browserVersion,
        os,
        osVersion,
        deviceType,
        screenWidth,
        screenHeight,
        language,
        status,
        hiddenAt,
        endedAt,
        finalizedAt,
        durationMs,
        durationSource,
        exitReason,
        leaveAt,
        performanceVisitId,
        performance,
        visibilityState,
        latitude,
        longitude
      FROM (
        SELECT
          visit_id AS id,
          'visit' AS eventType,
          'pageview' AS eventKind,
          started_at AS eventAt,
          site_id AS siteId,
          '' AS traceId,
          NULL AS receivedAt,
          NULL AS sequence,
          '' AS eventName,
          NULL AS eventDataJson,
          visit_id AS visitId,
          session_id AS sessionId,
          started_at AS startedAt,
          COALESCE(
            (
              SELECT previous.visit_id
              FROM buffered_visits previous
              WHERE previous.site_id = v.site_id
                AND previous.session_id = v.session_id
                AND previous.started_at < v.started_at
              ORDER BY previous.started_at DESC, previous.visit_id DESC
              LIMIT 1
            ),
            ''
          ) AS previousVisitId,
          (
            SELECT previous.started_at
            FROM buffered_visits previous
            WHERE previous.site_id = v.site_id
              AND previous.session_id = v.session_id
              AND previous.started_at < v.started_at
            ORDER BY previous.started_at DESC, previous.visit_id DESC
            LIMIT 1
          ) AS previousVisitStartedAt,
          pathname,
          query_string AS queryString,
          hash_fragment AS hash,
          title,
          hostname,
          referrer_url AS referrerUrl,
          referrer_host AS referrerHost,
          utm_source AS utmSource,
          utm_medium AS utmMedium,
          utm_campaign AS utmCampaign,
          utm_term AS utmTerm,
          utm_content AS utmContent,
          visitor_id AS visitorId,
          user_id AS userId,
          user_name AS userName,
          is_eu AS isEU,
          country,
          region,
          region_code AS regionCode,
          city,
          continent,
          postal_code AS postalCode,
          metro_code AS metroCode,
          timezone,
          as_organization AS organization,
          ua_raw AS uaRaw,
          browser,
          browser_version AS browserVersion,
          os,
          os_version AS osVersion,
          device_type AS deviceType,
          screen_width AS screenWidth,
          screen_height AS screenHeight,
          language,
          status,
          hidden_at AS hiddenAt,
          ended_at AS endedAt,
          finalized_at AS finalizedAt,
          duration_ms AS durationMs,
          duration_source AS durationSource,
          exit_reason AS exitReason,
          ended_at AS leaveAt,
          '' AS performanceVisitId,
          CASE
            WHEN perf_ttfb_ms IS NULL AND perf_fcp_ms IS NULL
              AND perf_lcp_ms IS NULL AND perf_cls IS NULL AND perf_inp_ms IS NULL
              THEN NULL
            ELSE json_object(
              'ttfb', perf_ttfb_ms,
              'fcp', perf_fcp_ms,
              'lcp', perf_lcp_ms,
              'cls', perf_cls,
              'inp', perf_inp_ms
            )
          END AS performance,
          CASE
            WHEN status = 'hidden_pending' THEN 'hidden'
            WHEN status = 'open' THEN 'visible'
            ELSE ''
          END AS visibilityState,
          latitude,
          longitude${narrow ? ", 0 AS sourceOrder, v.rowid AS rowOrder" : ""}
        FROM buffered_visits v
        WHERE ${narrow ? "v.rowid IN (SELECT row_id FROM candidates WHERE source = 0)" : "started_at BETWEEN ? AND ?"}
        UNION ALL
        SELECT
          event_id AS id,
          event_name AS eventType,
          'custom_event' AS eventKind,
          occurred_at AS eventAt,
          e.site_id AS siteId,
          '' AS traceId,
          e.received_at AS receivedAt,
          e.sequence AS sequence,
          e.event_name AS eventName,
          e.event_data_json AS eventDataJson,
          COALESCE(v.visit_id, '') AS visitId,
          COALESCE(v.session_id, '') AS sessionId,
          v.started_at AS startedAt,
          COALESCE(
            (
              SELECT previous.visit_id
              FROM buffered_visits previous
              WHERE previous.site_id = v.site_id
                AND previous.session_id = v.session_id
                AND previous.started_at < v.started_at
              ORDER BY previous.started_at DESC, previous.visit_id DESC
              LIMIT 1
            ),
            ''
          ) AS previousVisitId,
          (
            SELECT previous.started_at
            FROM buffered_visits previous
            WHERE previous.site_id = v.site_id
              AND previous.session_id = v.session_id
              AND previous.started_at < v.started_at
            ORDER BY previous.started_at DESC, previous.visit_id DESC
            LIMIT 1
          ) AS previousVisitStartedAt,
          COALESCE(v.pathname, '') AS pathname,
          COALESCE(v.query_string, '') AS queryString,
          COALESCE(v.hash_fragment, '') AS hash,
          COALESCE(v.title, '') AS title,
          COALESCE(v.hostname, '') AS hostname,
          COALESCE(v.referrer_url, '') AS referrerUrl,
          COALESCE(v.referrer_host, '') AS referrerHost,
          COALESCE(v.utm_source, '') AS utmSource,
          COALESCE(v.utm_medium, '') AS utmMedium,
          COALESCE(v.utm_campaign, '') AS utmCampaign,
          COALESCE(v.utm_term, '') AS utmTerm,
          COALESCE(v.utm_content, '') AS utmContent,
          COALESCE(v.visitor_id, '') AS visitorId,
          COALESCE(NULLIF(e.user_id, ''), v.user_id, '') AS userId,
          COALESCE(v.user_name, '') AS userName,
          v.is_eu AS isEU,
          COALESCE(v.country, '') AS country,
          COALESCE(v.region, '') AS region,
          COALESCE(v.region_code, '') AS regionCode,
          COALESCE(v.city, '') AS city,
          COALESCE(v.continent, '') AS continent,
          COALESCE(v.postal_code, '') AS postalCode,
          COALESCE(v.metro_code, '') AS metroCode,
          COALESCE(v.timezone, '') AS timezone,
          COALESCE(v.as_organization, '') AS organization,
          COALESCE(v.ua_raw, '') AS uaRaw,
          COALESCE(v.browser, '') AS browser,
          COALESCE(v.browser_version, '') AS browserVersion,
          COALESCE(v.os, '') AS os,
          COALESCE(v.os_version, '') AS osVersion,
          COALESCE(v.device_type, '') AS deviceType,
          v.screen_width AS screenWidth,
          v.screen_height AS screenHeight,
          COALESCE(v.language, '') AS language,
          COALESCE(v.status, '') AS status,
          v.hidden_at AS hiddenAt,
          v.ended_at AS endedAt,
          v.finalized_at AS finalizedAt,
          v.duration_ms AS durationMs,
          COALESCE(v.duration_source, '') AS durationSource,
          COALESCE(v.exit_reason, '') AS exitReason,
          v.ended_at AS leaveAt,
          '' AS performanceVisitId,
          CASE
            WHEN v.perf_ttfb_ms IS NULL AND v.perf_fcp_ms IS NULL
              AND v.perf_lcp_ms IS NULL AND v.perf_cls IS NULL AND v.perf_inp_ms IS NULL
              THEN NULL
            ELSE json_object(
              'ttfb', v.perf_ttfb_ms,
              'fcp', v.perf_fcp_ms,
              'lcp', v.perf_lcp_ms,
              'cls', v.perf_cls,
              'inp', v.perf_inp_ms
            )
          END AS performance,
          CASE
            WHEN v.status = 'hidden_pending' THEN 'hidden'
            WHEN v.status = 'open' THEN 'visible'
            ELSE ''
          END AS visibilityState,
          v.latitude AS latitude,
          v.longitude AS longitude${narrow ? ", 1 AS sourceOrder, e.rowid AS rowOrder" : ""}
        FROM buffered_custom_events e
        LEFT JOIN buffered_visits v
          ON v.site_id = e.site_id
         AND v.visit_id = e.visit_id
        WHERE ${narrow ? "e.rowid IN (SELECT row_id FROM candidates WHERE source = 1)" : "e.occurred_at BETWEEN ? AND ?"}
        UNION ALL
        SELECT
          'leave:' || visit_id AS id,
          '${WS_PRESENCE_LEAVE_EVENT}' AS eventType,
          'leave' AS eventKind,
          ended_at AS eventAt,
          site_id AS siteId,
          '' AS traceId,
          NULL AS receivedAt,
          NULL AS sequence,
          '' AS eventName,
          NULL AS eventDataJson,
          visit_id AS visitId,
          session_id AS sessionId,
          started_at AS startedAt,
          COALESCE(
            (
              SELECT previous.visit_id
              FROM buffered_visits previous
              WHERE previous.site_id = v.site_id
                AND previous.session_id = v.session_id
                AND previous.started_at < v.started_at
              ORDER BY previous.started_at DESC, previous.visit_id DESC
              LIMIT 1
            ),
            ''
          ) AS previousVisitId,
          (
            SELECT previous.started_at
            FROM buffered_visits previous
            WHERE previous.site_id = v.site_id
              AND previous.session_id = v.session_id
              AND previous.started_at < v.started_at
            ORDER BY previous.started_at DESC, previous.visit_id DESC
            LIMIT 1
          ) AS previousVisitStartedAt,
          pathname,
          query_string AS queryString,
          hash_fragment AS hash,
          title,
          hostname,
          referrer_url AS referrerUrl,
          referrer_host AS referrerHost,
          utm_source AS utmSource,
          utm_medium AS utmMedium,
          utm_campaign AS utmCampaign,
          utm_term AS utmTerm,
          utm_content AS utmContent,
          visitor_id AS visitorId,
          user_id AS userId,
          user_name AS userName,
          is_eu AS isEU,
          country,
          region,
          region_code AS regionCode,
          city,
          continent,
          postal_code AS postalCode,
          metro_code AS metroCode,
          timezone,
          as_organization AS organization,
          ua_raw AS uaRaw,
          browser,
          browser_version AS browserVersion,
          os,
          os_version AS osVersion,
          device_type AS deviceType,
          screen_width AS screenWidth,
          screen_height AS screenHeight,
          language,
          status,
          hidden_at AS hiddenAt,
          ended_at AS endedAt,
          finalized_at AS finalizedAt,
          duration_ms AS durationMs,
          duration_source AS durationSource,
          exit_reason AS exitReason,
          ended_at AS leaveAt,
          '' AS performanceVisitId,
          CASE
            WHEN perf_ttfb_ms IS NULL AND perf_fcp_ms IS NULL
              AND perf_lcp_ms IS NULL AND perf_cls IS NULL AND perf_inp_ms IS NULL
              THEN NULL
            ELSE json_object(
              'ttfb', perf_ttfb_ms,
              'fcp', perf_fcp_ms,
              'lcp', perf_lcp_ms,
              'cls', perf_cls,
              'inp', perf_inp_ms
            )
          END AS performance,
          '' AS visibilityState,
          latitude,
          longitude${narrow ? ", 2 AS sourceOrder, v.rowid AS rowOrder" : ""}
        FROM buffered_visits v
        WHERE ${narrow ? "v.rowid IN (SELECT row_id FROM candidates WHERE source = 2)" : "status NOT IN ('open', 'hidden_pending') AND ended_at IS NOT NULL AND ended_at BETWEEN ? AND ?"}
      )
      ORDER BY eventAt DESC
             , CASE
                 WHEN eventType = '${WS_PRESENCE_LEAVE_EVENT}' THEN 0
                 ELSE 1
               END DESC${narrow ? ", sourceOrder ASC, rowOrder ASC" : ""}${limitClause}
    `,
    ...bindings,
  );
  return rows.map((row) => toRealtimePayload(row));
}
const ACTIVE_REALTIME_VISIT_COLUMNS = `
  v.visit_id AS visitId,
  v.status,
  v.site_id AS siteId,
  v.visitor_id AS visitorId,
  v.user_id AS userId,
  v.user_name AS userName,
  v.session_id AS sessionId,
  v.started_at AS startedAt,
  v.last_activity_at AS lastActivityAt,
  v.pathname,
  v.query_string AS queryString,
  v.hash_fragment AS hashFragment,
  v.hostname,
  v.title,
  v.referrer_url AS referrerUrl,
  v.referrer_host AS referrerHost,
  v.utm_source AS utmSource,
  v.utm_medium AS utmMedium,
  v.utm_campaign AS utmCampaign,
  v.utm_term AS utmTerm,
  v.utm_content AS utmContent,
  v.is_eu AS isEU,
  v.country,
  v.region,
  v.region_code AS regionCode,
  v.city,
  v.continent,
  v.latitude,
  v.longitude,
  v.postal_code AS postalCode,
  v.metro_code AS metroCode,
  v.timezone,
  v.as_organization AS asOrganization,
  v.ua_raw AS uaRaw,
  v.browser,
  v.browser_version AS browserVersion,
  v.os,
  v.os_version AS osVersion,
  v.device_type AS deviceType,
  v.screen_width AS screenWidth,
  v.screen_height AS screenHeight,
  v.language,
  v.hidden_at AS hiddenAt,
  v.ended_at AS endedAt,
  v.finalized_at AS finalizedAt,
  v.duration_ms AS durationMs,
  v.duration_source AS durationSource,
  v.exit_reason AS exitReason,
  v.perf_ttfb_ms AS perfTtfbMs,
  v.perf_fcp_ms AS perfFcpMs,
  v.perf_lcp_ms AS perfLcpMs,
  v.perf_cls AS perfCls,
  v.perf_inp_ms AS perfInpMs
`;

type ActiveRealtimeVisitRow = VisitRow & {
  lastActivityAt: number;
  visitId: string | null;
};

export function readActiveRealtimeVisits(
  context: Pick<SqlReader, "sqlAll">,
  cutoffMs: number,
  limit?: number,
): Array<Record<string, unknown>> {
  const rows = context.sqlAll<ActiveRealtimeVisitRow>(
    `
      SELECT ${ACTIVE_REALTIME_VISIT_COLUMNS}
      FROM buffered_visits v
      WHERE v.status = 'open'
        AND v.last_activity_at >= ?
      ORDER BY v.last_activity_at DESC, v.started_at DESC${typeof limit === "number" ? " LIMIT ?" : ""}
    `,
    cutoffMs,
    ...(typeof limit === "number" ? [limit] : []),
  );
  return rows.map((row) => toRealtimeVisitPayload(row));
}

/**
 * Snapshot-only completeness probe. It reuses the existing active-visits
 * statement and the existing dirty/flush index; no ingest writes, indexes,
 * alarms or persisted analysis state are added. The cutoff must cover the
 * historical prefix. Probe at most 1001 dirty candidates; exhaustion is
 * unknown, not evidence of a clean historical prefix.
 */
export function readActiveRealtimeVisitsWithCoverage(
  context: Pick<SqlReader, "sqlAll">,
  cutoffMs: number,
  pendingBeforeMs: number,
  limit?: number,
): {
  visits: Array<Record<string, unknown>>;
  pendingOlderVisitsComplete: boolean;
} {
  const rows = context.sqlAll<
    ActiveRealtimeVisitRow & { pendingOlderVisitsComplete: number | boolean }
  >(
    `
      WITH pending_older AS (
        SELECT CASE WHEN COUNT(*) <= 1000
                     AND (MIN(started_at) IS NULL OR MIN(started_at) >= ?)
               THEN 1 ELSE 0 END AS pendingOlderVisitsComplete
        FROM (
          SELECT started_at
          FROM buffered_visits INDEXED BY idx_buffered_visits_dirty_flush_due
          WHERE dirty = 1
          LIMIT 1001
        )
      )
      SELECT
        pending_older.pendingOlderVisitsComplete AS pendingOlderVisitsComplete,
        ${ACTIVE_REALTIME_VISIT_COLUMNS}
      FROM pending_older
      LEFT JOIN buffered_visits v
        ON v.status = 'open'
       AND v.last_activity_at >= ?
      ORDER BY v.last_activity_at DESC, v.started_at DESC${typeof limit === "number" ? " LIMIT ?" : ""}
    `,
    pendingBeforeMs,
    cutoffMs,
    ...(typeof limit === "number" ? [limit] : []),
  );
  const pendingOlderVisitsComplete =
    rows[0]?.pendingOlderVisitsComplete === 1 ||
    rows[0]?.pendingOlderVisitsComplete === true;
  return {
    visits: rows
      .filter(
        (row) => typeof row.visitId === "string" && row.visitId.length > 0,
      )
      .map((row) => toRealtimeVisitPayload(row)),
    pendingOlderVisitsComplete,
  };
}
// Output budgets, not SQLite scan limits. The existing query plans may
// still scan more rows. Do not add an ingest-side index for this purpose.
export {
  WS_SNAPSHOT_BYTES_LIMIT,
  WS_SNAPSHOT_EVENT_LIMIT,
  WS_SNAPSHOT_VISIT_LIMIT,
};

export function encodeInitialRealtimeSnapshot(
  events: readonly Record<string, unknown>[],
  visits: readonly Record<string, unknown>[],
  activeNow: number,
  fromMs: number,
  toMs: number,
  byteLimit = WS_SNAPSHOT_BYTES_LIMIT,
): string {
  const encoder = new TextEncoder();
  const eventParts: string[] = [];
  const visitParts: string[] = [];
  // Reserve space for the envelope, bounded timestamps, flags and counts.
  let remaining = byteLimit - 512;
  const append = (
    rows: readonly Record<string, unknown>[],
    parts: string[],
    countLimit: number,
  ) => {
    for (const row of rows) {
      if (parts.length >= countLimit) break;
      const json = JSON.stringify(row);
      const bytes = encoder.encode(json).byteLength + (parts.length ? 1 : 0);
      if (bytes > remaining) break;
      remaining -= bytes;
      parts.push(json);
    }
    return parts.length === rows.length;
  };
  // Preserve recent activity first; active visits are compatibility data.
  const eventsComplete = append(events, eventParts, WS_SNAPSHOT_EVENT_LIMIT);
  const visitsComplete = append(visits, visitParts, WS_SNAPSHOT_VISIT_LIMIT);
  const coverage = { fromMs, toMs, eventsComplete, visitsComplete };
  const envelope = JSON.stringify({
    type: "snapshot",
    data: { activeNow, coverage },
  });
  const payload =
    envelope.slice(0, -2) +
    ',"events":[' +
    eventParts.join(",") +
    '],"visits":[' +
    visitParts.join(",") +
    "]}}";
  if (encoder.encode(payload).byteLength > byteLimit)
    throw new Error("Snapshot envelope exceeds budget");
  return payload;
}

export interface RealtimeSnapshotSource {
  events(
    from: number,
    to: number,
    limit?: number,
    narrow?: boolean,
  ): Record<string, unknown>[];
  activeVisits(cutoff: number, limit?: number): Record<string, unknown>[];
  activeWithCoverage(
    cutoff: number,
    pendingBefore: number,
    limit?: number,
  ): {
    visits: Record<string, unknown>[];
    pendingOlderVisitsComplete: boolean;
  };
}

export function pushInitialRealtimeSnapshot(
  context: RealtimeContext,
  socket: WebSocket,
  protocol: RealtimeSnapshotProtocol = "legacy",
): Promise<boolean> {
  return pushInitialRealtimeSnapshotFromSource(
    {
      events: (from, to, limit, narrow) =>
        readRecentRealtimeEvents(context, from, to, limit, narrow),
      activeVisits: (cutoff, limit) =>
        readActiveRealtimeVisits(context, cutoff, limit),
      activeWithCoverage: (cutoff, before, limit) =>
        readActiveRealtimeVisitsWithCoverage(context, cutoff, before, limit),
    },
    socket,
    protocol,
  );
}

/** Both engines share lease checks, output limits and wire encoders. */
export async function pushInitialRealtimeSnapshotFromSource(
  source: RealtimeSnapshotSource,
  socket: WebSocket,
  protocol: RealtimeSnapshotProtocol = "legacy",
): Promise<boolean> {
  try {
    const bounded = protocol !== "legacy";
    const now = Date.now();
    if (readWebSocketLease(socket) <= now) {
      socket.close(1008, "Authorization expired");
      return false;
    }
    const fromMs = Math.max(0, now - RECENT_EVENT_RETENTION_MS);
    const events = source.events(
      fromMs,
      now,
      bounded ? WS_SNAPSHOT_EVENT_LIMIT + 1 : undefined,
      protocol === COMPACT_SNAPSHOT_PROTOCOL,
    );
    const activeVisitSnapshot =
      protocol === COMPACT_SNAPSHOT_PROTOCOL
        ? source.activeWithCoverage(
            now - ACTIVE_NOW_WINDOW_MS,
            fromMs + REALTIME_BASELINE_SNAPSHOT_OVERLAP_MS,
            WS_SNAPSHOT_VISIT_LIMIT + 1,
          )
        : undefined;
    const visits =
      activeVisitSnapshot?.visits ??
      source.activeVisits(
        now - ACTIVE_NOW_WINDOW_MS,
        bounded ? WS_SNAPSHOT_VISIT_LIMIT + 1 : undefined,
      );
    const activeNow = countActiveRealtimeVisitors(visits);

    const payload =
      protocol === COMPACT_SNAPSHOT_PROTOCOL
        ? encodeCompactRealtimeSnapshot(
            events,
            visits,
            activeNow,
            fromMs,
            now,
            WS_SNAPSHOT_BYTES_LIMIT,
            activeVisitSnapshot?.pendingOlderVisitsComplete ?? false,
            true,
          )
        : bounded
          ? encodeInitialRealtimeSnapshot(
              events,
              visits,
              activeNow,
              fromMs,
              now,
            )
          : JSON.stringify({
              type: "snapshot",
              data: { activeNow, events, visits },
            });
    // Recheck after reading and encoding, immediately before sending.
    if (readWebSocketLease(socket) <= Date.now()) {
      socket.close(1008, "Authorization expired");
      return false;
    }
    socket.send(payload);
    return true;
  } catch {
    return false;
  }
}
export async function pushRealtimeRecordToSockets(
  sockets: Iterable<WebSocket>,
  record: RealtimeSnapshotRecord,
): Promise<void> {
  broadcastRealtimePayload(sockets, () =>
    JSON.stringify({ type: "event", data: toRealtimePayload(record) }),
  );
}
export function pushDurationFinalizationToSockets(
  sockets: Iterable<WebSocket>,
  fact: DurationFinalization,
): void {
  broadcastRealtimePayload(sockets, () =>
    JSON.stringify({ type: REALTIME_DURATION_FINALIZED, data: fact }),
  );
}
function broadcastRealtimePayload(
  sockets: Iterable<WebSocket>,
  encode: () => string,
) {
  const activeSockets = [...sockets];
  if (activeSockets.length === 0) return;
  const payload = encode();
  const staleSockets: WebSocket[] = [];
  let sent = 0;

  for (const socket of activeSockets) {
    try {
      if (readWebSocketLease(socket) <= Date.now()) {
        socket.close(1008, "Authorization expired");
        continue;
      }
      socket.send(payload);
      sent += 1;
    } catch {
      staleSockets.push(socket);
    }
  }

  for (const socket of staleSockets) {
    const maybeDelete = sockets as Iterable<WebSocket> & {
      delete?: (value: WebSocket) => boolean;
    };
    maybeDelete.delete?.(socket);
    try {
      socket.close();
    } catch {
      // no-op
    }
  }
  void sent;
}
function countActiveRealtimeVisitors(
  visits: readonly Record<string, unknown>[],
): number {
  const visitors = new Set<unknown>();
  for (const visit of visits) {
    const visitorId = visit.visitorId;
    if (visitorId !== null && visitorId !== undefined) {
      visitors.add(visitorId);
    }
  }
  return visitors.size;
}
export { countActiveRealtimeVisitors };
