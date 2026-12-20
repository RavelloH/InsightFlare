// Explicit application adapter. Only public categorical or bounded primitive values.
export type MappingField = { from: string; to: string } & (
  | { type: "enum"; values: string[] }
  | { type: "boolean" }
  | { type: "count"; max: number }
);
export interface DataLayerConfig {
  rules: { source: string; target: string; fields: MappingField[] }[];
  maxPerMinute: number;
}
export const DATA_LAYER_PATH = "/__insightflare_data_layer__";
const object = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);
const exact = (v: Record<string, unknown>, keys: string[]) =>
  Object.keys(v).length === keys.length &&
  keys.every((k) => Object.prototype.hasOwnProperty.call(v, k));
const id = (v: unknown): v is string =>
  typeof v === "string" &&
  /^[a-zA-Z][a-zA-Z0-9_-]{0,47}$/.test(v) &&
  !/\s/.test(v) &&
  !Object.prototype.hasOwnProperty.call(Object.prototype, v) &&
  !/^(prototype|constructor)$/i.test(v);
export const safeMappingField = (v: unknown) =>
  id(v) &&
  !/^(id|uid|sid|key|ip|name|address|text|value)$/i.test(v) &&
  !/(?:email|phone|address|password|secret|token|cookie|userid|clientid|orderid|sessionid|customerid|visitorid|gaid|url|referrer|gclid)/i.test(
    v.replace(/[-_]/g, ""),
  );
const bound = (v: unknown, max: number) =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 1 && v <= max;
export function validDataLayer(
  v: unknown,
  domSource = false,
): v is DataLayerConfig {
  if (
    !object(v) ||
    !exact(v, ["rules", "maxPerMinute"]) ||
    !bound(v.maxPerMinute, 120) ||
    !Array.isArray(v.rules) ||
    !v.rules.length ||
    v.rules.length > 24
  )
    return false;
  const sources = new Set<string>(),
    targets = new Set<string>();
  for (const r of v.rules) {
    if (
      !object(r) ||
      !exact(r, ["source", "target", "fields"]) ||
      !(
        typeof r.source === "string" &&
        (domSource
          ? r.source.startsWith("if:analytics:") && id(r.source.slice(13))
          : id(r.source))
      ) ||
      !id(r.target) ||
      sources.has(r.source) ||
      targets.has(r.target) ||
      !Array.isArray(r.fields) ||
      r.fields.length > 12
    )
      return false;
    sources.add(r.source);
    targets.add(r.target);
    const keys = new Set<string>();
    for (const f of r.fields) {
      if (
        !object(f) ||
        !safeMappingField(f.from) ||
        !id(f.to) ||
        !safeMappingField(f.to) ||
        keys.has(f.to)
      )
        return false;
      keys.add(f.to);
      if (f.type === "boolean" && exact(f, ["from", "to", "type"])) continue;
      if (
        f.type === "count" &&
        exact(f, ["from", "to", "type", "max"]) &&
        bound(f.max, 10000)
      )
        continue;
      if (
        f.type === "enum" &&
        exact(f, ["from", "to", "type", "values"]) &&
        Array.isArray(f.values) &&
        f.values.length > 0 &&
        f.values.length <= 32 &&
        f.values.every(id) &&
        new Set(f.values).size === f.values.length
      )
        continue;
      return false;
    }
  }
  return [...targets].every((t) => !sources.has(t));
}
export function acceptsDataLayer(
  config: false | DataLayerConfig | undefined,
  name: unknown,
  data: unknown,
) {
  if (!config || !object(data)) return false;
  const r = config.rules.find((r) => r.target === name);
  if (!r) return false;
  return Object.entries(data).every(([key, v]) => {
    const f = r.fields.find((f) => f.to === key);
    return f?.type === "enum"
      ? typeof v === "string" && f.values.includes(v)
      : f?.type === "count"
        ? typeof v === "number" &&
          Number.isSafeInteger(v) &&
          v >= 0 &&
          v <= f.max
        : f?.type === "boolean" && typeof v === "boolean";
  });
}
