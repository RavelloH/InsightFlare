import {
  acceptsDataLayer,
  type DataLayerConfig,
  safeMappingField,
  validDataLayer,
} from "./data-layer";
export const CUSTOM_DOM_PATH = "/__insightflare_custom_dom__";
type Rule = DataLayerConfig["rules"][number];
export interface CustomDomConfig extends DataLayerConfig {
  rules: (Rule & { fixed?: Record<string, string | boolean> })[];
}
export function validCustomDom(v: unknown): v is CustomDomConfig {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const input = v as Partial<CustomDomConfig>;
  if (!Array.isArray(input.rules) || input.rules.length > 24) return false;
  const stripped = [];
  for (const r of input.rules) {
    if (!r || typeof r !== "object" || Array.isArray(r)) return false;
    const { fixed, ...base } = r;
    if ("fixed" in r) {
      if (
        !fixed ||
        typeof fixed !== "object" ||
        Array.isArray(fixed) ||
        !Array.isArray(r.fields) ||
        Object.keys(fixed).length > 6 ||
        r.fields.length + Object.keys(fixed).length > 12
      )
        return false;
      for (const [k, val] of Object.entries(fixed)) {
        if (
          !safeMappingField(k) ||
          r.fields.some((f) => f?.to === k) ||
          !(
            typeof val === "boolean" ||
            (typeof val === "string" &&
              val === val.trim() &&
              /^[a-zA-Z][a-zA-Z0-9_-]{0,47}$/.test(val))
          )
        )
          return false;
      }
    }
    stripped.push(base);
  }
  return validDataLayer({ ...input, rules: stripped }, true);
}
export function acceptsCustomDom(
  config: CustomDomConfig | false | undefined,
  target: unknown,
  data: unknown,
) {
  if (!config || !data || typeof data !== "object" || Array.isArray(data))
    return false;
  const rule = config.rules.find((r) => r.target === target);
  if (!rule) return false;
  const properties = data as Record<string, unknown>;
  const fixed = rule.fixed ?? {};
  for (const [k, v] of Object.entries(fixed)) {
    if (properties[k] !== v) return false;
  }
  return acceptsDataLayer(
    config,
    target,
    Object.fromEntries(
      Object.entries(properties).filter(
        ([k]) => !Object.prototype.hasOwnProperty.call(fixed, k),
      ),
    ),
  );
}
