import type { SystemEventDefinition } from "./registry";
export interface PrintConfig {
  contentKeys: string[];
  recordClose: boolean;
}
export interface NetworkConfig {
  coarseHints: boolean;
  debounceMs: number;
}
export const DEFAULT_PRINT: PrintConfig = {
  contentKeys: [],
  recordClose: true,
};
export const DEFAULT_NETWORK: NetworkConfig = {
  coarseHints: false,
  debounceMs: 1000,
};
const object = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);
const own = (v: Record<string, unknown>, key: string) =>
  Object.prototype.hasOwnProperty.call(v, key);
const only = (p: Record<string, unknown>, keys: string[]) =>
  Object.keys(p).every((k) => keys.includes(k));
const slug = (v: unknown): v is string =>
  typeof v === "string" && /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(v);
const between = (v: unknown, min: number, max: number) =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max;
export const validPrintConfig = (v: unknown): v is PrintConfig =>
  object(v) &&
  only(v, ["contentKeys", "recordClose"]) &&
  Array.isArray(v.contentKeys) &&
  v.contentKeys.length <= 32 &&
  v.contentKeys.every(slug) &&
  new Set(v.contentKeys).size === v.contentKeys.length &&
  typeof v.recordClose === "boolean";
export const validNetworkConfig = (v: unknown): v is NetworkConfig =>
  object(v) &&
  only(v, ["coarseHints", "debounceMs"]) &&
  between(v.debounceMs, 100, 5000) &&
  typeof v.coarseHints === "boolean";
const state = (v: unknown) => v === "online" || v === "offline";
const PRINT = "#print",
  NETWORK = "#network_change";
export const printNetworkEvent = (v: unknown) => v === PRINT || v === NETWORK;
function validPrint(p: Record<string, unknown>) {
  return (
    only(p, ["action", "method", "contentKey"]) &&
    (p.action === "dialog_opened" || p.action === "dialog_closed") &&
    (p.method === "browser_event" || p.method === "app") &&
    (!own(p, "contentKey") || slug(p.contentKey))
  );
}
function validNetwork(p: Record<string, unknown>) {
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
    validate: validPrint,
  },
  {
    name: NETWORK,
    browserProducers: ["networkConnectivity"],
    id: -126,
    kind: "observation",
    allowedSources: ["browser"],
    schemaVersion: 1,
    validate: validNetwork,
  },
] as const satisfies readonly SystemEventDefinition[];
export function acceptsPrintNetwork(
  name: unknown,
  p: unknown,
  print?: false | PrintConfig,
  network?: false | NetworkConfig,
) {
  if (!object(p)) return false;
  if (name === PRINT)
    return (
      !!print &&
      validPrint(p) &&
      (p.action !== "dialog_closed" || print.recordClose) &&
      (!own(p, "contentKey") ||
        (typeof p.contentKey === "string" &&
          print.contentKeys.includes(p.contentKey)))
    );
  return (
    name === NETWORK &&
    !!network &&
    validNetwork(p) &&
    (network.coarseHints || (!own(p, "effectiveType") && !own(p, "saveData")))
  );
}
