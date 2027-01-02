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
  observation: "published" | "unobserved" | "truncated" | "failed" | null;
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
      "WITH preferred AS (SELECT id FROM ai_cf_hosts WHERE site_pk = ? AND hostname = ? " +
      "AND primary_from_hour <= ? AND (end_hour IS NULL OR end_hour > ?) ORDER BY primary_from_hour DESC, id DESC LIMIT 1), " +
      "server AS (SELECT SUM(b.request_count) AS requests, SUM(b.response_bytes_sum) AS responseBytes, " +
      "SUM(b.response_bytes_count) AS responseBytesCount, SUM(b.duration_ms_sum) AS durationMs, SUM(b.duration_ms_count) AS durationMsCount " +
      "FROM ai_requests_hourly b JOIN ai_request_hostnames h ON h.site_pk = b.site_pk AND h.id = b.hostname_id " +
      "WHERE b.site_pk = ? AND h.hostname = ? AND b.hour_bucket = ? AND b.source = 'server'), " +
      "edge AS (SELECT SUM(b.request_count) AS requests, SUM(b.response_bytes_sum) AS responseBytes, " +
      "SUM(b.response_bytes_count) AS responseBytesCount, s.coverage_from_ms AS coverageFrom, " +
      "s.coverage_until_ms AS coverageUntil, s.sampling, s.last_attempt AS observation " +
      "FROM preferred p LEFT JOIN ai_cf_hour_state s ON s.host_id = p.id AND s.hour_bucket = ? " +
      "LEFT JOIN ai_cf_hour_blocks b ON b.host_id = s.host_id AND b.hour_bucket = s.hour_bucket AND b.revision = s.active_revision GROUP BY p.id) " +
      "SELECT 'cloudflare' AS source, requests, responseBytes, responseBytesCount, NULL AS durationMs, " +
      "NULL AS durationMsCount, coverageFrom, coverageUntil, sampling, observation FROM edge " +
      "UNION ALL SELECT 'server', requests, responseBytes, responseBytesCount, durationMs, durationMsCount, " +
      "NULL, NULL, NULL, CASE WHEN requests IS NOT NULL THEN 'published' END FROM server " +
      "WHERE NOT EXISTS (SELECT 1 FROM preferred)",
    bindings: [sitePk, hostname, hour, hour, sitePk, hostname, hour, hour],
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
    source: "server" | "cloudflare";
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
  const blocks = source === "cloudflare" ? cloudflareBlocks : serverBlocks;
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
    bindings: [input.sitePk, fromHour, toHour, limit],
    tag: "ai_requests.top_paths",
  });
  return results;
}
