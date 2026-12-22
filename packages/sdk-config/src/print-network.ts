import {
  between,
  NETWORK,
  only,
  own,
  PRINT,
  slug,
  validNetwork,
  validPrint,
} from "@insightflare/sdk-core/print-network";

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
