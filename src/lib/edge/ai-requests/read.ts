import type { DatabaseRuntime } from "@/lib/db";

interface HourView {
  source: "server" | "cloudflare";
  requests: number | null;
  responseBytes: number | null;
  responseBytesCount: number | null;
  durationMs: number | null;
  durationMsCount: number | null;
  coverageFrom: number | null;
  coverageUntil: number | null;
  sampling: "sampled" | "unknown" | null;
  effectiveSnapshotRevision: number | null;
  lastAttemptAt: number | null;
  lastAttempt: "published" | "unobserved" | "truncated" | "failed" | null;
  observation: "published" | "unobserved" | "truncated" | "failed" | null;
}

// Only fixed SQL identifiers from the two queries below are passed here.
function primaryHost(site: string, name: string, bucket: string) {
  return (
    "SELECT pref.id FROM ai_cf_hosts pref WHERE pref.site_pk = " +
    site +
    " AND pref.hostname = " +
    name +
    " AND pref.first_hour <= " +
    bucket +
    " AND (pref.end_hour IS NULL OR pref.end_hour > " +
    bucket +
    ") AND " +
    "(SELECT ch.is_primary FROM ai_cf_source_changes ch WHERE ch.host_id = pref.id AND ch.from_hour <= " +
    bucket +
    " ORDER BY ch.from_hour DESC LIMIT 1) = 1 ORDER BY pref.first_hour DESC, pref.id DESC LIMIT 1"
  );
}

/** Source selection and the published fact are read from the same snapshot. */
export function readPrimaryAiRequestHour(
  db: DatabaseRuntime,
  {
    sitePk,
    hostname,
    hour,
  }: { sitePk: number; hostname: string; hour: number },
): Promise<HourView | null> {
  return db.first<HourView>({
    sql:
      "WITH wanted(site, name, hour) AS (VALUES(?, ?, ?)), preferred AS (SELECT id FROM (SELECT (" +
      primaryHost("w.site", "w.name", "w.hour") +
      ") AS id FROM wanted w) WHERE id IS NOT NULL), " +
      "server AS (SELECT SUM(b.request_count) AS requests, SUM(b.response_bytes_sum) AS responseBytes, " +
      "SUM(b.response_bytes_count) AS responseBytesCount, SUM(b.duration_ms_sum) AS durationMs, SUM(b.duration_ms_count) AS durationMsCount " +
      "FROM ai_requests_hourly b JOIN ai_request_hostnames h ON h.site_pk = b.site_pk AND h.id = b.hostname_id " +
      "WHERE b.site_pk = ? AND h.hostname = ? AND b.hour_bucket = ? AND b.source = 'server'), " +
      "edge AS (SELECT SUM(b.request_count) AS requests, SUM(b.response_bytes_sum) AS responseBytes, " +
      "SUM(b.response_bytes_count) AS responseBytesCount, s.coverage_from_ms AS coverageFrom, " +
      "s.coverage_until_ms AS coverageUntil, s.sampling, s.last_attempt AS observation, s.active_revision AS effectiveSnapshotRevision, s.last_attempt_at_ms AS lastAttemptAt " +
      "FROM preferred p LEFT JOIN ai_cf_hour_state s ON s.host_id = p.id AND s.hour_bucket = ? " +
      "LEFT JOIN ai_cf_hour_blocks b ON b.host_id = s.host_id AND b.hour_bucket = s.hour_bucket AND b.revision = s.active_revision GROUP BY p.id) " +
      "SELECT 'cloudflare' AS source, requests, responseBytes, responseBytesCount, NULL AS durationMs, " +
      "NULL AS durationMsCount, coverageFrom, coverageUntil, sampling, observation, effectiveSnapshotRevision, lastAttemptAt, observation AS lastAttempt FROM edge " +
      "UNION ALL SELECT 'server', requests, responseBytes, responseBytesCount, durationMs, durationMsCount, " +
      "NULL, NULL, NULL, CASE WHEN requests IS NOT NULL THEN 'published' END, NULL, NULL, NULL FROM server " +
      "WHERE NOT EXISTS (SELECT 1 FROM preferred)",
    bindings: [sitePk, hostname, hour, sitePk, hostname, hour, hour],
    tag: "ai_requests.primary_hour",
  });
}

const serverBlocks =
  "SELECT h.hostname, b.path_prefix, b.paths_json, b.request_count FROM ai_requests_hourly b JOIN ai_request_hostnames h " +
  "ON h.site_pk = b.site_pk AND h.id = b.hostname_id WHERE b.site_pk = ? AND b.hour_bucket >= ? AND b.hour_bucket < ? AND b.source = 'server'";
const cloudflareBlocks =
  "SELECT h.hostname, b.path_prefix, b.paths_json, b.request_count FROM ai_cf_hosts h JOIN ai_cf_hour_state s ON s.host_id = h.id " +
  "JOIN ai_cf_hour_blocks b ON b.host_id = s.host_id AND b.hour_bucket = s.hour_bucket AND b.revision = s.active_revision " +
  "WHERE h.site_pk = ? AND b.hour_bucket >= ? AND b.hour_bucket < ?";

/** Compare sources by issuing separate queries. Rank after merging full paths across blocks. */
export async function readAiRequestTopPaths(
  db: DatabaseRuntime,
  input: {
    sitePk: number;
    fromHour: number;
    toHour: number;
    source: "server" | "cloudflare" | "primary";
    limit: number;
  },
): Promise<Array<{ hostname: string; path: string; requests: number }>> {
  const { fromHour, toHour, source, limit } = input;
  if (
    !Number.isSafeInteger(fromHour) ||
    !Number.isSafeInteger(toHour) ||
    toHour <= fromHour ||
    toHour - fromHour > 31 * 24 ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 100
  )
    throw new RangeError("Invalid AI request path range");
  const blocks =
    source === "primary"
      ? serverBlocks +
        " AND (" +
        primaryHost("b.site_pk", "h.hostname", "b.hour_bucket") +
        ") IS NULL UNION ALL " +
        cloudflareBlocks +
        " AND h.id = (" +
        primaryHost("h.site_pk", "h.hostname", "b.hour_bucket") +
        ")"
      : source === "cloudflare"
        ? cloudflareBlocks
        : serverBlocks;
  const range = [input.sitePk, fromHour, toHour];
  const { results } = await db.all<{
    hostname: string;
    path: string;
    requests: number;
  }>({
    sql:
      "WITH blocks AS (" +
      blocks +
      ") SELECT b.hostname, b.path_prefix || COALESCE(j.key, '') AS path, " +
      "SUM(CASE WHEN b.paths_json IS NULL THEN b.request_count ELSE j.value ->> 0 END) AS requests " +
      "FROM blocks b LEFT JOIN json_each(b.paths_json) j " +
      "GROUP BY b.hostname, b.path_prefix || COALESCE(j.key, '') COLLATE BINARY " +
      "ORDER BY requests DESC, b.hostname, 2 LIMIT ?",
    bindings:
      source === "primary" ? [...range, ...range, limit] : [...range, limit],
    tag: "ai_requests.top_paths",
  });
  return results;
}
