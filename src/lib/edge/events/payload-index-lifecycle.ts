import { z } from "zod";

import type { DatabaseRuntime } from "@/lib/db";

import {
  isScalarIndexPath,
  payloadIndexExpressions,
} from "./payload-index-shape";

const OWNED_PREFIX = "events.payload-index.owned.";
const CURSOR_KEY = "events.payload-index.reconcile-cursor";
const PHASE_LEASE_MS = 5 * 60 * 1000;
const RECOVERY_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const RECONCILE_LIMIT = 4;

const indexIdentitySchema = z
  .object({
    sitePk: z.number().int().positive(),
    eventNameId: z
      .number()
      .int()
      .refine((id) => id !== 0),
    path: z.string().refine(isScalarIndexPath),
    valueType: z.union([z.literal(1), z.literal(2)]),
  })
  .strict();

const ownershipSchema = z
  .object({
    version: z.literal(1),
    identity: indexIdentitySchema,
    claimedUntil: z.number().int().nonnegative(),
    proof: z.enum(["pending", "owned"]),
  })
  .strict();

interface PhysicalRegistryRow {
  readonly id: number;
  readonly revision: number;
  readonly status: "candidate" | "evaluating" | "effective" | "deprecated";
  readonly physical_status:
    "absent" | "creating" | "ready" | "dropping" | "error";
  readonly phase_changed_at: number | null;
  readonly last_error_code: string | null;
}

async function canonicalDefinition(
  identity: z.infer<typeof indexIdentitySchema>,
) {
  const { sitePk, eventNameId, path, valueType } = identity;
  const bytes = new TextEncoder().encode(
    JSON.stringify([1, sitePk, eventNameId, path, valueType]),
  );
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const hash = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  const name = "idx_evt_payload_v1_" + hash.slice(0, 32);
  const { safe, value } = payloadIndexExpressions(path, valueType);
  return {
    name,
    hash,
    ownerKey: OWNED_PREFIX + name,
    sqliteSchemaSql: `CREATE INDEX ${name} ON events(site_pk,(${safe}),(${value}),occurred_at,event_pk) WHERE site_pk=${sitePk} AND event_name_id=${eventNameId}`,
  };
}

export async function payloadIndexOwnership(
  identity: z.input<typeof indexIdentitySchema>,
  claimedUntil: number,
) {
  const owner = ownershipSchema.parse({
    version: 1,
    identity,
    claimedUntil,
    proof: "owned",
  });
  const definition = await canonicalDefinition(owner.identity);
  return {
    ...definition,
    ownerJson: JSON.stringify(owner),
    pendingOwnerJson: JSON.stringify({ ...owner, proof: "pending" }),
  };
}

/**
 * Match the independently retained owner to SQLite's actual definition. A
 * missing registry row is expected after project deletion. A colliding name
 * or definition is never adopted. Registry repairs do not issue DDL.
 */
export async function reconcilePayloadIndexOwnership(
  db: DatabaseRuntime,
  now: number,
  shouldStop?: () => unknown,
): Promise<{ repaired: number; orphaned: number; conflicts: number }> {
  const lowerBound = OWNED_PREFIX;
  const upperBound = OWNED_PREFIX.slice(0, -1) + "/";
  const owners = await db.all<{ config_key: string; value_json: string }>({
    sql: `SELECT config_key, value_json FROM configs WHERE config_key > coalesce((
        SELECT CASE WHEN json_valid(value_json) THEN json_extract(value_json, '$.after') END
        FROM configs WHERE config_key = ?
      ), ?) AND config_key >= ? AND config_key < ?
      ORDER BY config_key LIMIT ?`,
    bindings: [CURSOR_KEY, lowerBound, lowerBound, upperBound, RECONCILE_LIMIT],
    tag: "events.payload_index.ownership",
  });
  const summary = { repaired: 0, orphaned: 0, conflicts: 0 };
  let after: string | undefined;
  for (const { config_key, value_json } of owners.results) {
    if (shouldStop?.()) break;
    after = config_key;
    const owner = ownershipSchema.safeParse(parseJson(value_json));
    if (!owner.success) {
      summary.conflicts += 1;
      continue;
    }
    const { identity, claimedUntil, proof } = owner.data;
    if (claimedUntil > now) continue;
    const expected = await payloadIndexOwnership(identity, claimedUntil);
    if (config_key !== expected.ownerKey) {
      summary.conflicts += 1;
      continue;
    }
    const records = await db.all<PhysicalRegistryRow>({
      sql: `SELECT id, revision, status, physical_status, phase_changed_at, last_error_code
        FROM event_payload_indexes
        WHERE site_pk = ? AND event_name_id = ? AND path = ? AND value_type = ?
          AND physical_index_name = ? AND definition_hash = ? AND definition_version = 1`,
      bindings: [
        identity.sitePk,
        identity.eventNameId,
        identity.path,
        identity.valueType,
        expected.name,
        expected.hash,
      ],
      tag: "events.payload_index.owned_registry",
    });
    const row = records.results[0];
    if ((row?.phase_changed_at ?? 0) + PHASE_LEASE_MS > now) continue;
    const schema = await db.all<{ tbl_name: string; sql: string | null }>({
      sql: "SELECT tbl_name, sql FROM sqlite_schema WHERE type = 'index' AND name = ?",
      bindings: [expected.name],
      tag: "events.payload_index.physical_schema",
    });
    const found = schema.results[0];
    const matches =
      proof === "owned" &&
      found?.tbl_name === "events" &&
      found.sql === expected.sqliteSchemaSql;
    if (found && !matches) summary.conflicts += 1;
    if (!row) {
      if (matches) summary.orphaned += 1;
      if (!found) {
        // The ledger can outlive a deleted site, and its lease bars cleanup
        // before an interrupted CREATE/DROP has had time to finish.
        await db.run({
          sql: "DELETE FROM configs WHERE config_key = ? AND value_json = ?",
          bindings: [config_key, value_json],
          tag: "events.payload_index.clear_empty_owner",
        });
      }
      continue;
    }
    const physical = matches ? "ready" : found ? "error" : "absent";
    const error = matches
      ? null
      : found
        ? "definition_conflict"
        : "physical_missing";
    if (row.physical_status === physical && row.last_error_code === error)
      continue;
    const status =
      !matches && row.status === "effective" ? "deprecated" : row.status;
    const result = await db.run({
      sql: `UPDATE event_payload_indexes SET physical_status = ?, status = ?, last_error_code = ?,
        phase_changed_at = ?, cooldown_until = ?, updated_at = ?, revision = revision + 1
        WHERE id = ? AND revision = ? AND physical_index_name = ? AND definition_hash = ?
          AND EXISTS (SELECT 1 FROM configs WHERE config_key = ? AND value_json = ?)`,
      bindings: [
        physical,
        status,
        error,
        now,
        matches ? null : now + RECOVERY_COOLDOWN_MS,
        Math.floor(now / 1000),
        row.id,
        row.revision,
        expected.name,
        expected.hash,
        config_key,
        value_json,
      ],
      tag: "events.payload_index.repair_physical_status",
    });
    summary.repaired += Number(result.meta?.changes ?? 0);
  }
  if (after && owners.results.length === RECONCILE_LIMIT) {
    await db.run({
      sql: `INSERT INTO configs(config_key, value_json) VALUES (?, ?)
        ON CONFLICT(config_key) DO UPDATE SET value_json = excluded.value_json, updated_at = unixepoch()`,
      bindings: [CURSOR_KEY, JSON.stringify({ after })],
      tag: "events.payload_index.reconcile_checkpoint",
    });
  } else if (!shouldStop?.()) {
    await db.run({
      sql: "DELETE FROM configs WHERE config_key = ?",
      bindings: [CURSOR_KEY],
      tag: "events.payload_index.clear_reconcile_checkpoint",
    });
  }
  return summary;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}
