import type { DatabaseRuntime } from "@/lib/db";

import {
  decodePayloadObservationBuckets,
  OBSERVATION_LIMITS,
  type PayloadObservationBucket,
} from "./payload-index-observation";
import { isScalarIndexPath } from "./payload-index-shape";

const DAY_MS = 86_400_000;
export const SMART_INDEX_LIMITS = {
  candidatesPerDatabase: OBSERVATION_LIMITS.maxCandidatesPerDatabase,
  candidatesPerSite: OBSERVATION_LIMITS.maxCandidatesPerSite,
  observationsPerInvocation: OBSERVATION_LIMITS.maxWritesPerObservation,
  observationDays: OBSERVATION_LIMITS.bucketDays,
  evaluationCooldownMs: DAY_MS,
  maxSampleRows: 64,
  maxSamplePayloadBytes: 4096,
  expireCandidatesAfterDays: 30,
} as const;

/** A configs row with this prefix and a site_pk stops builds for that site. */
export const SITE_AUTOMATION_OFF_PREFIX = "events.payload-index.site-off.";

export const PAYLOAD_INDEX_POLICIES = ["auto", "pinned", "disabled"] as const;
export type PayloadIndexPolicy = (typeof PAYLOAD_INDEX_POLICIES)[number];

const buildRecommendations = {
  index_capacity: "indexCapacity",
  build_extent_unavailable: "buildProofUnavailable",
  build_scan_budget: "buildScanBudget",
  build_target_budget: "buildTargetBudget",
  build_size_unavailable: "buildProofUnavailable",
  build_size_stale: "buildProofUnavailable",
  build_storage_budget: "buildStorageBudget",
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
  readonly site_pk: number;
  readonly event_name_id: number;
  readonly event_name: string;
  readonly path: string;
  readonly value_type: number;
  readonly status: "candidate" | "evaluating" | "effective" | "deprecated";
  readonly policy: PayloadIndexPolicy;
  readonly physical_status:
    "absent" | "creating" | "ready" | "dropping" | "error";
  readonly first_observed_at: number | null;
  readonly last_observed_at: number | null;
  readonly last_evaluated_at: number | null;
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

const READ_CANDIDATES = `SELECT i.id, s.site_id, i.site_pk, i.event_name_id,
    n.name AS event_name, i.path, i.value_type, i.status, i.policy,
    i.physical_status, i.first_observed_at, i.last_observed_at,
    i.last_evaluated_at, i.last_error_code, i.observation_buckets_json, i.revision,
    i.observed_index_plan_uses, i.estimated_saved_rows, i.observed_build_rows_written,
    EXISTS(SELECT 1 FROM configs WHERE config_key='${SITE_AUTOMATION_OFF_PREFIX}'||i.site_pk) AS site_off
  FROM event_payload_indexes i
  INNER JOIN site_identities s ON s.site_pk = i.site_pk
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
    nextSampleAt:
      row.last_evaluated_at === null
        ? null
        : row.last_evaluated_at + SMART_INDEX_LIMITS.evaluationCooldownMs,
    revision: row.revision,
    recent,
    recommendation: recommendation(row, recent),
    lastErrorCode: row.last_error_code,
    verifiedPlanUses: row.observed_index_plan_uses,
    estimatedNetSavedRows: row.estimated_saved_rows,
    measuredBuildWrites: row.observed_build_rows_written,
  };
}

export async function readSmartIndexDiagnostics(
  db: DatabaseRuntime,
  afterId: number,
  now: number,
  automatic = false,
) {
  const { results } = await db.all<CandidateRow>({
    sql: `${READ_CANDIDATES} WHERE i.id > ? ORDER BY i.id LIMIT ?`,
    bindings: [afterId, PAGE_SIZE + 1],
    tag: "events.payload_index.diagnostics",
  });
  const page = results.slice(0, PAGE_SIZE);
  return {
    mode: automatic ? ("managed" as const) : ("observation" as const),
    limits: SMART_INDEX_LIMITS,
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
  const { meta } = await db.run({
    sql: `UPDATE event_payload_indexes
      SET last_evaluated_at = ?, revision = revision + 1, updated_at = ?
      WHERE id = ? AND revision = ? AND first_observed_at IS ?
        AND (last_evaluated_at IS NULL OR last_evaluated_at <= ?)`,
    bindings: [
      now,
      Math.floor(now / 1000),
      candidate.id,
      candidate.revision,
      candidate.firstObservedAt,
      now - SMART_INDEX_LIMITS.evaluationCooldownMs,
    ],
    tag: "events.payload_index.claim_sample",
  });
  if (meta.changes !== 1) return null;

  const path =
    "$" +
    row.path
      .split("/")
      .slice(1)
      .map((part) => `."${part}"`)
      .join("");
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
