import type { DatabaseRuntime } from "@/lib/db";
import { compileExactJsonPointerPredicate } from "@/lib/edge/analytics/providers/d1/internal/filter-json-pointer";
import {
  compileSmartIndexHits,
  SMART_INDEX_HITS,
} from "@/lib/edge/analytics/providers/d1/internal/payload-index-query";
import type {
  CanonicalJsonPath,
  FilterCondition,
} from "@/lib/filter-contract/filters";

import { payloadIndexOwnership } from "./payload-index-lifecycle";
import {
  decodePayloadObservationBuckets,
  OBSERVATION_LIMITS,
} from "./payload-index-observation";
import {
  isScalarIndexPath,
  type PayloadValueType,
  scalarJsonPath,
} from "./payload-index-shape";
import {
  SITE_AUTOMATION_OFF_PREFIX,
  SMART_INDEX_ENABLED_KEY,
} from "./smart-index-diagnostics";

const DAY_MS = 86_400_000;
const LEASE_MS = 5 * 60 * 1_000;
const DDL_KEY = "events.payload-index.ddl-budget";
const OWNER_PREFIX = "events.payload-index.owned.idx_evt_payload_v1_";
// Workerd capacity fixtures cover these full-table spans and target payload
// envelopes. Keep matching writes separate from the entire table's CREATE scan.
// A cloud D1 CREATE near this span took up to 1.4 s, stalling reads and writes.
const MAX_BUILD_EVENT_SPAN = 1_048_576;
const PAYLOAD_BYTES_PER_FACT = 256;
const MAX_FACT_BYTES = 4096;
// A Free D1 database cannot pass 500 MB, so a larger one is on the paid plan.
const FREE_DATABASE_BYTES = 524_288_000;
const FREE_PLAN = { facts: 16_384, databaseBytes: 400_000_000 };
// Below the 10 GB a paid D1 database can hold.
const PAID_PLAN = { facts: 65_536, databaseBytes: 9_000_000_000 };
const DATABASE_GROWTH_RESERVE = 16 * 1024 * 1024;
const STORAGE_PROOF_TTL_MS = 5000;
const MAX_OWNED = 4;
const MAX_SITE_OWNED = 2;
const READ_WINDOW_MS = 14 * DAY_MS;
const MIN_PERSISTENT_DEMAND = 8;
const MAX_TRIAL_ATTEMPTS = 8;
// The Free plan's daily quota ratio. The paid overage ratio (1,000) would
// leave self-hosted sites without indexes to save cents.
const WRITE_COST_IN_READS = 50;
// A trial that failed its evaluation waits for a new observation window.
const FAILED_TRIAL_COOLDOWN_MS = OBSERVATION_LIMITS.bucketDays * DAY_MS;

/** What one CREATE INDEX may cost, judged from the database's own size. */
export function payloadIndexBuildLimits(size: number) {
  const plan = size > FREE_DATABASE_BYTES ? PAID_PLAN : FREE_PLAN;
  return { ...plan, payloadBytes: plan.facts * PAYLOAD_BYTES_PER_FACT };
}

interface ManagedCandidate {
  readonly id: number;
  readonly site_pk: number;
  readonly event_name_id: number;
  readonly path: string;
  readonly value_type: PayloadValueType;
  readonly policy: "auto" | "pinned" | "disabled";
  readonly status: "candidate" | "evaluating" | "effective" | "deprecated";
  readonly physical_status:
    "absent" | "creating" | "ready" | "dropping" | "error";
  readonly physical_index_name: string | null;
  readonly observed_build_rows_written: number;
  readonly observation_buckets_json: string;
  readonly last_observed_at: number | null;
  readonly index_created_at: number | null;
  readonly phase_changed_at: number | null;
  readonly last_error_code: string | null;
  readonly revision: number;
  /** Read only for ready rows. */
  readonly site_off?: number;
}

const candidateColumns = `id, site_pk, event_name_id, path, value_type, policy, status,
  physical_status, physical_index_name, observed_build_rows_written,
  observation_buckets_json, last_observed_at, index_created_at, phase_changed_at, last_error_code, revision`;

// INTEGER PRIMARY KEY is SQLite's rowid. This inclusive span is an upper
// bound even when IDs have holes. Endpoint seeks avoid a database-wide scan.
const eventExtentSql = `SELECT
  (SELECT min(event_pk) FROM events) AS first_pk,
  (SELECT max(event_pk) FROM events) AS last_pk`;
const targetVolumeSql = (
  facts: number,
) => `SELECT count(*) AS scoped, coalesce(max(bytes),0) AS max_bytes,
  coalesce(sum(bytes),0) AS payload_bytes, coalesce(sum(received_at>=?),0) AS recent
  FROM (SELECT received_at, max(payload_bytes,length(CAST(properties_json AS BLOB))) AS bytes
    FROM events WHERE site_pk=? AND event_name_id=? LIMIT ${facts + 1})`;

interface EventExtent {
  readonly first_pk: number | null;
  readonly last_pk: number | null;
}
interface TargetVolume {
  readonly scoped: number;
  readonly max_bytes: number;
  readonly payload_bytes: number;
  readonly recent: number;
}

function eventSpan(extent: EventExtent | undefined) {
  if (extent?.first_pk === null && extent.last_pk === null) return 0;
  if (
    !extent ||
    extent.first_pk === null ||
    extent.last_pk === null ||
    !Number.isSafeInteger(extent.first_pk) ||
    !Number.isSafeInteger(extent.last_pk) ||
    extent.first_pk < 1 ||
    extent.last_pk < extent.first_pk
  )
    return null;
  return extent.last_pk - extent.first_pk + 1;
}

function identity(row: ManagedCandidate) {
  return {
    sitePk: row.site_pk,
    eventNameId: row.event_name_id,
    path: row.path,
    valueType: row.value_type,
  };
}

async function claimDailyDdlBudget(db: DatabaseRuntime, now: number) {
  const day = Math.floor(now / DAY_MS);
  const { meta } = await db.run({
    sql: `INSERT INTO configs(config_key, value_json) VALUES (?, json_object('day', CAST(? AS INTEGER), 'lease', CAST(? AS INTEGER)))
      ON CONFLICT(config_key) DO UPDATE SET value_json=excluded.value_json, updated_at=unixepoch()
      WHERE CASE WHEN json_valid(configs.value_json) THEN
        json_type(configs.value_json, '$.day')='integer'
        AND json_type(configs.value_json, '$.lease')='integer'
        AND json_extract(configs.value_json, '$.day') < ?
        AND json_extract(configs.value_json, '$.lease') <= ?
      ELSE 0 END`,
    bindings: [DDL_KEY, day, now + LEASE_MS, day, now],
    tag: "events.payload_index.claim_ddl_budget",
  });
  return meta.changes === 1;
}

function recentDemand(row: ManagedCandidate, now: number) {
  const day = Math.floor(now / DAY_MS);
  const buckets = Object.entries(
    decodePayloadObservationBuckets(row.observation_buckets_json),
  ).filter(
    ([key]) => +key <= day && +key > day - OBSERVATION_LIMITS.bucketDays,
  );
  return {
    requests: buckets.reduce(
      (sum, [, entry]) => sum + entry.managedRequests,
      0,
    ),
    measured: buckets.reduce(
      (sum, [, entry]) => sum + entry.costedStatements,
      0,
    ),
    rowsRead: buckets.reduce((sum, [, entry]) => sum + entry.rowsRead, 0),
    days: buckets.filter(([, entry]) => entry.managedRequests > 0).length,
  };
}

async function trialBudget(
  db: DatabaseRuntime,
  row: ManagedCandidate,
  demand: ReturnType<typeof recentDemand>,
  now: number,
) {
  const owned = await db.all<{ total: number; sites: number; names: number }>({
    sql: `SELECT count(*) AS total, coalesce(sum(site_pk=?),0) AS sites,
      coalesce(sum(site_pk=? AND event_name_id=?),0) AS names
      FROM event_payload_indexes WHERE physical_index_name IS NOT NULL`,
    bindings: [row.site_pk, row.site_pk, row.event_name_id],
    tag: "events.payload_index.capacity",
  });
  const counts = owned.results[0];
  if (
    !counts ||
    counts.total >= MAX_OWNED ||
    counts.sites >= MAX_SITE_OWNED ||
    counts.names > 0
  )
    return "index_capacity";
  const extent = await db.all<EventExtent>({
    sql: eventExtentSql,
    tag: "events.payload_index.build_extent",
  });
  const span = eventSpan(extent.results[0]);
  if (span === null) return "build_extent_unavailable";
  if (span > MAX_BUILD_EVENT_SPAN) return "build_scan_budget";
  const measuredFrom = Date.now();
  const facts = await db.all<TargetVolume>({
    sql: targetVolumeSql(PAID_PLAN.facts),
    bindings: [now - READ_WINDOW_MS, row.site_pk, row.event_name_id],
    tag: "events.payload_index.build_budget",
  });
  const estimate = facts.results[0];
  const size = facts.meta?.size_after;
  if (
    !estimate ||
    [
      estimate.scoped,
      estimate.max_bytes,
      estimate.payload_bytes,
      estimate.recent,
    ].some((value) => !Number.isSafeInteger(value) || value < 0)
  )
    return "build_extent_unavailable";
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size <= 0)
    return "build_size_unavailable";
  const limits = payloadIndexBuildLimits(size);
  if (
    estimate.scoped < 32 ||
    estimate.scoped > limits.facts ||
    estimate.max_bytes > MAX_FACT_BYTES ||
    estimate.payload_bytes > limits.payloadBytes
  )
    return "build_target_budget";
  // Promotion needs savings above the write cost of one entry per scoped event
  // plus one per recent event. An index that cannot reach that would only be built and dropped.
  if (
    row.policy !== "pinned" &&
    demand.requests * (demand.rowsRead / demand.measured) <
      WRITE_COST_IN_READS * (estimate.scoped + estimate.recent)
  )
    return "build_low_benefit";
  const storageHeadroom = limits.databaseBytes - DATABASE_GROWTH_RESERVE - size;
  if (
    Math.max(8192, 2 * (estimate.payload_bytes + estimate.scoped * 128)) >
    storageHeadroom
  )
    return "build_storage_budget";
  if (Date.now() - measuredFrom >= STORAGE_PROOF_TTL_MS)
    return "build_size_stale";
  return { measuredFrom, storageHeadroom, limits };
}

async function trialCondition(
  db: DatabaseRuntime,
  row: ManagedCandidate,
  now: number,
) {
  const path = scalarJsonPath(row.path);
  const sample = await db.all<{ value: string | number }>({
    sql: `WITH recent AS MATERIALIZED (
        SELECT properties_json FROM events
        WHERE site_pk=? AND event_name_id=? AND occurred_at>=? AND occurred_at<?
          AND payload_bytes<=?
        ORDER BY occurred_at DESC,event_pk DESC LIMIT 64
      ), fields AS (
        SELECT json_extract(properties_json,?) AS value, json_type(properties_json,?) AS type FROM recent
      )
      SELECT value FROM fields WHERE (type='text' AND ?=1) OR (type IN ('integer','real') AND ?=2)
      GROUP BY value ORDER BY count(*) DESC,value LIMIT 1`,
    bindings: [
      row.site_pk,
      row.event_name_id,
      now - READ_WINDOW_MS,
      now,
      MAX_FACT_BYTES,
      path,
      path,
      row.value_type,
      row.value_type,
    ],
    tag: "events.payload_index.eval_sample",
  });
  const value = sample.results[0]?.value;
  if (typeof value !== "string" && typeof value !== "number") return null;
  return {
    kind: "condition",
    target: { kind: "event-payload", path: row.path as CanonicalJsonPath },
    operator: "eq",
    value,
  } satisfies FilterCondition;
}

async function evaluateReadyCandidate(
  db: DatabaseRuntime,
  row: ManagedCandidate,
  now: number,
) {
  const extent = await db.all<EventExtent>({
    sql: eventExtentSql,
    tag: "events.payload_index.eval_extent",
  });
  const span = eventSpan(extent.results[0]);
  if (span === null) return false;
  const {
    results: [volume],
    meta: volumeMeta,
  } = await db.all<{ scoped: number; recent: number }>({
    sql: `SELECT count(*) AS scoped, coalesce(sum(received_at>=?),0) AS recent
      FROM (SELECT received_at FROM events WHERE site_pk=? AND event_name_id=? LIMIT ${PAID_PLAN.facts + 1})`,
    bindings: [now - READ_WINDOW_MS, row.site_pk, row.event_name_id],
    tag: "events.payload_index.eval_write_exposure",
  });
  if (
    !volume ||
    !Number.isSafeInteger(volume.scoped) ||
    !Number.isSafeInteger(volume.recent) ||
    volume.recent < 0 ||
    volume.recent > volume.scoped ||
    volume.scoped > payloadIndexBuildLimits(volumeMeta?.size_after ?? 0).facts
  )
    return false;
  const condition = await trialCondition(db, row, now);
  const window = { startMs: now - READ_WINDOW_MS, endExclusiveMs: now };
  const hits =
    condition && compileSmartIndexHits(identity(row), condition, window);
  if (!condition || !hits || !row.physical_index_name) return false;
  // A lost CREATE reply leaves no measurement: one write per scoped event.
  const buildWrites = row.observed_build_rows_written || volume.scoped;
  const indexed = `WITH ${hits.sql} SELECT count(*) AS n FROM ${SMART_INDEX_HITS}`;
  const plan = await db.all<{ detail: string }>({
    sql: "EXPLAIN QUERY PLAN " + indexed,
    bindings: hits.bindings,
    tag: "events.payload_index.eval_plan",
  });
  const uses = plan.results.filter(
    ({ detail }) =>
      detail.includes("USING INDEX " + row.physical_index_name) ||
      detail.includes("USING COVERING INDEX " + row.physical_index_name),
  ).length;
  if (uses < 2) return false;
  const exact = compileExactJsonPointerPredicate(condition, "e");
  const raw = await db.all<{ n: number }>({
    sql: `SELECT count(*) AS n FROM events e
      WHERE site_pk=? AND event_name_id=? AND occurred_at>=? AND occurred_at<? AND ${exact.sql}`,
    bindings: [
      row.site_pk,
      row.event_name_id,
      window.startMs,
      window.endExclusiveMs,
      ...exact.bindings,
    ],
    tag: "events.payload_index.eval_baseline",
  });
  const optimized = await db.all<{ n: number }>({
    sql: indexed,
    bindings: hits.bindings,
    tag: "events.payload_index.eval_indexed",
  });
  const before = raw.meta?.rows_read;
  const after = optimized.meta?.rows_read;
  if (
    raw.results[0]?.n !== optimized.results[0]?.n ||
    typeof before !== "number" ||
    typeof after !== "number" ||
    !Number.isSafeInteger(before) ||
    !Number.isSafeInteger(after) ||
    after < 0 ||
    before <= after
  )
    return false;
  // Count sampled demand only, assuming one relevant read per request.
  const demand = recentDemand(row, now);
  const saved = (before - after) * demand.requests;
  // The regression probe reports a read-equivalent score. Budget for the CREATE's observed writes,
  // an additional index write for each recent target fact, and this probe.
  const budget =
    span +
    2 * buildWrites +
    before +
    after +
    WRITE_COST_IN_READS * (buildWrites + volume.recent);
  if (saved <= budget || after * 2 > before) return false;
  const { meta } = await db.run({
    sql: `UPDATE event_payload_indexes SET status='effective', observed_index_plan_uses=?,
      estimated_saved_rows=?, last_evaluated_at=?, last_error_code=NULL, updated_at=unixepoch(),
      revision=revision+1 WHERE id=? AND revision=? AND policy<>'disabled' AND physical_status='ready'`,
    bindings: [uses, saved - budget, now, row.id, row.revision],
    tag: "events.payload_index.promote",
  });
  return meta.changes === 1;
}

async function retire(
  db: DatabaseRuntime,
  row: ManagedCandidate,
  now: number,
  cooldownMs = DAY_MS,
) {
  const owner = await payloadIndexOwnership(identity(row), now);
  if (row.physical_index_name !== owner.name) return false;
  const lookup = await db.all<{ sql: string; owner_json: string }>({
    sql: `SELECT s.sql, c.value_json AS owner_json FROM sqlite_schema s
      JOIN configs c ON c.config_key=? AND json_valid(c.value_json)
      WHERE s.name=? AND s.tbl_name='events' AND s.type='index'
        AND json_extract(c.value_json,'$.identity.sitePk')=?
        AND json_extract(c.value_json,'$.identity.eventNameId')=?
        AND json_extract(c.value_json,'$.identity.path')=?
        AND json_extract(c.value_json,'$.identity.valueType')=?
        AND json_extract(c.value_json,'$.proof')='owned'
        AND json_extract(c.value_json,'$.claimedUntil')<=?`,
    bindings: [
      owner.ownerKey,
      owner.name,
      row.site_pk,
      row.event_name_id,
      row.path,
      row.value_type,
      now,
    ],
    tag: "events.payload_index.retire_check",
  });
  const observed = lookup.results[0];
  if (
    observed?.sql !== owner.sqliteSchemaSql ||
    !(await claimDailyDdlBudget(db, now))
  )
    return false;
  const { meta } = await db.run({
    sql: `UPDATE event_payload_indexes SET physical_status='dropping',
      phase_changed_at=?,revision=revision+1 WHERE id=? AND revision=? AND policy<>'pinned'
      AND physical_status='ready' AND physical_index_name=?`,
    bindings: [now, row.id, row.revision, owner.name],
    tag: "events.payload_index.claim_drop",
  });
  if (meta.changes !== 1) return false;
  await db.batch([
    {
      sql: `SELECT CASE WHEN EXISTS(
        SELECT 1 FROM sqlite_schema WHERE type='index' AND name=? AND sql=?
      ) AND EXISTS(
        SELECT 1 FROM event_payload_indexes WHERE id=? AND revision=? AND physical_status='dropping'
          AND policy<>'pinned' AND physical_index_name=? AND definition_hash=?
      ) AND EXISTS(
        SELECT 1 FROM configs WHERE config_key=? AND value_json=?
      ) THEN 1 ELSE json('smart_index_drop_conflict') END AS admitted`,
      bindings: [
        owner.name,
        owner.sqliteSchemaSql,
        row.id,
        row.revision + 1,
        owner.name,
        owner.hash,
        owner.ownerKey,
        observed.owner_json,
      ],
      tag: "events.payload_index.drop_guard",
    },
    {
      sql: "DROP INDEX " + owner.name,
      tag: "events.payload_index.drop",
    },
    {
      sql: `UPDATE event_payload_indexes SET status='deprecated',physical_status='absent',
        physical_index_name=NULL,definition_hash=NULL,index_dropped_at=?,cooldown_until=?,revision=revision+1
        WHERE id=? AND physical_index_name=?`,
      bindings: [now, now + cooldownMs, row.id, owner.name],
      tag: "events.payload_index.finish_drop",
    },
    {
      sql: "DELETE FROM configs WHERE config_key = ?",
      bindings: [owner.ownerKey],
      tag: "events.payload_index.clear_dropped_owner",
    },
  ]);
  return true;
}

async function createTrial(
  db: DatabaseRuntime,
  row: ManagedCandidate,
  now: number,
  demand: ReturnType<typeof recentDemand>,
  shouldStop?: () => unknown,
) {
  const budget = await trialBudget(db, row, demand, now);
  if (shouldStop?.()) return false;
  if (typeof budget === "string") {
    await db.run({
      sql: `UPDATE event_payload_indexes SET last_error_code=?,cooldown_until=?,
        updated_at=unixepoch(),revision=revision+1
        WHERE id=? AND revision=? AND physical_status='absent' AND physical_index_name IS NULL`,
      bindings: [budget, now + DAY_MS, row.id, row.revision],
      tag: "events.payload_index.record_refusal",
    });
    return false;
  }
  if (!(await claimDailyDdlBudget(db, now))) return false;
  const owner = await payloadIndexOwnership(identity(row), now + LEASE_MS);
  const candidate = [
    row.id,
    row.revision,
    row.site_pk,
    row.event_name_id,
    row.path,
    row.value_type,
  ];
  const claimed = await db.batch([
    {
      sql: `INSERT INTO configs(config_key,value_json)
        SELECT ?,? FROM event_payload_indexes WHERE id=? AND revision=?
          AND site_pk=? AND event_name_id=? AND path=? AND value_type=? AND policy<>'disabled'
          AND physical_status='absent' AND physical_index_name IS NULL
          AND NOT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='index' AND name=?)
          AND (SELECT count(*) FROM configs WHERE config_key>=? AND config_key<?)<?
        ON CONFLICT(config_key) DO NOTHING`,
      bindings: [
        owner.ownerKey,
        owner.pendingOwnerJson,
        ...candidate,
        owner.name,
        OWNER_PREFIX,
        OWNER_PREFIX + "~",
        MAX_OWNED,
      ],
      tag: "events.payload_index.reserve_owner",
    },
    {
      sql: `UPDATE event_payload_indexes SET status='evaluating',physical_status='creating',last_error_code=NULL,
        physical_index_name=?,definition_hash=?,definition_version=1,phase_changed_at=?,revision=revision+1
        WHERE id=? AND revision=? AND site_pk=? AND event_name_id=? AND path=? AND value_type=?
          AND EXISTS(SELECT 1 FROM configs WHERE config_key=? AND value_json=?)`,
      bindings: [
        owner.name,
        owner.hash,
        now,
        ...candidate,
        owner.ownerKey,
        owner.pendingOwnerJson,
      ],
      tag: "events.payload_index.claim_create",
    },
  ]);
  if (claimed[0]?.meta?.changes !== 1 || claimed[1]?.meta?.changes !== 1)
    return false;
  if (shouldStop?.()) return false;
  // D1 batches are transactional. Only a successful CREATE can turn its
  // pending reservation into proof that the database owns the physical index.
  const [guard, result, receipt] = await db.batch([
    {
      sql: `WITH extent AS (${eventExtentSql}), volume AS (${targetVolumeSql(budget.limits.facts)})
        SELECT CASE WHEN first_pk>0 AND last_pk>=first_pk AND last_pk<=9007199254740991
        AND last_pk-first_pk+1<=?
        AND scoped BETWEEN 32 AND ? AND max_bytes<=? AND payload_bytes<=?
        AND max(8192, 2 * (payload_bytes + scoped * 128))<=?
        AND cast(unixepoch('subsec')*1000 AS INTEGER) BETWEEN ? AND ?
        AND (SELECT count(*) FROM event_payload_indexes WHERE physical_index_name IS NOT NULL)<=?
        AND (SELECT count(*) FROM event_payload_indexes WHERE site_pk=? AND physical_index_name IS NOT NULL)<=?
        AND (SELECT count(*) FROM event_payload_indexes WHERE site_pk=? AND event_name_id=? AND physical_index_name IS NOT NULL)=1
        AND EXISTS(SELECT 1 FROM event_payload_indexes WHERE id=? AND revision=?
          AND physical_status='creating' AND physical_index_name=? AND definition_hash=? AND policy<>'disabled'
          AND site_pk=? AND event_name_id=? AND path=? AND value_type=?)
        AND EXISTS(SELECT 1 FROM configs WHERE config_key=? AND value_json=?)
        AND NOT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='index' AND name=?)
        AND NOT EXISTS(SELECT 1 FROM configs WHERE config_key=?)
        AND EXISTS(SELECT 1 FROM configs WHERE config_key=?)
        THEN 1 ELSE json('smart_index_build_guard') END AS admitted
        FROM extent CROSS JOIN volume`,
      bindings: [
        now - READ_WINDOW_MS,
        row.site_pk,
        row.event_name_id,
        MAX_BUILD_EVENT_SPAN,
        budget.limits.facts,
        MAX_FACT_BYTES,
        budget.limits.payloadBytes,
        budget.storageHeadroom,
        budget.measuredFrom - 1000,
        budget.measuredFrom + STORAGE_PROOF_TTL_MS,
        MAX_OWNED,
        row.site_pk,
        MAX_SITE_OWNED,
        row.site_pk,
        row.event_name_id,
        row.id,
        row.revision + 1,
        owner.name,
        owner.hash,
        row.site_pk,
        row.event_name_id,
        row.path,
        row.value_type,
        owner.ownerKey,
        owner.pendingOwnerJson,
        owner.name,
        SITE_AUTOMATION_OFF_PREFIX + row.site_pk,
        SMART_INDEX_ENABLED_KEY,
      ],
      tag: "events.payload_index.build_guard",
    },
    { sql: owner.sqliteSchemaSql, tag: "events.payload_index.create" },
    {
      sql: `UPDATE configs SET value_json=?,updated_at=unixepoch()
        WHERE config_key=? AND value_json=?`,
      bindings: [owner.ownerJson, owner.ownerKey, owner.pendingOwnerJson],
      tag: "events.payload_index.confirm_owner",
    },
  ]);
  if (!guard?.success || !result?.success || receipt?.meta?.changes !== 1)
    return false;
  const observedBuildRows = result.meta?.rows_written;
  await db.run({
    sql: `UPDATE event_payload_indexes SET physical_status='ready',
      index_created_at=?,observed_build_rows_written=?,phase_changed_at=?,revision=revision+1
      WHERE id=? AND revision=? AND physical_index_name=?
        AND EXISTS(SELECT 1 FROM configs WHERE config_key=? AND value_json=?)`,
    bindings: [
      now,
      typeof observedBuildRows === "number" &&
      Number.isSafeInteger(observedBuildRows) &&
      observedBuildRows > 0
        ? observedBuildRows
        : 0,
      now,
      row.id,
      row.revision + 1,
      owner.name,
      owner.ownerKey,
      owner.ownerJson,
    ],
    tag: "events.payload_index.finish_create",
  });
  return true;
}

async function dropVerifiedOrphan(db: DatabaseRuntime, now: number) {
  // The ownership row stays after site deletion. Require the site to be
  // absent and the SQLite definition to be byte-for-byte ours.
  const { results } = await db.all<{
    config_key: string;
    value_json: string;
    name: string;
    sql: string;
    sitePk: number;
    eventNameId: number;
    path: string;
    valueType: PayloadValueType;
  }>({
    sql: `WITH owned AS MATERIALIZED (
        SELECT config_key,value_json FROM configs WHERE config_key>=? AND config_key<?
        ORDER BY config_key LIMIT ?
      ), parsed AS (
        SELECT config_key,value_json,substr(config_key,length(?)+1) AS name,
          json_extract(value_json,'$.identity.sitePk') AS sitePk,
          json_extract(value_json,'$.identity.eventNameId') AS eventNameId,
          json_extract(value_json,'$.identity.path') AS path,
          json_extract(value_json,'$.identity.valueType') AS valueType,
          json_extract(value_json,'$.claimedUntil') AS claimedUntil,
          json_extract(value_json,'$.proof') AS proof
        FROM owned WHERE json_valid(value_json)
      )
      SELECT parsed.*,s.sql FROM parsed JOIN sqlite_schema s
        ON s.name=parsed.name AND s.type='index' AND s.tbl_name='events'
      WHERE parsed.claimedUntil<=? AND parsed.proof='owned'
        AND NOT EXISTS(SELECT 1 FROM event_payload_indexes
          WHERE physical_index_name=parsed.name)`,
    bindings: [
      OWNER_PREFIX,
      OWNER_PREFIX + "~",
      MAX_OWNED,
      OWNER_PREFIX.slice(0, -"idx_evt_payload_v1_".length),
      now,
    ],
    tag: "events.payload_index.find_orphans",
  });
  for (const {
    config_key,
    value_json,
    name,
    sql,
    sitePk,
    eventNameId,
    path,
    valueType,
  } of results) {
    if (
      typeof path !== "string" ||
      !isScalarIndexPath(path) ||
      !Number.isSafeInteger(sitePk) ||
      sitePk <= 0 ||
      !Number.isSafeInteger(eventNameId) ||
      eventNameId === 0 ||
      (valueType !== 1 && valueType !== 2)
    )
      continue;
    const expected = await payloadIndexOwnership(
      { sitePk, eventNameId, path, valueType },
      now,
    );
    if (
      config_key !== expected.ownerKey ||
      name !== expected.name ||
      sql !== expected.sqliteSchemaSql
    )
      continue;
    if (!(await claimDailyDdlBudget(db, now))) return false;
    await db.batch([
      {
        sql: `SELECT CASE WHEN EXISTS(
          SELECT 1 FROM sqlite_schema WHERE type='index' AND name=? AND sql=?
        ) AND EXISTS(
          SELECT 1 FROM configs WHERE config_key=? AND value_json=?
        ) AND NOT EXISTS(
          SELECT 1 FROM event_payload_indexes WHERE physical_index_name=?
        ) THEN 1 ELSE json('smart_index_drop_conflict') END AS admitted`,
        bindings: [
          expected.name,
          expected.sqliteSchemaSql,
          config_key,
          value_json,
          expected.name,
        ],
        tag: "events.payload_index.orphan_drop_guard",
      },
      {
        sql: "DROP INDEX " + expected.name,
        tag: "events.payload_index.drop_orphan",
      },
      {
        sql: "DELETE FROM configs WHERE config_key=? AND value_json=?",
        bindings: [config_key, value_json],
        tag: "events.payload_index.clear_orphan",
      },
    ]);
    return true;
  }
  return false;
}

async function releaseAbsentClaims(db: DatabaseRuntime, now: number) {
  const { results } = await db.all<ManagedCandidate>({
    sql: `SELECT ${candidateColumns} FROM event_payload_indexes
      WHERE physical_status='absent' AND physical_index_name IS NOT NULL
        AND cooldown_until<=? ORDER BY id LIMIT ?`,
    bindings: [now, MAX_OWNED],
    tag: "events.payload_index.expired_claims",
  });
  for (const row of results) {
    if (!isScalarIndexPath(row.path)) continue;
    const owner = await payloadIndexOwnership(identity(row), now);
    if (row.physical_index_name !== owner.name) continue;
    await db.batch([
      {
        sql: `UPDATE event_payload_indexes SET physical_index_name=NULL,definition_hash=NULL,
          status='candidate',revision=revision+1 WHERE id=? AND revision=?
          AND physical_status='absent' AND definition_hash=?
          AND NOT EXISTS(SELECT 1 FROM sqlite_schema WHERE name=? AND type='index')`,
        bindings: [row.id, row.revision, owner.hash, owner.name],
        tag: "events.payload_index.release_absent",
      },
      {
        sql: `DELETE FROM configs WHERE config_key=? AND NOT EXISTS(
          SELECT 1 FROM event_payload_indexes WHERE physical_index_name=?
        ) AND NOT EXISTS(SELECT 1 FROM sqlite_schema WHERE name=? AND type='index')`,
        bindings: [owner.ownerKey, owner.name, owner.name],
        tag: "events.payload_index.clear_absent_owner",
      },
    ]);
  }
}

/** Scheduled entrypoint. Requests never call this function or execute DDL. */
export async function managePayloadIndexes(
  db: DatabaseRuntime,
  now: number,
  shouldStop?: () => unknown,
  enabled = true,
) {
  if (shouldStop?.()) return "stopped";
  if (await dropVerifiedOrphan(db, now)) return "dropped";
  await releaseAbsentClaims(db, now);
  const siteOff = `EXISTS(SELECT 1 FROM configs
    WHERE config_key='${SITE_AUTOMATION_OFF_PREFIX}'||event_payload_indexes.site_pk)`;
  // Switched off, an unpinned index only costs writes.
  if (!enabled) {
    const unused = await db.all<ManagedCandidate>({
      sql: `SELECT ${candidateColumns} FROM event_payload_indexes
        WHERE physical_status='ready' AND policy<>'pinned' ORDER BY id LIMIT ?`,
      bindings: [MAX_OWNED],
      tag: "events.payload_index.switched_off",
    });
    for (const row of unused.results) {
      if (shouldStop?.()) return "stopped";
      if (await retire(db, row, now)) return "dropped";
    }
    return "idle";
  }
  const managed = await db.all<ManagedCandidate>({
    sql: `SELECT ${candidateColumns}, ${siteOff} AS site_off FROM event_payload_indexes
      WHERE physical_status='ready' AND (status='evaluating' OR policy='disabled' OR
        (status='effective' AND last_evaluated_at<?) OR
        (policy='auto' AND last_observed_at<?))
      ORDER BY id LIMIT ?`,
    bindings: [now - 7 * DAY_MS, now - 30 * DAY_MS, MAX_OWNED],
    tag: "events.payload_index.maintain_ready",
  });
  for (const row of managed.results) {
    if (shouldStop?.()) return "stopped";
    const inUse =
      row.status === "effective" &&
      (row.last_observed_at ?? 0) >= now - 30 * DAY_MS;
    // A site with automation off keeps what still serves it, and gains nothing.
    if (row.site_off && inUse && row.policy !== "disabled") continue;
    if (
      !row.site_off &&
      row.policy !== "disabled" &&
      (row.status === "evaluating" || inUse) &&
      (await evaluateReadyCandidate(db, row, now))
    )
      return "effective";
    if (
      row.policy !== "pinned" &&
      (row.index_created_at ?? row.phase_changed_at ?? now) <= now - DAY_MS &&
      (await retire(
        db,
        row,
        now,
        row.status === "evaluating" && !row.site_off
          ? FAILED_TRIAL_COOLDOWN_MS
          : DAY_MS,
      ))
    )
      return "dropped";
  }
  if (shouldStop?.()) return "stopped";
  const candidates = await db.all<ManagedCandidate>({
    sql: `SELECT ${candidateColumns} FROM event_payload_indexes
      WHERE physical_status='absent' AND physical_index_name IS NULL
        AND status IN ('candidate','deprecated') AND policy<>'disabled' AND NOT ${siteOff} AND
        (cooldown_until IS NULL OR cooldown_until<=?) AND observed_sql_rows_read>=1000
        AND last_observed_at>=?
      ORDER BY last_error_code IS NOT NULL,last_observed_at DESC,id LIMIT ?`,
    bindings: [
      now,
      now - READ_WINDOW_MS,
      OBSERVATION_LIMITS.maxCandidatesPerDatabase,
    ],
    tag: "events.payload_index.trial_candidates",
  });
  let attempts = 0;
  for (const row of candidates.results) {
    if (shouldStop?.()) return "stopped";
    if (!isScalarIndexPath(row.path)) continue;
    const demand = recentDemand(row, now);
    if (
      demand.requests < MIN_PERSISTENT_DEMAND ||
      demand.measured < 3 ||
      demand.days < 2 ||
      demand.rowsRead < 1000
    )
      continue;
    if (await createTrial(db, row, now, demand, shouldStop)) return "created";
    if (++attempts >= MAX_TRIAL_ATTEMPTS) break;
  }
  return shouldStop?.() ? "stopped" : "idle";
}
