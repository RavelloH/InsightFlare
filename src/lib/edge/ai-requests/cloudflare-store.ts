import type { DatabaseRuntime, DatabaseStatement } from "@/lib/db";

import { addTotals, type RequestBlock, type Totals } from "./blocks";
import { CloudflareSyncError } from "./cloudflare-query";

export interface CloudflareLease {
  hostId: number;
  sitePk: number;
  connectionId: string;
  revision: number;
  generation: number;
  hostname: string;
  firstHour: number;
  initialHour: number;
  nextCompleteHour: number;
  recentBackfillHour: number;
  backfillHour: number;
  zoneId: string;
  cipher: string;
  capability: string;
}

const encoder = new TextEncoder();
const snapshotBudget = 1024 * 1024;
const chunkBudget = 60 * 1024;

function activeLease(lease: CloudflareLease, now: number) {
  return {
    sql:
      "SELECT h.id FROM ai_cf_hosts h JOIN ai_cf_connections c ON c.id = h.connection_id " +
      "JOIN ai_cf_sites a ON a.site_pk = h.site_pk JOIN sites s ON s.id = a.site_id AND s.team_id = c.team_id " +
      "WHERE h.id = ? AND h.active = 1 AND h.revision = ? AND h.lease_until_ms > ? AND c.enabled = 1 AND c.generation = ?",
    bindings: [lease.hostId, lease.revision, now, lease.generation],
  };
}

export async function claimCloudflareHost(
  db: DatabaseRuntime,
  hostId: number,
  now: number,
): Promise<CloudflareLease | null> {
  const claims = await db.batch([
    {
      sql:
        "UPDATE ai_cf_hosts SET revision = revision + 1, lease_until_ms = ? " +
        "WHERE id = ? AND active = 1 AND next_run_at_ms <= ? AND lease_until_ms <= ? " +
        "AND EXISTS (SELECT 1 FROM ai_cf_connections c JOIN ai_cf_sites a ON a.site_pk = ai_cf_hosts.site_pk " +
        "JOIN sites s ON s.id = a.site_id AND s.team_id = c.team_id WHERE c.id = ai_cf_hosts.connection_id AND c.enabled = 1 AND c.retry_at_ms <= ?) RETURNING revision",
      bindings: [now + 180_000, hostId, now, now, now],
      tag: "ai_requests.cloudflare.claim_host",
    },
    {
      sql:
        "SELECT h.id AS hostId, h.site_pk AS sitePk, h.revision, h.hostname, h.first_hour AS firstHour, " +
        "h.initial_hour AS initialHour, COALESCE(h.next_complete_hour, h.initial_hour - 1) AS nextCompleteHour, h.recent_backfill_hour AS recentBackfillHour, " +
        "h.backfill_hour AS backfillHour, c.id AS connectionId, c.generation, c.zone_id AS zoneId, c.token_ciphertext AS cipher, " +
        "c.capability_json AS capability FROM ai_cf_hosts h JOIN ai_cf_connections c ON c.id = h.connection_id " +
        "WHERE h.id = ?",
      bindings: [hostId],
      tag: "ai_requests.cloudflare.read_claim",
    },
  ]);
  if (claims.some((result) => !result.success))
    throw new Error("cloudflare_claim_failed");
  return claims[0]?.results.length
    ? (claims[1]?.results[0] as CloudflareLease)
    : null;
}

export async function finishCloudflareHost(
  db: DatabaseRuntime,
  lease: CloudflareLease,
  input: {
    now: number;
    nextRun: number;
    nextCompleteHour: number;
    recentBackfillHour: number;
    backfillHour: number;
    error: string | null;
  },
): Promise<void> {
  const gate = activeLease(lease, input.now);
  await db.run({
    sql:
      "UPDATE ai_cf_hosts SET lease_until_ms = 0, next_run_at_ms = ?, next_complete_hour = ?, recent_backfill_hour = ?, backfill_hour = ?, last_error = ? " +
      "WHERE id IN (" +
      gate.sql +
      ")",
    bindings: [
      input.nextRun,
      input.nextCompleteHour,
      input.recentBackfillHour,
      input.backfillHour,
      input.error,
      ...gate.bindings,
    ],
    tag: "ai_requests.cloudflare.release_host",
  });
}

export async function deferCloudflareConnection(
  db: DatabaseRuntime,
  lease: CloudflareLease,
  until: number,
) {
  await db.run({
    sql: "UPDATE ai_cf_connections SET retry_at_ms = MAX(retry_at_ms, ?) WHERE id = ? AND generation = ? AND enabled = 1",
    bindings: [until, lease.connectionId, lease.generation],
    tag: "ai_requests.cloudflare.connection_backoff",
  });
}

export async function cloudflareAttempt(
  db: DatabaseRuntime,
  lease: CloudflareLease,
  hour: number,
  state: "truncated" | "unobserved" | "failed",
  now: number,
): Promise<boolean> {
  const gate = activeLease(lease, now);
  const result = await db.run({
    sql:
      "INSERT INTO ai_cf_hour_state (host_id, hour_bucket, last_attempt_at_ms, last_attempt) " +
      "SELECT id, ?, ?, ? FROM (" +
      gate.sql +
      ") WHERE 1 " +
      "ON CONFLICT (host_id, hour_bucket) DO UPDATE SET last_attempt_at_ms = excluded.last_attempt_at_ms, " +
      "last_attempt = excluded.last_attempt RETURNING host_id",
    bindings: [hour, now, state, ...gate.bindings],
    tag: "ai_requests.cloudflare.observe_hour",
  });
  return result.success && result.results.length > 0;
}

export async function publishCloudflareSnapshot(
  db: DatabaseRuntime,
  lease: CloudflareLease,
  data: {
    hour: number;
    from: number;
    until: number;
    now: number;
    sampling: "sampled" | "unknown";
    blocks: readonly RequestBlock[];
  },
): Promise<boolean> {
  const { hour, from, until, now, sampling, blocks } = data;
  if (blocks.length === 0 || hour < lease.firstHour) return false;
  const gate = activeLease(lease, now);
  const replaceable =
    gate.sql +
    " AND NOT EXISTS (SELECT 1 FROM ai_cf_hour_state s " +
    "WHERE s.host_id = h.id AND s.hour_bucket = ? AND " +
    "(s.active_revision >= ? OR s.coverage_from_ms < ? OR s.coverage_until_ms > ?))";
  const permit = [...gate.bindings, hour, lease.revision, from, until];
  const statements: DatabaseStatement[] = [];
  const expected: Totals = [0, 0, 0, 0, 0];

  let queued: string[] = [];
  let chunkBytes = 2;
  let allBytes = 0;
  const emit = () => {
    if (!queued.length) return;
    statements.push({
      sql:
        "INSERT INTO ai_cf_hour_blocks (host_id, hour_bucket, revision, block_id, client_id, verification, status, " +
        "path_prefix, path_min, path_max, paths_json, request_count, response_bytes_sum, response_bytes_count) " +
        "SELECT g.id, ?, ?, j.value ->> 0, j.value ->> 1, j.value ->> 2, j.value ->> 3, j.value ->> 4, " +
        "j.value ->> 5, j.value ->> 6, j.value ->> 7, j.value ->> 8, j.value ->> 9, j.value ->> 10 " +
        "FROM (" +
        replaceable +
        ") g JOIN json_each(?) j WHERE 1 ON CONFLICT DO NOTHING",
      bindings: [hour, lease.revision, ...permit, "[" + queued.join(",") + "]"],
      tag: "ai_requests.cloudflare.blocks",
    });
    queued = [];
    chunkBytes = 2;
  };

  blocks.forEach((block, blockId) => {
    const row = JSON.stringify([
      blockId,
      block.clientId,
      block.verification,
      block.status,
      block.prefix,
      block.min,
      block.max,
      block.paths,
      ...block.totals.slice(0, 3),
    ]);
    const bytes = encoder.encode(row).length + 1;
    allBytes += bytes;
    if (allBytes > snapshotBudget) throw new CloudflareSyncError("truncated");
    if (chunkBytes + bytes > chunkBudget) emit();
    queued.push(row);
    chunkBytes += bytes;
    addTotals(expected, block.totals);
  });
  emit();
  if (expected.some((value) => !Number.isSafeInteger(value)))
    throw new CloudflareSyncError("truncated");

  statements.push({
    sql:
      "INSERT INTO ai_cf_hour_state (host_id, hour_bucket, active_revision, coverage_from_ms, coverage_until_ms, " +
      "observed_at_ms, sampling, last_attempt_at_ms, last_attempt) SELECT g.id, ?, ?, ?, ?, ?, ?, ?, 'published' " +
      "FROM (" +
      replaceable +
      ") g WHERE EXISTS (SELECT 1 FROM ai_cf_hour_blocks b " +
      "WHERE b.host_id = g.id AND b.hour_bucket = ? AND b.revision = ? GROUP BY b.host_id " +
      "HAVING COUNT(*) = ? AND SUM(request_count) = ? AND SUM(response_bytes_sum) = ? AND SUM(response_bytes_count) = ?) " +
      "ON CONFLICT(host_id, hour_bucket) DO UPDATE SET active_revision = excluded.active_revision, " +
      "coverage_from_ms = excluded.coverage_from_ms, coverage_until_ms = excluded.coverage_until_ms, " +
      "observed_at_ms = excluded.observed_at_ms, sampling = excluded.sampling, " +
      "last_attempt_at_ms = excluded.last_attempt_at_ms, last_attempt = excluded.last_attempt RETURNING host_id",
    bindings: [
      hour,
      lease.revision,
      from,
      until,
      now,
      sampling,
      now,
      ...permit,
      hour,
      lease.revision,
      blocks.length,
      ...expected.slice(0, 3),
    ],
    tag: "ai_requests.cloudflare.publish",
  });
  statements.push({
    sql:
      "DELETE FROM ai_cf_hour_blocks WHERE host_id = ? AND hour_bucket = ? AND revision <> COALESCE((" +
      "SELECT active_revision FROM ai_cf_hour_state WHERE host_id = ? AND hour_bucket = ?), -1) " +
      "AND (revision = ? OR EXISTS (SELECT 1 FROM ai_cf_hour_state WHERE host_id = ? AND hour_bucket = ? AND active_revision = ?))",
    bindings: [
      lease.hostId,
      hour,
      lease.hostId,
      hour,
      lease.revision,
      lease.hostId,
      hour,
      lease.revision,
    ],
    tag: "ai_requests.cloudflare.remove_unpublished_blocks",
  });
  const result = await db.batch(statements);
  if (
    result.length !== statements.length ||
    result.some((entry) => !entry.success)
  )
    throw new Error("cloudflare_snapshot_publish_failed");
  return (result.at(-2)?.results.length ?? 0) > 0;
}

export async function readCloudflareHourTotals(
  db: DatabaseRuntime,
  input: { sitePk: number; fromHour: number; toHour: number },
) {
  const result = await db.all<{
    hour: number;
    hostname: string;
    requests: number | null;
    responseBytes: number | null;
    responseBytesCount: number | null;
    coverageFrom: number | null;
    coverageUntil: number | null;
    sampling: "sampled" | "unknown" | null;
    attempt: string;
  }>({
    sql:
      "SELECT s.hour_bucket AS hour, h.hostname, SUM(b.request_count) AS requests, " +
      "SUM(b.response_bytes_sum) AS responseBytes, SUM(b.response_bytes_count) AS responseBytesCount, " +
      "s.coverage_from_ms AS coverageFrom, s.coverage_until_ms AS coverageUntil, s.sampling, s.last_attempt AS attempt " +
      "FROM ai_cf_hosts h JOIN ai_cf_hour_state s ON h.id = s.host_id " +
      "LEFT JOIN ai_cf_hour_blocks b ON b.host_id = h.id AND b.hour_bucket = s.hour_bucket AND b.revision = s.active_revision " +
      "WHERE h.site_pk = ? AND s.hour_bucket >= ? AND s.hour_bucket < ? " +
      "GROUP BY h.id, s.hour_bucket ORDER BY s.hour_bucket, h.hostname",
    bindings: [input.sitePk, input.fromHour, input.toHour],
    tag: "ai_requests.cloudflare.hour_totals",
  });
  return result.results;
}
