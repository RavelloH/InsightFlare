import type { DatabaseRuntime, DatabaseStatement } from "@/lib/db";

import { addTotals, type RequestBlock, type Totals } from "./blocks";

const encoder = new TextEncoder();
// Bound each D1 parameter independently of path cardinality and escaping.
const MAX_WRITE_BYTES = 64 * 1024;

interface Batch {
  sitePk: number;
  generation: number;
  batchId: number;
  hour: number;
  blocks: readonly RequestBlock[];
}

export async function publishServerBatch(
  db: DatabaseRuntime,
  input: Batch,
): Promise<"published" | "site_closed" | "batch_conflict"> {
  const { sitePk, generation, batchId, hour, blocks } = input;
  const digestBytes = await crypto.subtle.digest(
    "SHA-256",
    encoder.encode(JSON.stringify([1, hour, blocks])),
  );
  const digest = btoa(String.fromCharCode(...new Uint8Array(digestBytes)));
  const expected: Totals = [0, 0, 0, 0, 0];
  for (const block of blocks) addTotals(expected, block.totals);
  const requestCount = expected[0];
  const activeGeneration =
    "EXISTS (SELECT 1 FROM ai_request_server_sites a " +
    "WHERE a.site_pk = ? AND a.generation = ? AND a.closed = 0)";
  const fence = [sitePk, generation] as const;
  const statements: DatabaseStatement[] = [
    {
      // A conflicting receipt aborts the whole D1 transaction.
      sql:
        "INSERT INTO ai_request_server_batches (site_pk, batch_id, hour_bucket, digest, block_count, request_count) " +
        "SELECT site_pk, ?, ?, ?, ?, ? FROM ai_request_server_sites WHERE site_pk = ? AND generation = ? AND closed = 0 " +
        "ON CONFLICT(site_pk, batch_id) DO UPDATE SET digest = CASE " +
        "WHEN digest = excluded.digest THEN digest ELSE NULL END WHERE digest <> excluded.digest",
      bindings: [batchId, hour, digest, blocks.length, requestCount, ...fence],
      tag: "ai_requests.server.receipt",
    },
    {
      sql:
        "INSERT INTO ai_request_hostnames (site_pk, hostname) " +
        "SELECT site_pk, j.value FROM ai_request_server_sites, json_each(?) j WHERE site_pk = ? AND generation = ? AND closed = 0 " +
        "ON CONFLICT(site_pk, hostname) DO NOTHING",
      bindings: [
        JSON.stringify(
          Array.from(new Set(blocks.map((block) => block.hostname))),
        ),
        ...fence,
      ],
      tag: "ai_requests.server.hostnames",
    },
  ];

  let rows: string[] = [];
  let bytes = 2;
  function addWrite(): void {
    if (!rows.length) return;
    statements.push({
      sql:
        "INSERT INTO ai_requests_hourly (site_pk, hour_bucket, source, hostname_id, batch_id, " +
        "block_id, schema_version, client_id, verification, status, method, content_type, cache_status, " +
        "path_prefix, path_min, path_max, paths_json, request_count, response_bytes_sum, response_bytes_count, " +
        "duration_ms_sum, duration_ms_count) " +
        "SELECT h.site_pk, ?, 'server', h.id, ?, j.value ->> 0, 1, j.value ->> 2, j.value ->> 3, " +
        "j.value ->> 4, j.value ->> 5, j.value ->> 6, j.value ->> 7, j.value ->> 8, j.value ->> 9, " +
        "j.value ->> 10, j.value ->> 11, j.value ->> 12, j.value ->> 13, j.value ->> 14, j.value ->> 15, j.value ->> 16 " +
        "FROM json_each(?) j JOIN ai_request_hostnames h ON h.site_pk = ? AND h.hostname = j.value ->> 1 " +
        "WHERE " +
        activeGeneration +
        " ON CONFLICT(site_pk, hour_bucket, source, hostname_id, batch_id, block_id) DO NOTHING",
      bindings: [hour, batchId, "[" + rows.join(",") + "]", sitePk, ...fence],
      tag: "ai_requests.server.blocks",
    });
    rows = [];
    bytes = 2;
  }
  blocks.forEach((block, blockId) => {
    const row = JSON.stringify([
      blockId,
      block.hostname,
      block.clientId,
      block.verification,
      block.status,
      block.method,
      block.contentType,
      block.cacheStatus,
      block.prefix,
      block.min,
      block.max,
      block.paths,
      ...block.totals,
    ]);
    const rowBytes = encoder.encode(row).length + 1;
    if (bytes + rowBytes > MAX_WRITE_BYTES) addWrite();
    rows.push(row);
    bytes += rowBytes;
  });
  addWrite();
  // D1 rolls back all statements if this invariant fails. A zero-row update
  // is the expected success case, and the receipt read distinguishes deletion.
  statements.push({
    sql:
      "UPDATE ai_request_server_batches SET digest = NULL WHERE site_pk = ? AND batch_id = ? AND " +
      activeGeneration +
      " AND " +
      "NOT EXISTS (SELECT 1 FROM ai_requests_hourly WHERE site_pk = ? AND hour_bucket = ? AND source = 'server' AND batch_id = ? " +
      "GROUP BY site_pk HAVING COUNT(*) = ? AND SUM(request_count) = ? AND SUM(response_bytes_sum) = ? " +
      "AND SUM(response_bytes_count) = ? AND SUM(duration_ms_sum) = ? AND SUM(duration_ms_count) = ?)",
    bindings: [
      sitePk,
      batchId,
      ...fence,
      sitePk,
      hour,
      batchId,
      blocks.length,
      ...expected,
    ],
    tag: "ai_requests.server.validate",
  });
  statements.push({
    sql:
      "DELETE FROM ai_request_server_hour_issues WHERE site_pk = ? AND hour_bucket = ? AND batch_id = ? AND " +
      activeGeneration,
    bindings: [sitePk, hour, batchId, ...fence],
    tag: "ai_requests.server.resolve_hour_issue",
  });
  statements.push({
    sql:
      "SELECT 1 AS published FROM ai_request_server_batches WHERE site_pk = ? AND batch_id = ? AND " +
      activeGeneration,
    bindings: [sitePk, batchId, ...fence],
    tag: "ai_requests.server.verify",
  });

  try {
    const results = await db.batch(statements);
    if (
      results.length !== statements.length ||
      results.some((result) => !result.success)
    )
      throw new Error("ai_request_batch_failed");
    return results.at(-1)?.results.length ? "published" : "site_closed";
  } catch (error) {
    // A timeout can also occur after commit. Only a confirmed mismatch is terminal.
    const receipt = await db.first<{ digest: string }>({
      sql:
        "SELECT digest FROM ai_request_server_batches WHERE site_pk = ? AND batch_id = ? AND " +
        activeGeneration,
      bindings: [sitePk, batchId, ...fence],
      tag: "ai_requests.server.confirm_conflict",
    });
    if (receipt && receipt.digest !== digest) return "batch_conflict";
    throw error;
  }
}

export async function recordServerHourIssue(
  db: DatabaseRuntime,
  { sitePk, generation, hour, batchId }: Omit<Batch, "blocks">,
): Promise<void> {
  const result = await db.run({
    sql:
      "INSERT INTO ai_request_server_hour_issues (site_pk, hour_bucket, batch_id, issue) " +
      "SELECT site_pk, ?, ?, 'batch_conflict' FROM ai_request_server_sites " +
      "WHERE site_pk = ? AND generation = ? AND closed = 0 ON CONFLICT(site_pk, hour_bucket) DO NOTHING",
    bindings: [hour, batchId, sitePk, generation],
    tag: "ai_requests.server.report_hour_issue",
  });
  if (!result.success) throw new Error("ai_request_hour_issue_write_failed");
}

interface HourTotals {
  hour: number;
  requests: number;
  responseBytes: number;
  responseBytesCount: number;
  durationMs: number;
  durationMsCount: number;
}

/** Returned hours contain accepted reports; a missing hour has unknown origin coverage. */
export function readServerHourTotals(
  db: DatabaseRuntime,
  {
    sitePk,
    fromHour,
    toHour,
  }: { sitePk: number; fromHour: number; toHour: number },
): Promise<readonly HourTotals[]> {
  return db
    .all<HourTotals>({
      sql:
        "SELECT hour_bucket AS hour, SUM(request_count) AS requests, SUM(response_bytes_sum) AS responseBytes, " +
        "SUM(response_bytes_count) AS responseBytesCount, SUM(duration_ms_sum) AS durationMs, " +
        "SUM(duration_ms_count) AS durationMsCount FROM ai_requests_hourly " +
        "WHERE site_pk = ? AND source = 'server' AND hour_bucket >= ? AND hour_bucket < ? GROUP BY hour_bucket ORDER BY hour_bucket",
      bindings: [sitePk, fromHour, toHour],
      tag: "ai_requests.server.hour_totals",
    })
    .then(({ results }) => results);
}

export async function readServerPathTotals(
  db: DatabaseRuntime,
  input: {
    sitePk: number;
    fromHour: number;
    toHour: number;
    hostname: string;
    path: string;
  },
): Promise<Totals | null> {
  const { results: rows } = await db.all<{ totals: string }>({
    sql:
      "SELECT CASE WHEN r.paths_json IS NULL THEN json_array(r.request_count, r.response_bytes_sum, " +
      "r.response_bytes_count, r.duration_ms_sum, r.duration_ms_count) ELSE j.value END AS totals " +
      "FROM ai_requests_hourly r JOIN ai_request_hostnames h ON h.site_pk = r.site_pk AND h.id = r.hostname_id " +
      "LEFT JOIN json_each(r.paths_json) j ON r.path_prefix || j.key = ? " +
      "WHERE r.site_pk = ? AND r.source = 'server' AND r.hour_bucket >= ? AND r.hour_bucket < ? AND h.hostname = ? " +
      "AND (r.path_min IS NULL OR ? COLLATE BINARY BETWEEN r.path_min AND r.path_max) " +
      "AND ((r.paths_json IS NULL AND r.path_prefix = ?) OR j.key IS NOT NULL)",
    bindings: [
      input.path,
      input.sitePk,
      input.fromHour,
      input.toHour,
      input.hostname,
      input.path,
      input.path,
    ],
    tag: "ai_requests.server.path_totals",
  });
  if (rows.length === 0) return null;
  const totals: Totals = [0, 0, 0, 0, 0];
  for (const row of rows) addTotals(totals, JSON.parse(row.totals) as Totals);
  return totals;
}
