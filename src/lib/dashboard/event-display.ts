import { systemEventRegistry } from "@insightflare/sdk-core/registry";

import { parseEventKey } from "@/lib/edge/analytics/contract/event-identity";

/**
 * System events (observation "#", business "@") are separate identities from
 * ordinary events with the same name. Show the namespace next to the plain
 * name so the two are never confused; the raw `custom:`/`system:` identity key
 * is never a display value.
 */
export function eventDisplayLabel(name: string, kind?: string): string {
  return kind && kind !== "custom" ? `${name} (${kind})` : name;
}

/**
 * A detail address is an ordinary event name or the `system:<name>` key of a
 * registered system event, so both open the same generic detail.
 */
function registeredSystemName(address: string): string | null {
  const parsed = parseEventKey(address);
  return parsed?.system && systemEventRegistry.get(parsed.name)
    ? parsed.name
    : null;
}

export function eventAddressName(address: string): string {
  return registeredSystemName(address) ?? address;
}

export function eventAddressParams(address: string): Record<string, string> {
  return registeredSystemName(address)
    ? { eventKey: address }
    : { eventName: address };
}
