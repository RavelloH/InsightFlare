import type { DatabaseRuntime } from "@/lib/db";

import {
  decodePayloadObservationBuckets,
  OBSERVATION_LIMITS,
  type PayloadObservationBucket,
} from "./payload-index-observation";
import { isScalarIndexPath, scalarJsonPath } from "./payload-index-shape";
import {
  type PayloadIndexPolicy,
  SMART_INDEX_LIMITS,
  type SmartIndexStatus,
} from "./smart-index-contract";

export * from "./smart-index-contract";

const DAY_MS = 86_400_000;

/** Present while a system admin has Smart Index switched on. */
export const SMART_INDEX_ENABLED_KEY = "events.payload-index.enabled";

/** A configs row with this prefix and a site_pk stops builds for that site. */
export const SITE_AUTOMATION_OFF_PREFIX = "events.payload-index.site-off.";

const buildRecommendations = {
  index_capacity: "indexCapacity",
  build_extent_unavailable: "buildProofUnavailable",
  build_scan_budget: "buildScanBudget",
  build_target_budget: "buildTargetBudget",
  build_size_unavailable: "buildProofUnavailable",
  build_size_stale: "buildProofUnavailable",
  build_storage_budget: "buildStorageBudget",
  build_low_benefit: "lowBenefit",
} as const;

type Recommendation =
  | "disabled"
  | "unsupported"
  | "lowDemand"
  | "missingCost"
  | "lowCost"
  | "measure"
  | (typeof buildRecommendations)[keyof typeof buildRecommendations];

interface CandidateRow {
  readonly id: number;
  readonly site_id: string;
  readonly site_name: string | null;
  readonly site_pk: number;
  readonly event_name_id: number;
  readonly event_name: string;
  readonly path: string;
  readonly value_type: number;
  readonly status: SmartIndexStatus;
  readonly policy: PayloadIndexPolicy;
  readonly physical_status:
    "absent" | "creating" | "ready" | "dropping" | "error";
  readonly first_observed_at: number | null;
  readonly last_observed_at: number | null;
  readonly last_evaluated_at: number | null;
  readonly index_created_at: number | null;
  readonly index_dropped_at: number | null;
  readonly cooldown_until: number | null;
  readonly last_error_code: string | null;
  readonly observed_index_plan_uses: number;
  readonly estimated_saved_rows: number;
  readonly observed_build_rows_written: number;
  readonly observation_buckets_json: string;
  readonly revision: number;
  readonly site_off: number;
}

export interface SmartIndexSample {
  readonly sampledAt: number;
  readonly sampledEvents: number;
  readonly sampledTypedValues: number;
  readonly distinctValues: number;
  readonly largestValueGroup: number;
  readonly rowsRead: number | null;
}

const READ_CANDIDATES = `SELECT i.id, s.site_id, x.name AS site_name, i.site_pk, i.event_name_id,
    n.name AS event_name, i.path, i.value_type, i.status, i.policy,
    i.physical_status, i.first_observed_at, i.last_observed_at,
    i.last_evaluated_at, i.index_created_at, i.index_dropped_at, i.cooldown_until,
    i.last_error_code, i.observation_buckets_json, i.revision,
    i.observed_index_plan_uses, i.estimated_saved_rows, i.observed_build_rows_written,
    EXISTS(SELECT 1 FROM configs WHERE config_key='${SITE_AUTOMATION_OFF_PREFIX}'||i.site_pk) AS site_off
  FROM event_payload_indexes i
  INNER JOIN site_identities s ON s.site_pk = i.site_pk
  LEFT JOIN sites x ON x.id = s.site_id
  INNER JOIN event_names n ON n.owner_scope = i.name_owner_scope AND n.id = i.event_name_id`;
const PAGE_SIZE = 24;

function recentWorkload(raw: string, now: number) {
  const today = Math.floor(now / DAY_MS);
  return Object.entries(decodePayloadObservationBuckets(raw))
    .filter(
      ([day]) => +day <= today && +day > today - OBSERVATION_LIMITS.bucketDays,
    )
    .reduce(
      (total, [, bucket]) => ({
        requests: total.requests + bucket.requests,
        statements: total.statements + bucket.statements,
        rowsRead: total.rowsRead + bucket.rowsRead,
        costedStatements: total.costedStatements + bucket.costedStatements,
        managedRequests: total.managedRequests + bucket.managedRequests,
        rewrittenStatements:
          total.rewrittenStatements + bucket.rewrittenStatements,
        activeDays: total.activeDays + Number(bucket.requests > 0),
        managedDays: total.managedDays + Number(bucket.managedRequests > 0),
      }),
      {
        requests: 0,
        statements: 0,
        rowsRead: 0,
        costedStatements: 0,
        managedRequests: 0,
        rewrittenStatements: 0,
        activeDays: 0,
        managedDays: 0,
      },
    );
}

/** One entry per day of the observation window, oldest first. */
function dailyActivity(raw: string, now: number) {
  const buckets = decodePayloadObservationBuckets(raw);
  const first = Math.floor(now / DAY_MS) - OBSERVATION_LIMITS.bucketDays + 1;
  return Array.from({ length: OBSERVATION_LIMITS.bucketDays }, (_, offset) => ({
    day: (first + offset) * DAY_MS,
    statements: buckets[first + offset]?.statements ?? 0,
    rewritten: buckets[first + offset]?.rewrittenStatements ?? 0,
  }));
}

function recommendation(
  row: CandidateRow,
  recent: PayloadObservationBucket & { managedDays: number },
): Recommendation {
  if (row.policy === "disabled") return "disabled";
  if (!isScalarIndexPath(row.path)) return "unsupported";
  if (
    row.last_error_code &&
    Object.hasOwn(buildRecommendations, row.last_error_code)
  )
    return buildRecommendations[
      row.last_error_code as keyof typeof buildRecommendations
    ];
  if (recent.managedRequests < 8 || recent.managedDays < 2) return "lowDemand";
  if (
    recent.costedStatements < 3 ||
    recent.costedStatements < recent.statements / 2
  )
    return "missingCost";
  if (recent.rowsRead < 1000) return "lowCost";
  // Even when a field has both demand and related reads, actual query-plan
  // selection and net benefit need a separate, representative measurement.
  return "measure";
}

function toDiagnostic(row: CandidateRow, now: number) {
  const recent = recentWorkload(row.observation_buckets_json, now);
  return {
    id: row.id,
    siteId: row.site_id,
    siteName: row.site_name ?? row.site_id,
    siteAutomatic: !row.site_off,
    eventName: row.event_name,
    systemEvent: row.event_name_id < 0,
    path: row.path,
    valueType: row.value_type,
    status: row.status,
    policy: row.policy,
    physicalStatus: row.physical_status,
    firstObservedAt: row.first_observed_at,
    lastObservedAt: row.last_observed_at,
    lastEvaluatedAt: row.last_evaluated_at,
    indexCreatedAt: row.index_created_at,
    indexDroppedAt: row.index_dropped_at,
    cooldownUntil: row.cooldown_until,
    revision: row.revision,
    recent,
    daily: dailyActivity(row.observation_buckets_json, now),
    recommendation: recommendation(row, recent),
    lastErrorCode: row.last_error_code,
    verifiedPlanUses: row.observed_index_plan_uses,
    estimatedNetSavedRows: row.estimated_saved_rows,
    measuredBuildWrites: row.observed_build_rows_written,
  };
}

export async function readSmartIndexEnabled(
  db: DatabaseRuntime,
): Promise<boolean> {
  const { results } = await db.all({
    sql: "SELECT 1 AS n FROM configs WHERE config_key = ?",
    bindings: [SMART_INDEX_ENABLED_KEY],
    tag: "events.payload_index.enabled",
  });
  return results.length > 0;
}

export async function changeSmartIndexEnabled(
  db: DatabaseRuntime,
  enabled: boolean,
): Promise<void> {
  await db.run(
    enabled
      ? {
          sql: "INSERT INTO configs(config_key,value_json) VALUES(?,'true') ON CONFLICT(config_key) DO NOTHING",
          bindings: [SMART_INDEX_ENABLED_KEY],
          tag: "events.payload_index.enable",
        }
      : {
          sql: "DELETE FROM configs WHERE config_key = ?",
          bindings: [SMART_INDEX_ENABLED_KEY],
          tag: "events.payload_index.disable",
        },
  );
}

async function readSmartIndexSummary(db: DatabaseRuntime) {
  const { results } = await db.all<{
    candidates: number;
    effective: number;
    evaluating: number;
    built: number;
    saved: number;
    writes: number;
  }>({
    sql: `SELECT count(*) AS candidates,
      coalesce(sum(status='effective' AND physical_status='ready'),0) AS effective,
      coalesce(sum(status='evaluating'),0) AS evaluating,
      coalesce(sum(physical_index_name IS NOT NULL),0) AS built,
      coalesce(sum(CASE WHEN status='effective' THEN estimated_saved_rows ELSE 0 END),0) AS saved,
      coalesce(sum(CASE WHEN physical_index_name IS NOT NULL THEN observed_build_rows_written ELSE 0 END),0) AS writes
      FROM event_payload_indexes`,
    tag: "events.payload_index.summary",
  });
  return results[0]!;
}

/** Sampled statements of every candidate per day, summed inside SQLite. */
async function readSmartIndexActivity(db: DatabaseRuntime, now: number) {
  const first = Math.floor(now / DAY_MS) - OBSERVATION_LIMITS.bucketDays + 1;
  const { results } = await db.all<{
    day: number;
    statements: number;
    rewritten: number;
  }>({
    sql: `SELECT CAST(b.key AS INTEGER) AS day,
        coalesce(sum(json_extract(b.value, '$.statements')), 0) AS statements,
        coalesce(sum(json_extract(b.value, '$.rewrittenStatements')), 0) AS rewritten
      FROM event_payload_indexes i,
        json_each(CASE WHEN json_valid(i.observation_buckets_json)
          THEN i.observation_buckets_json ELSE '{}' END) b
      WHERE CAST(b.key AS INTEGER) >= ? AND b.type = 'object'
      GROUP BY 1`,
    bindings: [first],
    tag: "events.payload_index.activity",
  });
  const days = new Map(results.map((row) => [row.day, row]));
  return Array.from({ length: OBSERVATION_LIMITS.bucketDays }, (_, offset) => ({
    day: (first + offset) * DAY_MS,
    statements: days.get(first + offset)?.statements ?? 0,
    rewritten: days.get(first + offset)?.rewritten ?? 0,
  }));
}

export async function readSmartIndexDiagnostics(
  db: DatabaseRuntime,
  afterId: number,
  now: number,
  status: SmartIndexStatus | null = null,
) {
  const { results } = await db.all<CandidateRow>({
    sql: `${READ_CANDIDATES} WHERE i.id > ?${status ? " AND i.status = ?" : ""} ORDER BY i.id LIMIT ?`,
    bindings: [afterId, ...(status ? [status] : []), PAGE_SIZE + 1],
    tag: "events.payload_index.diagnostics",
  });
  const page = results.slice(0, PAGE_SIZE);
  return {
    enabled: await readSmartIndexEnabled(db),
    summary: await readSmartIndexSummary(db),
    limits: SMART_INDEX_LIMITS,
    activity: await readSmartIndexActivity(db, now),
    candidates: page.map((row) => toDiagnostic(row, now)),
    nextCursor: results.length > PAGE_SIZE ? page.at(-1)!.id : null,
  };
}

export type SmartIndexDiagnostics = Awaited<
  ReturnType<typeof readSmartIndexDiagnostics>
>;

export interface SmartIndexCandidateVersion {
  readonly id: number;
  readonly revision: number;
  readonly firstObservedAt: number | null;
}

export async function changeSmartIndexPolicy(
  db: DatabaseRuntime,
  candidate: SmartIndexCandidateVersion,
  policy: PayloadIndexPolicy,
  now: number,
): Promise<boolean> {
  const { meta } = await db.run({
    sql: `UPDATE event_payload_indexes
      SET policy = ?, revision = revision + 1, updated_at = ?
      WHERE id = ? AND revision = ? AND first_observed_at IS ?
        AND physical_status NOT IN ('creating','dropping')`,
    bindings: [
      policy,
      Math.floor(now / 1000),
      candidate.id,
      candidate.revision,
      candidate.firstObservedAt,
    ],
    tag: "events.payload_index.policy",
  });
  return meta.changes === 1;
}

export async function changeSmartIndexSiteAutomation(
  db: DatabaseRuntime,
  siteId: string,
  automatic: boolean,
): Promise<boolean> {
  const { results } = await db.all<{ site_pk: number }>({
    sql: "SELECT site_pk FROM site_identities WHERE site_id = ?",
    bindings: [siteId],
    tag: "events.payload_index.site",
  });
  if (!results[0]) return false;
  const key = SITE_AUTOMATION_OFF_PREFIX + results[0].site_pk;
  await db.run(
    automatic
      ? {
          sql: "DELETE FROM configs WHERE config_key = ?",
          bindings: [key],
          tag: "events.payload_index.site_on",
        }
      : {
          sql: "INSERT INTO configs(config_key,value_json) VALUES(?,'true') ON CONFLICT(config_key) DO NOTHING",
          bindings: [key],
          tag: "events.payload_index.site_off",
        },
  );
  return true;
}

/** Bounded recent distribution. Only aggregates leave D1. */
export async function sampleSmartIndexCandidate(
  db: DatabaseRuntime,
  candidate: SmartIndexCandidateVersion,
  now: number,
): Promise<SmartIndexSample | null> {
  const { results } = await db.all<CandidateRow>({
    sql: `${READ_CANDIDATES} WHERE i.id = ? AND i.revision = ? AND i.first_observed_at IS ?`,
    bindings: [candidate.id, candidate.revision, candidate.firstObservedAt],
    tag: "events.payload_index.lookup",
  });
  const row = results[0];
  if (!row || row.policy === "disabled" || !isScalarIndexPath(row.path))
    return null;
  const path = scalarJsonPath(row.path);
  const sample = await db.all<{
    sampled_events: number;
    typed_values: number;
    distinct_values: number;
    largest_value_group: number;
  }>({
    sql: `WITH recent AS MATERIALIZED (
        SELECT properties_json, payload_bytes FROM events
        WHERE site_pk = ? AND event_name_id = ? AND occurred_at >= ? AND occurred_at < ?
        ORDER BY occurred_at DESC, event_pk DESC LIMIT ?
      ), fields AS MATERIALIZED (
        SELECT json_type(properties_json, ?) AS type, json_extract(properties_json, ?) AS value
        FROM recent WHERE payload_bytes <= ?
      ), frequencies AS (
        SELECT count(*) AS impressions FROM fields
        WHERE (type = 'text' AND ? = 1) OR (type IN ('integer', 'real') AND ? = 2)
        GROUP BY value
      )
      SELECT (SELECT count(*) FROM recent) AS sampled_events,
        coalesce(sum(impressions), 0) AS typed_values, count(*) AS distinct_values,
        coalesce(max(impressions), 0) AS largest_value_group FROM frequencies`,
    bindings: [
      row.site_pk,
      row.event_name_id,
      now - SMART_INDEX_LIMITS.observationDays * DAY_MS,
      now,
      SMART_INDEX_LIMITS.maxSampleRows,
      path,
      path,
      SMART_INDEX_LIMITS.maxSamplePayloadBytes,
      row.value_type,
      row.value_type,
    ],
    tag: "events.payload_index.sample",
  });
  const measurements = sample.results[0];
  if (!measurements) return null;
  return {
    sampledAt: now,
    sampledEvents: measurements.sampled_events,
    sampledTypedValues: measurements.typed_values,
    distinctValues: measurements.distinct_values,
    largestValueGroup: measurements.largest_value_group,
    rowsRead: sample.meta?.rows_read ?? null,
  };
}

/** Maintenance releases stale recommendation slots, preserving lifecycle ownership. */
export async function expireSmartIndexCandidates(
  db: DatabaseRuntime,
  now: number,
): Promise<number> {
  const { meta } = await db.run({
    sql: `DELETE FROM event_payload_indexes WHERE id IN (
      SELECT id FROM event_payload_indexes
      WHERE status IN ('candidate', 'deprecated') AND policy = 'auto'
        AND physical_status = 'absent' AND physical_index_name IS NULL
        AND last_observed_at < ?
      ORDER BY id LIMIT 32
    )`,
    bindings: [now - SMART_INDEX_LIMITS.expireCandidatesAfterDays * DAY_MS],
    tag: "events.payload_index.expire",
  });
  return Number(meta.changes);
}
