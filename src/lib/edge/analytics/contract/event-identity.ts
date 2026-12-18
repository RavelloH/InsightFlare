/**
 * Stable event identity for generic event analytics.
 *
 * A stored event is identified by (system?, name): ordinary events by their
 * per-site name, system events (negative ids) by their fixed registry name.
 * A historical ordinary "@purchase" and the trusted system "@purchase" are
 * therefore two different identities and are never merged, summed or matched
 * by each other's filters.
 *
 * `eventKey` is the wire form: `custom:<name>` or `system:<name>`; the tag is
 * always present, so it is unambiguous for every name.
 */

import {
  type EventNamespace,
  eventNamespace,
  LEGACY_OUTBOUND_EVENT_NAME,
  OUTBOUND_EVENT_NAME,
  systemEventRegistry,
} from "@/lib/events/registry";

export type EventKind = EventNamespace;

export interface SystemEventTarget {
  readonly system: true;
  readonly name: string;
}

/** Bare names address ordinary events, except the migrated outbound alias. */
export type EventTargetInput = string | SystemEventTarget;

export function eventTargetName(target: EventTargetInput): string {
  if (target === LEGACY_OUTBOUND_EVENT_NAME) return OUTBOUND_EVENT_NAME;
  return typeof target === "string" ? target : target.name;
}

export function eventTargetIsSystem(
  target: EventTargetInput | undefined,
): boolean {
  return (
    target === LEGACY_OUTBOUND_EVENT_NAME ||
    (typeof target === "object" && target.system)
  );
}

export function eventTargetFromKey(key: string): EventTargetInput | null {
  const parsed = parseEventKey(key);
  if (!parsed) return null;
  if (!parsed.system && parsed.name === LEGACY_OUTBOUND_EVENT_NAME)
    return { system: true, name: OUTBOUND_EVENT_NAME };
  return parsed.system ? { system: true, name: parsed.name } : parsed.name;
}

/** Stable key string of an event target (cursor bindings, cache keys). */
export function eventTargetKey(target: EventTargetInput): string {
  return eventKey(eventTargetName(target), eventTargetIsSystem(target));
}

export function eventKey(name: string, system: boolean): string {
  return `${system ? "system" : "custom"}:${name}`;
}

export function parseEventKey(
  key: string,
): { name: string; system: boolean } | null {
  const split = key.indexOf(":");
  if (split < 0) return null;
  const tag = key.slice(0, split);
  const name = key.slice(split + 1);
  if (!name || (tag !== "custom" && tag !== "system")) return null;
  return { name, system: tag === "system" };
}

/** Product namespace of an event row. */
export function eventKindOf(name: string, system: boolean): EventKind {
  if (!system) return "custom";
  const registered = systemEventRegistry.get(name)?.kind;
  if (registered) return registered;
  const namespace = eventNamespace(name);
  return namespace === "custom" ? "observation" : namespace;
}

export interface EventIdentity {
  readonly kind: EventKind;
  readonly eventKey: string;
}

export function eventIdentity(name: string, system: boolean): EventIdentity {
  return { kind: eventKindOf(name, system), eventKey: eventKey(name, system) };
}

export const OUTBOUND_EVENT_KEY = eventKey(OUTBOUND_EVENT_NAME, true);
export const LEGACY_OUTBOUND_EVENT_KEY = eventKey(
  LEGACY_OUTBOUND_EVENT_NAME,
  false,
);

/** SQL expression of the identity key over an alias exposing the event columns. */
export function eventKeySql(alias = ""): string {
  const prefix = alias ? `${alias}.` : "";
  return `(CASE WHEN ${prefix}event_system = 1 THEN 'system:' ELSE 'custom:' END || ${prefix}event_name)`;
}
