import {
  closed,
  ELEMENT_CLICK,
  ELEMENT_IMPRESSION,
  integer,
  own,
  symbol,
} from "@insightflare/sdk-core/element-observations";

export interface ElementMarker {
  key: string;
  group?: string;
  selector?: string;
}

export interface ElementClickConfig {
  markers: ElementMarker[];
}

export interface ElementImpressionConfig extends ElementClickConfig {
  threshold: number;
  minVisibleMs: number;
  maxObserved: number;
}

const obj = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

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
