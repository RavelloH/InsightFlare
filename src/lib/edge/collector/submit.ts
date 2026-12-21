import { readBoundedBody } from "@/lib/api-v1/application/request-budget";
import { requestIp, verifyCollectToken } from "@/lib/edge/auth/collect-token";
import {
  collectCorsHeaders,
  collectNoContent,
  collectRequestPolicy,
  prepareCollectForward,
  type PreparedCollectForward,
} from "@/lib/edge/collector/collect";
import { expandCustomEventData } from "@/lib/edge/ingest/custom-event-json";
import { resolveTrustedClientTimestamp } from "@/lib/edge/ingest/normalize";
import {
  createOrdinaryReplayProver,
  type OrdinaryReplayAdmission,
  prepareOrdinaryReplayBatch,
  type ReplayIdentity,
} from "@/lib/edge/ingest/processing/replay-proof";
import type { M3EventRecord } from "@/lib/edge/ingest/v2/writers/event-writer";
import type { InvocationLogger } from "@/lib/edge/observability/logger";
import { normalizeSiteSettingsKey } from "@/lib/edge/sites/settings-store";
import type {
  Env,
  IngestTracePayload,
  TrackerClientPayload,
  TrackerPayloadKind,
  TrackerPerformancePayload,
} from "@/lib/edge/types";
import { clampString, coerceString, deriveEuVisitorId } from "@/lib/edge/utils";
import {
  COLLECT_BATCH_LIMITS,
  type CollectBatchV1,
  type CollectProperties,
  type CollectPublicError,
  type CollectPublicIssue,
  type CollectRecordV1,
  validateCollectBatchV1,
} from "@/lib/events/collect-batch-v1";
import { COMMERCE_PATH } from "@/lib/events/commerce-bridge";
import { CUSTOM_DOM_PATH } from "@/lib/events/custom-dom";
import { DATA_LAYER_PATH } from "@/lib/events/data-layer";
import {
  canonicalEventPayload,
  type EventEnvelopeV1,
  jsonNodeCount,
} from "@/lib/events/protocol";
import {
  isReservedEventName,
  OUTBOUND_EVENT_NAME,
  resolveEventName,
} from "@/lib/events/registry";
import { parseStrictJsonObject } from "@/lib/events/strict-json";
import { jsonResponse } from "@/lib/response";
import { visitorDailySaltSecret } from "@/lib/secrets";

/**
 * POST /submit: browser CollectBatch V1 ingestion adapter.
 *
 * Stage 1 (public) validates the whole batch: size, UTF-8, strict JSON,
 * contract and collect token. Any failure rejects every record. Stage 2
 * (private) applies site settings, blocking rules, bot protection and the
 * tracking-strength policy per record through the same code as /collect and
 * delivers the surviving records to the site's Ingest Durable Object.
 * After public validation, private policy and delivery are best effort.
 * The empty 204 is not a WAL receipt: private filters and downstream failures
 * have the same public response.
 */

const SUBMIT_KINDS: ReadonlySet<TrackerPayloadKind> = new Set([
  "pageview",
  "leave",
  "visibility",
  "custom_event",
  "identify",
  "performance",
]);
// Strict JSON scanner budgets derived from the contract limits.
const MAX_BODY_NODES =
  COLLECT_BATCH_LIMITS.maxRecords *
    (COLLECT_BATCH_LIMITS.maxPropertiesNodes + 128) +
  16;
const MAX_BODY_DEPTH = COLLECT_BATCH_LIMITS.maxPropertiesDepth + 6;
const RECORD_RANK: Record<CollectRecordV1["kind"], number> = {
  pageview: 0,
  event: 1,
  identify: 1,
  visibility: 1,
  performance: 1,
  leave: 2,
};

type PublicFailure = CollectPublicError;

function publicError(origin: string | null, error: PublicFailure): Response {
  const headers = collectCorsHeaders(origin);
  return jsonResponse(
    {
      ok: false,
      error: error.code,
      ...(error.status === 422 ? { issues: error.issues } : {}),
    },
    error.status,
    headers,
  );
}

function originOf(request: Request): string | null {
  const raw = (request.headers.get("origin") || "").trim();
  if (!raw) return null;
  try {
    return new URL(raw).origin;
  } catch {
    return null;
  }
}

function hostnameOf(origin: string | null): string {
  if (!origin) return "";
  try {
    return new URL(origin).hostname.trim().toLowerCase().replace(/\.+$/, "");
  } catch {
    return "";
  }
}

export async function handleSubmitOptionsRequest(
  request: Request,
  _env: Env,
): Promise<Response> {
  return collectNoContent(originOf(request));
}

function performanceFromMetrics(
  metrics: Record<string, number | null>,
): TrackerPerformancePayload {
  const performance: Record<string, number> = {};
  for (const [key, value] of Object.entries(metrics))
    if (value !== null) performance[key] = value;
  return performance as TrackerPerformancePayload;
}

function contextFields(record: CollectRecordV1): Partial<TrackerClientPayload> {
  const c = record.context;
  return {
    hostname: c.hostname,
    pathname: c.pathname,
    ...(c.query !== undefined ? { query: c.query } : {}),
    ...(c.hash !== undefined ? { hash: c.hash } : {}),
    ...(c.title !== undefined ? { title: c.title } : {}),
    ...(c.referrerUrl !== undefined ? { referrerUrl: c.referrerUrl } : {}),
    ...(c.language !== undefined ? { language: c.language } : {}),
    ...(c.timezone !== undefined ? { timezone: c.timezone } : {}),
    ...(c.screenWidth != null ? { screenWidth: c.screenWidth } : {}),
    ...(c.screenHeight != null ? { screenHeight: c.screenHeight } : {}),
    ...(c.uaClientHints ? { uaClientHints: c.uaClientHints } : {}),
  };
}

/** Map one validated record to the legacy collector payload shape. */
export function toLegacyPayload(
  batch: CollectBatchV1,
  record: CollectRecordV1,
): TrackerClientPayload {
  const base: TrackerClientPayload = {
    siteId: batch.siteId,
    timestamp: record.occurredAt,
    ...contextFields(record),
  };
  switch (record.kind) {
    case "pageview":
      return {
        ...base,
        kind: "pageview",
        visitId: record.visitId,
        startedAt: record.startedAt,
        ...(record.visitorId ? { visitorId: record.visitorId } : {}),
        ...(record.userId ? { userId: record.userId } : {}),
        ...(record.userName ? { userName: record.userName } : {}),
        ...(record.previousVisitId
          ? { previousVisitId: record.previousVisitId }
          : {}),
        ...(record.navigation ? { navigation: record.navigation } : {}),
      };
    case "event":
      return {
        ...base,
        kind: "custom_event",
        // A standalone event has no parent Visit. The record ID only gives
        // the shared policy code a non-empty subject; it is never persisted
        // as a Visit.
        visitId:
          record.identity.kind === "visit"
            ? record.identity.visitId
            : record.recordId,
        eventId: record.recordId,
        eventName: record.name,
        eventData: record.properties,
        ...(record.identity.kind === "standalone" && record.identity.visitorId
          ? { visitorId: record.identity.visitorId }
          : {}),
        ...(record.identity.kind === "standalone" && record.identity.userId
          ? { userId: record.identity.userId }
          : {}),
      };
    case "visibility":
      return {
        ...base,
        kind: "visibility",
        visitId: record.visitId,
        visibilityState: record.state,
        revision: record.revision,
      };
    case "leave":
      return {
        ...base,
        kind: "leave",
        visitId: record.visitId,
        exitReason: record.reason,
        ...(record.durationMs != null ? { durationMs: record.durationMs } : {}),
        revision: record.revision,
      };
    case "identify":
      return {
        ...base,
        kind: "identify",
        visitId: record.visitId,
        userId: record.userId ?? "",
        ...(record.userId === null ? { clearUser: true } : {}),
        ...(record.userName ? { userName: record.userName } : {}),
        revision: record.revision,
      };
    case "performance":
      return {
        ...base,
        kind: "performance",
        visitId: record.visitId,
        performance: performanceFromMetrics(
          record.metrics as unknown as Record<string, number | null>,
        ),
        revision: record.revision,
      };
  }
}

async function standaloneEnvelope(
  request: Request,
  env: Env,
  record: Extract<CollectRecordV1, { kind: "event" }>,
  client: TrackerClientPayload,
  receivedAt: number,
  traceId: string,
): Promise<EventEnvelopeV1> {
  const identity =
    record.identity.kind === "standalone" ? record.identity : null;
  const occurredAt = resolveTrustedClientTimestamp(
    record.occurredAt,
    receivedAt,
  );
  let visitorId = client.visitorId || null;
  const sessionId = visitorId ? (identity?.sessionId ?? null) : null;
  if (identity?.visitorId && !visitorId) {
    // The site's tracking strength refused the client-supplied visitor ID.
    // Like /collect, replace it with the IP/UA/daily-salt derived identity;
    // a client-chosen session ID would re-link it, so drop that too.
    const secret = await visitorDailySaltSecret(env);
    if (!secret)
      throw new Error(
        "MAIN_SECRET or DAILY_SALT_SECRET is required for visitor identity",
      );
    visitorId = await deriveEuVisitorId({
      ip: clampString(
        coerceString(
          request.headers.get("cf-connecting-ip") ??
            request.headers.get("x-forwarded-for") ??
            "",
        ),
        80,
      ),
      ua: clampString(
        coerceString(request.headers.get("user-agent") ?? ""),
        1024,
      ),
      eventAtMs: occurredAt,
      secret,
    });
  }
  // Both destinations consume the fact returned by private preparation.
  // The original record remains the source of immutable transport identity.
  const eventName = client.eventName;
  const eventData = client.eventData;
  if (
    !eventName ||
    !eventData ||
    typeof eventData !== "object" ||
    Array.isArray(eventData)
  )
    throw new Error("missing_prepared_event");
  const resolution = resolveEventName(eventName, "browser");
  if (!resolution.ok) throw new Error("unvalidated_event_name");
  const properties = JSON.stringify(eventData);
  return {
    v: 1,
    eventId: record.recordId,
    name: resolution.definition?.name ?? eventName,
    systemId: resolution.systemId,
    properties,
    nodeCount: jsonNodeCount(eventData),
    payloadBytes: new TextEncoder().encode(properties).byteLength,
    occurredAt,
    receivedAt,
    sequence: null,
    source: "browser",
    visitId: null,
    sessionId,
    visitorId,
    userId: client.userId || null,
    traceId,
  };
}

async function readBatch(
  request: Request,
): Promise<
  { ok: true; batch: CollectBatchV1 } | { ok: false; error: PublicFailure }
> {
  const bounded = await readBoundedBody(
    request,
    COLLECT_BATCH_LIMITS.maxBodyBytes,
  );
  if (!bounded.ok)
    return {
      ok: false,
      error:
        bounded.reason === "too_large"
          ? { status: 413, code: "batch_too_large" }
          : { status: 400, code: "invalid_envelope" },
    };
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bounded.bytes);
  } catch {
    return { ok: false, error: { status: 400, code: "invalid_envelope" } };
  }
  const parsed = parseStrictJsonObject(text, {
    maxBytes: COLLECT_BATCH_LIMITS.maxBodyBytes,
    maxNodes: MAX_BODY_NODES,
    maxDepth: MAX_BODY_DEPTH,
  });
  if (!parsed.ok)
    return {
      ok: false,
      error:
        parsed.error === "event_payload_too_large"
          ? { status: 413, code: "batch_too_large" }
          : { status: 400, code: "invalid_envelope" },
    };
  const validation = validateCollectBatchV1(parsed.value, Date.now());
  return validation.ok
    ? { ok: true, batch: validation.batch }
    : { ok: false, error: validation.error };
}

export async function handleSubmitRequest(
  request: Request,
  env: Env,
  url = new URL(request.url),
  logger?: InvocationLogger,
): Promise<Response> {
  const origin = originOf(request);

  // Stage 1: public validation. All-or-nothing for the whole batch.
  const read = await readBatch(request);
  if (!read.ok) {
    logger?.warn(`submit.rejected.${read.error.code}`);
    return publicError(origin, read.error);
  }
  const batch = read.batch;
  const siteId = normalizeSiteSettingsKey(batch.siteId);
  const verification = await verifyCollectToken({
    env,
    token: batch.collectToken,
    siteId,
    ip: requestIp(request),
  });
  if (!verification.ok) {
    // The precise reason (signature, expiry, IP, site) is never disclosed.
    logger?.warn(`submit.rejected.${verification.reason}`);
    return publicError(origin, { status: 401, code: "invalid_collect_token" });
  }
  // Site selection is public only to the holder of a valid site token.
  const dataIssues: CollectPublicIssue[] = [];
  batch.records.forEach((record, index) => {
    if (record.kind !== "event") return;
    if (!expandCustomEventData(record.properties).ok)
      dataIssues.push({
        index,
        field: "properties",
        code: "invalid_properties",
      });
  });
  if (dataIssues.length) {
    logger?.warn("submit.rejected.invalid_records");
    return publicError(origin, {
      status: 422,
      code: "invalid_records",
      issues: dataIssues,
    });
  }

  // Stage 2: private policy and delivery. Nothing below changes the status.
  const receivedAt = Date.now();
  const trace: IngestTracePayload = {
    id: crypto.randomUUID(),
    source: "submit",
    acceptedAt: receivedAt,
  };
  const originHostname = hostnameOf(origin);
  const ordered = batch.records
    .map((record, index) => ({ record, index }))
    .sort(
      (a, b) =>
        RECORD_RANK[a.record.kind] - RECORD_RANK[b.record.kind] ||
        a.index - b.index,
    );
  const stub = () => env.INGEST_DO.get(env.INGEST_DO.idFromName(siteId));
  const policy = collectRequestPolicy(env, siteId, logger);
  type Ready = Extract<PreparedCollectForward, { forward: true }>;
  const eligible = (
    record: CollectRecordV1,
  ): record is Extract<CollectRecordV1, { kind: "event" }> =>
    record.kind === "event" &&
    !isReservedEventName(record.name) &&
    !record.bridge;
  const matchesOrigin = (record: CollectRecordV1) =>
    !originHostname || originHostname === record.context.hostname;
  const role = ordered.some(
    ({ record }) => eligible(record) && matchesOrigin(record),
  )
    ? (await policy(siteId))?.ordinaryEventRules
    : undefined;

  async function prepare(record: CollectRecordV1) {
    if (!matchesOrigin(record)) {
      logger?.warn("submit.filtered.origin_mismatch");
      return;
    }
    if (
      record.kind === "event" &&
      record.bridge &&
      (record.context.pathname !==
        (record.bridge === "commerce"
          ? COMMERCE_PATH
          : record.bridge === "customDom"
            ? CUSTOM_DOM_PATH
            : DATA_LAYER_PATH) ||
        record.identity.kind !== "standalone" ||
        Object.keys(record.identity).length !== 1 ||
        Object.keys(record.context).some(
          (k) => k !== "hostname" && k !== "pathname",
        ))
    )
      return;
    // Only strict sites use projected outbound records. Keep the public
    // Registry contract and non-opted-in browser records compatible.
    if (record.kind === "event" && record.name === OUTBOUND_EVENT_NAME) {
      const targets = (await policy(siteId))?.outboundUrlHookTargets;
      if (
        targets?.length &&
        (Object.keys(record.context).length !== 2 ||
          Object.keys(record.identity).length !==
            (record.identity.kind === "visit" ? 2 : 1))
      )
        return;
    }
    const prepared = await prepareCollectForward(
      request,
      env,
      toLegacyPayload(batch, record),
      url,
      trace,
      logger,
      SUBMIT_KINDS,
      {
        policyFor: policy,
        diagnostics: "transport-only",
        bridge: record.kind === "event" ? record.bridge : undefined,
        attachedEvent:
          record.kind === "event" && record.identity.kind === "visit",
      },
    );
    return prepared.forward ? prepared : undefined;
  }

  async function deliver(
    record: CollectRecordV1,
    prepared: Ready,
    admission?: OrdinaryReplayAdmission,
    standaloneFact?: EventEnvelopeV1,
  ) {
    const standalone =
      record.kind === "event" && record.identity.kind === "standalone";
    const delivered = standalone
      ? await stub().fetch("https://ingest.internal/events", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            siteId: prepared.siteId,
            events: [
              standaloneFact ??
                (await standaloneEnvelope(
                  request,
                  env,
                  record,
                  prepared.envelope.client,
                  receivedAt,
                  trace.id,
                )),
            ],
            ...(admission ? { ordinaryReplay: admission } : {}),
          }),
        })
      : await stub().fetch("https://ingest.internal/ingest", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            ...prepared.envelope,
            ...(admission ? { ordinaryReplay: admission } : {}),
          }),
        });
    if (!delivered.ok) logger?.warn("submit.downstream_unavailable");
  }

  // Older sites and independent record kinds preserve their original
  // order, admission and D1-free ingress path.
  if (role === undefined) {
    for (const { record } of ordered) {
      try {
        const prepared = await prepare(record);
        if (prepared) await deliver(record, prepared);
      } catch {
        logger?.warn("submit.private_processing_failed");
      }
    }
    return collectNoContent(origin);
  }

  type Routed = {
    record: CollectRecordV1;
    prepared: Ready;
    needsAdmission?: boolean;
    admission?: OrdinaryReplayAdmission;
    standaloneFact?: EventEnvelopeV1;
  };
  const ready: Routed[] = [];
  let prove: ReturnType<typeof createOrdinaryReplayProver> | undefined;
  const assignments: {
    routed: Routed;
    prepared: M3EventRecord;
    proof: string;
  }[] = [];
  for (const { record } of ordered) {
    try {
      const prepared = await prepare(record);
      if (!prepared) continue;
      if (!eligible(record)) {
        ready.push({ record, prepared });
        continue;
      }
      if (!role) continue; // invalid configured rule cannot re-emit accepted input
      const client = prepared.envelope.client;
      const original = client.eventData;
      if (
        !client.eventName ||
        isReservedEventName(client.eventName) ||
        !original ||
        typeof original !== "object" ||
        Array.isArray(original)
      )
        continue;
      const approved = original as CollectProperties;
      let standalone: EventEnvelopeV1 | undefined;
      let identity: ReplayIdentity;
      if (record.identity.kind === "visit") {
        identity = record.identity;
      } else {
        standalone = await standaloneEnvelope(
          request,
          env,
          record,
          client,
          receivedAt,
          trace.id,
        );
        identity = {
          kind: "standalone",
          sessionId: standalone.sessionId,
          visitorId: standalone.visitorId,
          userId: standalone.userId,
        };
      }
      const projection = role.project(client.eventName, approved);
      if (
        !projection ||
        isReservedEventName(projection.name) ||
        !expandCustomEventData(projection.properties).ok
      )
        continue;

      const marker = await (
        await (prove ??= createOrdinaryReplayProver(env, siteId))
      )({
        recordId: record.recordId,
        identity,
        occurredAt: record.occurredAt,
        name: client.eventName,
        properties: approved,
      });
      const payload = canonicalEventPayload(
        JSON.stringify(projection.properties),
      );
      const fact: M3EventRecord = {
        eventId: record.recordId,
        eventName: projection.name,
        systemId: null,
        eventDataJson: payload.json,
        nodeCount: payload.nodeCount,
        payloadBytes: payload.payloadBytes,
        occurredAt:
          standalone?.occurredAt ??
          resolveTrustedClientTimestamp(
            record.occurredAt,
            prepared.envelope.request.receivedAt,
          ),
        receivedAt:
          standalone?.receivedAt ?? prepared.envelope.request.receivedAt,
        sequence: null,
        source: "browser",
        visitId: identity.kind === "visit" ? identity.visitId : null,
        sessionId: standalone?.sessionId ?? null,
        visitorId: standalone?.visitorId ?? null,
        userId: standalone?.userId ?? null,
      };
      if (!standalone) {
        Object.assign(client, {
          eventName: projection.name,
          eventData: projection.properties,
        });
        prepared.envelope.request.body = JSON.stringify(client);
      }
      const routed: Routed = {
        record,
        prepared,
        needsAdmission: true,
        ...(standalone
          ? {
              standaloneFact: {
                ...standalone,
                name: fact.eventName,
                properties: fact.eventDataJson,
                nodeCount: fact.nodeCount,
                payloadBytes: fact.payloadBytes,
              },
            }
          : {}),
      };
      ready.push(routed);
      assignments.push({ routed, prepared: fact, proof: marker });
    } catch {
      logger?.warn("submit.private_processing_failed");
    }
  }
  try {
    const decisions = await prepareOrdinaryReplayBatch(
      env,
      siteId,
      assignments,
    );
    for (const [index, decision] of decisions.entries()) {
      const target = assignments[index]!.routed;
      if (decision.kind === "append") target.admission = decision.admission;
      else if (decision.kind !== "replay")
        logger?.warn("submit.ordinary_replay_" + decision.kind);
    }
  } catch {
    // Without a trusted lookup, don't admit candidate mapped facts. The
    // lifecycle, other namespaces and legacy routes are not affected.
    logger?.warn("submit.ordinary_replay_lookup_failed");
  }
  for (const item of ready) {
    if (item.needsAdmission && !item.admission) continue;
    try {
      await deliver(
        item.record,
        item.prepared,
        item.admission,
        item.standaloneFact,
      );
    } catch {
      logger?.warn("submit.private_processing_failed");
    }
  }
  return collectNoContent(origin);
}
