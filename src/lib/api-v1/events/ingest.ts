import { readBoundedBody } from "@/lib/api-v1/application/request-budget";
import { jsonError, jsonSuccess } from "@/lib/api-v1/contract/wire-helpers";
import { createDatabaseRuntime } from "@/lib/db";
import {
  type ApiKeyPrincipal,
  canAccessSiteId,
  hasApiScope,
} from "@/lib/edge/auth/api-key-auth";
import type { Env } from "@/lib/edge/types";
import {
  EVENT_PROTOCOL_VERSION,
  type EventEnvelopeV1,
  type EventRejection,
  isReservedEventName,
  SERVER_EVENT_LIMITS,
  validateServerEvent,
} from "@/lib/events/protocol";
import { parseStrictJsonObject } from "@/lib/events/strict-json";

/**
 * POST /api/v1/events — trusted server-side Event ingestion (protocol v1).
 *
 * Body: `{ "siteId", "events": [ServerEventInput, ...] }` or a single event
 * inlined next to `siteId`. Each event is validated and authorized on its
 * own: `events:write` for ordinary events, `events:system:write` for
 * `@purchase`/`@refund`. A batch is not atomic; every event is idempotent by
 * its stable `eventId`, so a client may retry the whole request safely.
 *
 * 202 means the accepted events are durable in the site's ingestion log
 * (`durability: "accepted"`), not yet committed to D1. A transport or
 * business conflict detected at the later D1 commit is quarantined and
 * reported through diagnostics; it is never silently counted.
 */

export type IngestRejection =
  EventRejection | "event_write_forbidden" | "duplicate_event_id";

export interface IngestEventResult {
  index: number;
  eventId: string | null;
  status: "accepted" | "rejected";
  error?: IngestRejection;
}

type IngestEnv = Pick<Env, "DB" | "INGEST_DO">;

const MAX_BODY_NODES =
  SERVER_EVENT_LIMITS.maxBatchEvents *
  (SERVER_EVENT_LIMITS.maxPropertiesNodes + 16);

function eventIdOf(value: unknown): string | null {
  return value !== null &&
    typeof value === "object" &&
    typeof (value as Record<string, unknown>).eventId === "string"
    ? ((value as Record<string, unknown>).eventId as string)
    : null;
}

async function siteBelongsToTeam(
  env: IngestEnv,
  siteId: string,
  teamId: string,
): Promise<boolean> {
  const row = await createDatabaseRuntime(env.DB).first<{ ok: number }>({
    sql: "SELECT 1 AS ok FROM sites WHERE id = ? AND team_id = ? LIMIT 1",
    bindings: [siteId, teamId],
    tag: "api-v1.events.site",
  });
  return row !== null;
}

export async function handleServerEventIngest(input: {
  request: Request;
  env: IngestEnv;
  principal: ApiKeyPrincipal;
  now?: number;
}): Promise<Response> {
  const { request, env, principal } = input;
  const canWrite = hasApiScope(principal, "events:write");
  const canWriteSystem = hasApiScope(principal, "events:system:write");
  if (!canWrite && !canWriteSystem)
    return jsonError(
      "insufficient_scope",
      "The API key does not have the required scope.",
      403,
      { requiredScope: "events:write" },
      request,
    );

  const bounded = await readBoundedBody(
    request,
    SERVER_EVENT_LIMITS.maxBodyBytes,
  );
  if (!bounded.ok && bounded.reason === "too_large")
    return jsonError(
      "payload_too_large",
      "Event request body exceeds the maximum size",
      413,
      { maxBytes: SERVER_EVENT_LIMITS.maxBodyBytes },
      request,
    );
  const contentType = request.headers.get("content-type");
  if (!contentType || !/^application\/json(?:\s*;|$)/iu.test(contentType))
    return jsonError(
      "unsupported_media_type",
      "Event requests require application/json",
      415,
      undefined,
      request,
    );
  if (!bounded.ok)
    return jsonError(
      "validation_failed",
      "Event request body is empty",
      400,
      undefined,
      request,
    );
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bounded.bytes);
  } catch {
    return jsonError(
      "validation_failed",
      "Event request body is not valid UTF-8",
      400,
      undefined,
      request,
    );
  }
  const parsed = parseStrictJsonObject(text, {
    maxBytes: SERVER_EVENT_LIMITS.maxBodyBytes,
    maxNodes: MAX_BODY_NODES,
    maxDepth: SERVER_EVENT_LIMITS.maxPropertiesDepth + 3,
  });
  if (!parsed.ok)
    return jsonError(
      "validation_failed",
      "Event request body is not a valid JSON object",
      400,
      { reason: parsed.error },
      request,
    );
  const body = parsed.value;
  if (body.version !== undefined && body.version !== EVENT_PROTOCOL_VERSION)
    return jsonError(
      "validation_failed",
      "Unsupported event protocol version",
      400,
      { supportedVersions: [EVENT_PROTOCOL_VERSION] },
      request,
    );
  const siteId = typeof body.siteId === "string" ? body.siteId : "";
  if (
    !siteId ||
    !canAccessSiteId(principal, siteId) ||
    !(await siteBelongsToTeam(env, siteId, principal.teamId))
  )
    return jsonError(
      "resource_not_found",
      "Site not found",
      404,
      undefined,
      request,
    );

  let events: unknown[];
  if (body.events !== undefined) {
    if (!Array.isArray(body.events) || body.events.length < 1)
      return jsonError(
        "validation_failed",
        "events must be a non-empty array",
        400,
        undefined,
        request,
      );
    events = body.events;
  } else {
    const single: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(body))
      if (key !== "siteId" && key !== "version") single[key] = value;
    events = [single];
  }
  if (events.length > SERVER_EVENT_LIMITS.maxBatchEvents)
    return jsonError(
      "payload_too_large",
      "Too many events in one request",
      413,
      { maxEvents: SERVER_EVENT_LIMITS.maxBatchEvents },
      request,
    );

  const receivedAt = input.now ?? Date.now();
  const traceId = request.headers.get("cf-ray") ?? undefined;
  const seen = new Set<string>();
  const accepted: EventEnvelopeV1[] = [];
  const results: IngestEventResult[] = events.map((event, index) => {
    const eventId = eventIdOf(event);
    const reject = (error: IngestRejection): IngestEventResult => ({
      index,
      eventId,
      status: "rejected",
      error,
    });
    const name =
      event !== null && typeof event === "object"
        ? (event as Record<string, unknown>).name
        : undefined;
    if (typeof name === "string" && !isReservedEventName(name) && !canWrite)
      return reject("event_write_forbidden");
    const validation = validateServerEvent(event, {
      receivedAt,
      systemAllowed: canWriteSystem,
      numberToken: parsed.numberToken,
      traceId,
    });
    if (!validation.ok) return reject(validation.error);
    if (seen.has(validation.envelope.eventId))
      return reject("duplicate_event_id");
    seen.add(validation.envelope.eventId);
    accepted.push(validation.envelope);
    return { index, eventId, status: "accepted" };
  });

  if (!accepted.length)
    return jsonError(
      "validation_failed",
      "No event in the request was accepted",
      400,
      { results },
      request,
    );

  let stored: Response;
  try {
    const stub = env.INGEST_DO.get(env.INGEST_DO.idFromName(siteId));
    stored = await stub.fetch("https://ingest.internal/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ siteId, events: accepted }),
    });
  } catch {
    stored = new Response(null, { status: 503 });
  }
  if (stored.status !== 202) {
    const unavailable = jsonError(
      "temporarily_unavailable",
      "Events could not be stored; retry with the same event IDs",
      503,
      undefined,
      request,
    );
    unavailable.headers.set("retry-after", "5");
    return unavailable;
  }

  return jsonSuccess(
    {
      durability: "accepted",
      accepted: accepted.length,
      rejected: results.length - accepted.length,
      results,
    },
    { request, status: 202 },
  );
}
