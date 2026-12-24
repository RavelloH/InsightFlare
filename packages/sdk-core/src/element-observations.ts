import type { SystemEventDefinition } from "./registry";

export const ELEMENT_CLICK = "#element_click";

export const ELEMENT_IMPRESSION = "#element_impression";

export const symbol = (v: unknown): v is string =>
  typeof v === "string" &&
  v.length <= 64 &&
  /^[A-Za-z][A-Za-z0-9_-]*$/u.test(v) &&
  v.trim() === v;

export const integer = (v: unknown, lo: number, hi: number): v is number =>
  typeof v === "number" && Number.isInteger(v) && v >= lo && v <= hi;

export const closed = (p: object, keys: string[]) =>
  Object.keys(p).every((k) => keys.includes(k));

export const own = (p: object, key: string) =>
  Object.prototype.hasOwnProperty.call(p, key);

export const elementDefinitions = [
  {
    name: ELEMENT_CLICK,
    browserProducers: ["elementClick"],
    id: -104,
    kind: "observation",
    allowedSources: ["browser"],
    schemaVersion: 1,
    fields: {
      elementKey: "identifier",
      group: "identifier",
      elementType: "fact",
      method: "fact",
    },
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
    fields: {
      elementKey: "identifier",
      group: "identifier",
      visibleRatio: "fact",
      threshold: "fact",
      minVisibleMs: "fact",
    },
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
