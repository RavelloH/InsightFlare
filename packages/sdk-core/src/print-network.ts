import type { SystemEventDefinition } from "./registry";

export const own = (v: Record<string, unknown>, key: string) =>
  Object.prototype.hasOwnProperty.call(v, key);

export const only = (p: Record<string, unknown>, keys: string[]) =>
  Object.keys(p).every((k) => keys.includes(k));

export const slug = (v: unknown): v is string =>
  typeof v === "string" && /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(v);

export const between = (v: unknown, min: number, max: number) =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max;

const state = (v: unknown) => v === "online" || v === "offline";

export const PRINT = "#print",
  NETWORK = "#network_change";

export const printNetworkEvent = (v: unknown) => v === PRINT || v === NETWORK;

export function validPrint(p: Record<string, unknown>) {
  return (
    only(p, ["action", "method", "contentKey"]) &&
    (p.action === "dialog_opened" || p.action === "dialog_closed") &&
    (p.method === "browser_event" || p.method === "app") &&
    (!own(p, "contentKey") || slug(p.contentKey))
  );
}

export function validNetwork(p: Record<string, unknown>) {
  return (
    only(p, [
      "state",
      "previous",
      "offlineDurationMs",
      "effectiveType",
      "saveData",
    ]) &&
    state(p.state) &&
    state(p.previous) &&
    p.state !== p.previous &&
    (!own(p, "offlineDurationMs") ||
      (p.state === "online" && between(p.offlineDurationMs, 0, 86400000))) &&
    (!own(p, "effectiveType") ||
      ["slow_2g", "2g", "3g", "4g"].some((v) => v === p.effectiveType)) &&
    (!own(p, "saveData") || typeof p.saveData === "boolean")
  );
}

export const printNetworkDefinitions = [
  {
    name: PRINT,
    browserProducers: ["printTracking"],
    id: -125,
    kind: "observation",
    allowedSources: ["browser"],
    schemaVersion: 1,
    fields: {
      action: "fact",
      method: "fact",
      contentKey: "identifier",
    },
    validate: validPrint,
  },
  {
    name: NETWORK,
    browserProducers: ["networkConnectivity"],
    id: -126,
    kind: "observation",
    allowedSources: ["browser"],
    schemaVersion: 1,
    fields: {
      state: "fact",
      previous: "fact",
      offlineDurationMs: "fact",
      effectiveType: "fact",
      saveData: "fact",
    },
    validate: validNetwork,
  },
] as const satisfies readonly SystemEventDefinition[];
