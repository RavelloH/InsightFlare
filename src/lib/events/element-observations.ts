import type {
  ElementClickConfig,
  ElementImpressionConfig,
} from "@/tracker/next/config";

import type { SystemEventDefinition } from "./registry";

export const ELEMENT_CLICK = "#element_click";
export const ELEMENT_IMPRESSION = "#element_impression";
const symbol = (v: unknown): v is string =>
  typeof v === "string" &&
  v.length <= 64 &&
  /^[A-Za-z][A-Za-z0-9_-]*$/u.test(v) &&
  v.trim() === v;
const integer = (v: unknown, lo: number, hi: number): v is number =>
  typeof v === "number" && Number.isInteger(v) && v >= lo && v <= hi;
const obj = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);
const closed = (p: object, keys: string[]) =>
  Object.keys(p).every((k) => keys.includes(k));
const own = (p: object, key: string) =>
  Object.prototype.hasOwnProperty.call(p, key);

// Keep selectors bounded and local: a simple class, id, or data attribute;
// no DOM path, expensive pseudo-selector, attribute-value extraction, or code.
const selector = (s: unknown) =>
  typeof s === "string" &&
  s.length <= 80 &&
  s.trim() === s &&
  /^(?:[.#][A-Za-z_][\w-]*|\[data-[a-z][a-z0-9-]*\])$/u.test(s);

function isConfig(v: unknown, impression: boolean): boolean {
  if (
    !obj(v) ||
    !closed(
      v,
      impression
        ? ["markers", "threshold", "minVisibleMs", "maxObserved"]
        : ["markers"],
    ) ||
    !Array.isArray(v.markers) ||
    v.markers.length > 64
  )
    return false;
  const keys = new Set<string>();
  const selectors = new Set<string>();
  for (const m of v.markers) {
    if (
      !obj(m) ||
      !closed(m, ["key", "group", "selector"]) ||
      !symbol(m.key) ||
      keys.has(m.key) ||
      (own(m, "group") && !symbol(m.group)) ||
      (own(m, "selector") &&
        (!selector(m.selector) || selectors.has(String(m.selector))))
    )
      return false;
    keys.add(m.key);
    if (typeof m.selector === "string") selectors.add(m.selector);
  }
  return (
    !impression ||
    (integer(v.threshold, 1, 100) &&
      integer(v.minVisibleMs, 100, 10000) &&
      integer(v.maxObserved, 1, 100))
  );
}

export const isElementClickConfig = (v: unknown): v is ElementClickConfig =>
  isConfig(v, false);
export const isElementImpressionConfig = (
  v: unknown,
): v is ElementImpressionConfig => isConfig(v, true);

export function permitsElementObservation(
  name: string,
  data: unknown,
  click?: false | ElementClickConfig,
  impression?: false | ElementImpressionConfig,
) {
  const cfg =
    name === ELEMENT_CLICK
      ? click
      : name === ELEMENT_IMPRESSION
        ? impression
        : false;
  if (!cfg || !obj(data)) return false;
  const marker = cfg.markers.find((m) => m.key === data.elementKey);
  return (
    !!marker &&
    marker.group === data.group &&
    (name !== ELEMENT_IMPRESSION ||
      (!!impression &&
        data.threshold === impression.threshold &&
        data.minVisibleMs === impression.minVisibleMs))
  );
}

export const elementDefinitions = [
  {
    name: ELEMENT_CLICK,
    browserProducers: ["elementClick"],
    id: -104,
    kind: "observation",
    allowedSources: ["browser"],
    schemaVersion: 1,
    validate: (p) =>
      closed(p, ["elementKey", "group", "elementType", "method"]) &&
      symbol(p.elementKey) &&
      (!own(p, "group") || symbol(p.group)) &&
      (p.elementType === "button" ||
        p.elementType === "link" ||
        p.elementType === "other") &&
      (p.method === "keyboard" || p.method === "pointer"),
  },
  {
    name: ELEMENT_IMPRESSION,
    browserProducers: ["elementImpression"],
    id: -105,
    kind: "observation",
    allowedSources: ["browser"],
    schemaVersion: 1,
    validate: (p) =>
      closed(p, [
        "elementKey",
        "group",
        "visibleRatio",
        "threshold",
        "minVisibleMs",
      ]) &&
      symbol(p.elementKey) &&
      (!own(p, "group") || symbol(p.group)) &&
      integer(p.threshold, 1, 100) &&
      integer(p.visibleRatio, p.threshold, 100) &&
      integer(p.minVisibleMs, 100, 10000),
  },
] as const satisfies readonly SystemEventDefinition[];
