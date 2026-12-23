/**
 * InsightFlare Event protocol v1 — the SDK-neutral contract shared by the
 * server ingestion API, the LogDO WAL envelope and future server SDKs
 * (Node, Python, Go). Pure TypeScript: no DOM, Worker or D1 dependency, so it
 * can move into a public tracker-core package unchanged. The server remains
 * the final authority; clients may reuse these checks to fail fast.
 */

import {
  isReservedEventName,
  resolveEventName,
  SYSTEM_EVENTS,
  type SystemEventRegistry,
  systemEventRegistry,
  writeScopeFor,
} from "./registry";
import type { StrictJsonResult } from "./strict-json";

export const EVENT_PROTOCOL_VERSION = 1;

export {
  businessFingerprint,
  businessKey,
  eventNamespace,
  isReservedEventName,
  type SystemEventName,
} from "./registry";

/** Fixed ids of the registered system events, by name (derived view). */
export const SYSTEM_EVENT_IDS = Object.fromEntries(
  SYSTEM_EVENTS.map((definition) => [definition.name, definition.id]),
) as {
  readonly [D in (typeof SYSTEM_EVENTS)[number] as D["name"]]: D["id"];
};

export function systemEventId(name: string): number | null {
  return systemEventRegistry.get(name)?.id ?? null;
}

export const EVENT_IDENTIFIER_LIMITS = {
  eventId: 128,
  name: 120,
  visitId: 128,
  sessionId: 128,
  visitorId: 128,
  userId: 255,
  businessId: 128,
} as const;

/** Server events: strict validation and somewhat larger payloads than the
 * browser collector, which keeps its historical limits for compatibility. */
export const SERVER_EVENT_LIMITS = {
  maxPropertiesBytes: 16 * 1024,
  maxPropertiesNodes: 500,
  maxPropertiesDepth: 8,
  maxBatchEvents: 50,
  maxBodyBytes: 512 * 1024,
  /** Accepted occurredAt window relative to the server receive time. */
  maxPastMs: 30 * 24 * 60 * 60 * 1000,
  maxFutureMs: 5 * 60 * 1000,
} as const;

export type EventSource = "browser" | "server";

/** Canonical, validated Event as stored in the LogDO WAL (line kind "e4"). */
export interface EventEnvelopeV1 {
  v: 1;
  eventId: string;
  name: string;
  /** Negative system id, set only by an authorized trusted entry point. */
  systemId: number | null;
  /** Canonical JSON object text (member order preserved). */
  properties: string;
  nodeCount: number;
  payloadBytes: number;
  occurredAt: number;
  receivedAt: number;
  sequence: number | null;
  source: EventSource;
  visitId: string | null;
  sessionId: string | null;
  visitorId: string | null;
  userId: string | null;
  traceId?: string;
}

/** Wire shape of one server event (POST /api/v1/events). */
export interface ServerEventInput {
  eventId: string;
  name: string;
  /** Unix milliseconds or an ISO-8601 timestamp; defaults to receive time. */
  occurredAt?: number | string;
  properties?: Record<string, unknown>;
  visitId?: string;
  sessionId?: string;
  visitorId?: string;
  userId?: string;
}

export type EventRejection =
  | "invalid_event"
  | "invalid_event_id"
  | "invalid_event_name"
  | "reserved_event_name"
  | "event_write_forbidden"
  | "system_event_forbidden"
  | "system_event_source_forbidden"
  | "invalid_identity"
  | "invalid_occurred_at"
  | "occurred_at_out_of_range"
  | "invalid_properties"
  | "properties_too_large"
  | "invalid_system_properties";

export type EventValidation =
  | { ok: true; envelope: EventEnvelopeV1 }
  | { ok: false; error: EventRejection; field?: string };

function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

function identifier(value: unknown, max: number): string | null | false {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !value || value.length > max) return false;
  return value;
}

function countNodes(value: unknown, depth: number, limit: number): number {
  if (depth > SERVER_EVENT_LIMITS.maxPropertiesDepth) return limit + 1;
  if (Array.isArray(value)) {
    let total = 1;
    for (const item of value) {
      total += countNodes(item, depth + 1, limit);
      if (total > limit) return total;
    }
    return total;
  }
  if (value !== null && typeof value === "object") {
    let total = 1;
    for (const key of Object.keys(value)) {
      total += countNodes(
        (value as Record<string, unknown>)[key],
        depth + 1,
        limit,
      );
      if (total > limit) return total;
    }
    return total;
  }
  return 1;
}

function parseOccurredAt(value: unknown, receivedAt: number): number | null {
  if (value === undefined) return receivedAt;
  if (typeof value === "number")
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T/.test(value))
    return null;
  const parsed = Date.parse(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

/**
 * Validate one server event parsed by the strict JSON scanner. `scopes` is
 * the caller's trusted authorization (API key); it is never read from the
 * event. Each event is authorized by its registered namespace:
 * events:write covers ordinary names and "#" observations registered for the
 * server source; events:system:write covers "@" business events only.
 */
export function validateServerEvent(
  input: unknown,
  context: {
    receivedAt: number;
    scopes: { write: boolean; systemWrite: boolean };
    numberToken: Extract<StrictJsonResult, { ok: true }>["numberToken"];
    traceId?: string;
    registry?: SystemEventRegistry;
  },
): EventValidation {
  if (input === null || typeof input !== "object" || Array.isArray(input))
    return { ok: false, error: "invalid_event" };
  const event = input as Record<string, unknown>;
  const eventId = identifier(event.eventId, EVENT_IDENTIFIER_LIMITS.eventId);
  if (!eventId) return { ok: false, error: "invalid_event_id" };
  const name = identifier(event.name, EVENT_IDENTIFIER_LIMITS.name);
  if (!name || name.trim() !== name)
    return { ok: false, error: "invalid_event_name" };
  const resolution = resolveEventName(
    name,
    "server",
    context.registry ?? systemEventRegistry,
  );
  if (!resolution.ok) return { ok: false, error: resolution.error };
  const { systemId, definition } = resolution;
  const scope = writeScopeFor(definition?.kind ?? "custom");
  if (scope === "events:system:write" && !context.scopes.systemWrite)
    return { ok: false, error: "system_event_forbidden" };
  if (scope === "events:write" && !context.scopes.write)
    return { ok: false, error: "event_write_forbidden" };

  const visitId = identifier(event.visitId, EVENT_IDENTIFIER_LIMITS.visitId);
  const sessionId = identifier(
    event.sessionId,
    EVENT_IDENTIFIER_LIMITS.sessionId,
  );
  const visitorId = identifier(
    event.visitorId,
    EVENT_IDENTIFIER_LIMITS.visitorId,
  );
  const userId = identifier(event.userId, EVENT_IDENTIFIER_LIMITS.userId);
  if (
    visitId === false ||
    sessionId === false ||
    visitorId === false ||
    userId === false ||
    (visitId !== null &&
      (sessionId !== null || visitorId !== null || userId !== null))
  )
    return { ok: false, error: "invalid_identity" };

  const occurredAt = parseOccurredAt(event.occurredAt, context.receivedAt);
  if (occurredAt === null) return { ok: false, error: "invalid_occurred_at" };
  if (
    occurredAt < context.receivedAt - SERVER_EVENT_LIMITS.maxPastMs ||
    occurredAt > context.receivedAt + SERVER_EVENT_LIMITS.maxFutureMs
  )
    return { ok: false, error: "occurred_at_out_of_range" };

  const properties = event.properties === undefined ? {} : event.properties;
  if (
    properties === null ||
    typeof properties !== "object" ||
    Array.isArray(properties)
  )
    return { ok: false, error: "invalid_properties" };
  const nodeCount = countNodes(
    properties,
    0,
    SERVER_EVENT_LIMITS.maxPropertiesNodes,
  );
  const json = JSON.stringify(properties);
  const payloadBytes = utf8Bytes(json);
  if (
    nodeCount > SERVER_EVENT_LIMITS.maxPropertiesNodes ||
    payloadBytes > SERVER_EVENT_LIMITS.maxPropertiesBytes
  )
    return { ok: false, error: "properties_too_large" };
  if (
    definition &&
    !definition.validate(
      properties as Record<string, unknown>,
      context.numberToken,
    )
  )
    return { ok: false, error: "invalid_system_properties" };

  return {
    ok: true,
    envelope: {
      v: 1,
      eventId,
      name: definition?.name ?? name,
      systemId,
      properties: json,
      nodeCount,
      payloadBytes,
      occurredAt,
      receivedAt: context.receivedAt,
      sequence: null,
      source: "server",
      visitId,
      sessionId,
      visitorId,
      userId,
      ...(context.traceId ? { traceId: context.traceId } : {}),
    },
  };
}

/** Per-event result of a server ingestion request. */
export type ServerEventResult =
  | { eventId: string | null; index: number; status: "accepted" }
  | {
      eventId: string | null;
      index: number;
      status: "rejected";
      error: EventRejection;
    };

/** Node count of a parsed JSON value, the root included. */
export function jsonNodeCount(value: unknown): number {
  if (Array.isArray(value))
    return value.reduce<number>(
      (total, item) => total + jsonNodeCount(item),
      1,
    );
  if (value !== null && typeof value === "object")
    return Object.values(value).reduce<number>(
      (total, item) => total + jsonNodeCount(item),
      1,
    );
  return 1;
}

/**
 * Canonical form of an already validated browser payload (the collector's
 * JSON.stringify output): member order preserved, true UTF-8 size.
 */
export function canonicalEventPayload(json: string): {
  json: string;
  nodeCount: number;
  payloadBytes: number;
} {
  const value: unknown = JSON.parse(json);
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new Error("event_payload_not_object");
  const canonical = JSON.stringify(value);
  return {
    json: canonical,
    nodeCount: jsonNodeCount(value),
    payloadBytes: utf8Bytes(canonical),
  };
}

function optionalId(value: unknown, max: number): boolean {
  return (
    value === null ||
    (typeof value === "string" && value.length >= 1 && value.length <= max)
  );
}

/**
 * Structural check of an envelope crossing the Worker → LogDO boundary. The
 * Worker already validated content and authorization; this only rejects a
 * malformed or tampered internal request.
 */
export function isEventEnvelopeV1(value: unknown): value is EventEnvelopeV1 {
  if (value === null || typeof value !== "object") return false;
  const e = value as Record<string, unknown>;
  const limits = EVENT_IDENTIFIER_LIMITS;
  const safe = (n: unknown) => Number.isSafeInteger(n) && (n as number) > 0;
  if (
    e.v !== 1 ||
    typeof e.eventId !== "string" ||
    !optionalId(e.eventId, limits.eventId) ||
    typeof e.name !== "string" ||
    !optionalId(e.name, limits.name) ||
    typeof e.properties !== "string" ||
    !safe(e.nodeCount) ||
    !safe(e.payloadBytes) ||
    !safe(e.occurredAt) ||
    !safe(e.receivedAt) ||
    !(e.sequence === null || Number.isSafeInteger(e.sequence)) ||
    (e.source !== "server" && e.source !== "browser") ||
    !optionalId(e.visitId, limits.visitId) ||
    !optionalId(e.sessionId, limits.sessionId) ||
    !optionalId(e.visitorId, limits.visitorId) ||
    !optionalId(e.userId, limits.userId) ||
    (e.visitId !== null &&
      (e.sessionId !== null || e.visitorId !== null || e.userId !== null))
  )
    return false;
  if (e.systemId === null) return !isReservedEventName(e.name);
  const resolution = resolveEventName(e.name, e.source);
  return resolution.ok && resolution.systemId === e.systemId;
}
