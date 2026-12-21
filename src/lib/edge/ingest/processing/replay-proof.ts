import { createDatabaseRuntime } from "@/lib/db";
import {
  type ExistingEventFact,
  sameTransportFact,
} from "@/lib/edge/ingest/v2/event-preflight";
import type { M3EventRecord } from "@/lib/edge/ingest/v2/writers/event-writer";
import type { Env } from "@/lib/edge/types";
import {
  COLLECT_BATCH_LIMITS,
  type CollectJson,
  type CollectProperties,
} from "@/lib/events/collect-batch-v1";
import { isReservedEventName } from "@/lib/events/registry";
import { ordinaryEventReplaySecret } from "@/lib/secrets";

/** Fresh negative visibility is bounded well below the normalized ordinary
 * event's minimum hot retention (30 minutes less the 30s arrival clamp).
 * A caller unable to complete the admission inside this window drops it. */
export const ORDINARY_REPLAY_NEGATIVE_MAX_AGE_MS = 5_000;
export type OrdinaryReplayAdmission = {
  readonly proof: string;
  readonly checkedAt: number;
};

export function isOrdinaryReplayProof(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

function canonical(value: CollectJson): string {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value !== null && typeof value === "object") {
    return (
      "{" +
      Object.keys(value)
        .sort()
        .map((key) => JSON.stringify(key) + ":" + canonical(value[key]!))
        .join(",") +
      "}"
    );
  }
  return JSON.stringify(value);
}

export type ReplayIdentity =
  | { kind: "visit"; visitId: string }
  | {
      kind: "standalone";
      sessionId: string | null;
      visitorId: string | null;
      userId: string | null;
    };

/** Prove only an already approved original ordinary fact, before projecting
 * name or properties. Standalone identity is the policy-approved fact
 * identity, not unfiltered client claims or a fabricated Visit. */
type ApprovedInput = {
  recordId: string;
  identity: ReplayIdentity;
  occurredAt: number;
  name: string;
  properties: CollectProperties;
};
export async function createOrdinaryReplayProver(env: Env, siteId: string) {
  if (!siteId) throw Error("invalid_ordinary_replay_input");
  const secret = await ordinaryEventReplaySecret(env);
  if (!secret) throw Error("ordinary_replay_unavailable");
  const e = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    e.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return async (input: ApprovedInput): Promise<string> => {
    if (
      !input.recordId ||
      (input.identity.kind === "visit" && !input.identity.visitId) ||
      !Number.isSafeInteger(input.occurredAt) ||
      input.occurredAt < 1 ||
      !input.name ||
      isReservedEventName(input.name)
    )
      throw Error("invalid_ordinary_replay_input");
    // Keep the existing Visit input representation exactly as accepted.
    const identity: CollectJson[] =
      input.identity.kind === "visit"
        ? ["visit", input.identity.visitId]
        : [
            "standalone-v1",
            input.identity.sessionId,
            input.identity.visitorId,
            input.identity.userId,
          ];
    const message = canonical([
      siteId,
      input.recordId,
      "browser",
      ...identity,
      input.occurredAt,
      input.name,
      input.properties,
    ]);
    const value = await crypto.subtle.sign("HMAC", key, e.encode(message));
    return Array.from(new Uint8Array(value), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
  };
}
export async function proveOrdinaryReplayInput(
  env: Env,
  siteId: string,
  input: ApprovedInput,
) {
  return (await createOrdinaryReplayProver(env, siteId))(input);
}

type Candidate = { readonly proof: string; readonly prepared: M3EventRecord };
export type OrdinaryReplayDecision =
  | { kind: "append"; admission: OrdinaryReplayAdmission }
  | { kind: "replay" | "conflict" | "unverifiable" };

/** The production caller will hold the authenticated request's site and call
 * this once for its bounded eligible list; no public receipt is derived.
 * Always use the primary Worker binding, not an unconstrained D1 session. */
export async function prepareOrdinaryReplayBatch(
  env: Env,
  siteId: string,
  candidates: readonly Candidate[],
  now: () => number = Date.now,
): Promise<OrdinaryReplayDecision[]> {
  if (!candidates.length) return [];
  if (
    !siteId ||
    candidates.length > COLLECT_BATCH_LIMITS.maxRecords ||
    candidates.some(
      ({ proof, prepared }) =>
        !isOrdinaryReplayProof(proof) ||
        !prepared.eventId ||
        (prepared.visitId !== null && !prepared.visitId) ||
        prepared.source !== "browser" ||
        prepared.systemId !== null ||
        isReservedEventName(prepared.eventName),
    )
  )
    throw Error("invalid_ordinary_replay_batch");
  const ids = [...new Set(candidates.map(({ prepared }) => prepared.eventId))];
  const checkedAt = now();
  const result = await createDatabaseRuntime(env.DB).all<ExistingEventFact>({
    sql: `SELECT e.event_id,e.event_name_id,n.name,e.occurred_at,e.sequence,e.source,e.visit_id,
      e.session_id,e.visitor_id,e.user_id,e.properties_json,
      NULLIF(lower(hex(e.ordinary_replay_proof)),'') AS replay_input_proof
      FROM events e JOIN event_names n ON n.id=e.event_name_id
      WHERE e.site_pk=(SELECT site_pk FROM site_identities WHERE site_id=?)
        AND e.event_id IN (${ids.map(() => "?").join(",")})`,
    bindings: [siteId, ...ids],
    tag: "ingest.submit.ordinary_replay",
  });
  if (!result.success || !Array.isArray(result.results))
    throw Error("ordinary_replay_lookup_unavailable");
  const stored = new Map(result.results.map((row) => [row.event_id, row]));
  const admitted = new Map<string, string>();
  return candidates.map(({ proof, prepared }) => {
    const original = stored.get(prepared.eventId);
    if (original) {
      if (
        (original.source !== "browser" && original.source !== "unknown") ||
        original.event_name_id < 0
      )
        return { kind: "conflict" };
      if (original.replay_input_proof)
        return {
          kind: original.replay_input_proof === proof ? "replay" : "conflict",
        };
      // Historical NULL rows have no original semantics; only the existing,
      // exact final-fact equality permits acknowledgement.
      return {
        kind: sameTransportFact(original, prepared) ? "replay" : "unverifiable",
      };
    }
    const prior = admitted.get(prepared.eventId);
    if (prior) return { kind: prior === proof ? "replay" : "conflict" };
    admitted.set(prepared.eventId, proof);
    return { kind: "append", admission: { proof, checkedAt } };
  });
}
