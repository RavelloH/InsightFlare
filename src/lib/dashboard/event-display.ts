/**
 * System events (observation "#", business "@") are separate identities from
 * ordinary events with the same name. Show the namespace next to the plain
 * name so the two are never confused; the raw `custom:`/`system:` identity key
 * is never a display value.
 */
export function eventDisplayLabel(name: string, kind?: string): string {
  return kind && kind !== "custom" ? `${name} (${kind})` : name;
}
