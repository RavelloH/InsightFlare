import type { TrackerFeatureSettings } from "@insightflare/sdk-config/settings";
import type { CollectProperties } from "@insightflare/sdk-core/collect-batch-v1";
import { COMMERCE_EVENTS } from "@insightflare/sdk-core/commerce";
import { z } from "zod";

export const ORDINARY_EVENT_RULE_LIMITS = {
  rules: 24,
  fields: 8,
  values: 12,
} as const;
const {
  rules: MAX_RULES,
  fields: MAX_FIELDS,
  values: MAX_ENUM,
} = ORDINARY_EVENT_RULE_LIMITS;
// User values are literals, not patterns. Closed lexical vocabulary is
// intentional in this first slice, and does not restrict unmapped events.
export const ordinaryEventRuleName = z
  .string()
  .min(1)
  .max(120)
  .regex(/^[a-z][a-z0-9_-]*$/u);
const publicToken = z
  .string()
  .min(1)
  .max(48)
  .regex(/^[a-z][a-z0-9_-]*$/u);
const PERSONAL_FIELD =
  /^(?:id|uid|sid|key|ip|name|address|text|value)$|email|phone|address|password|secret|token|cookie|userid|clientid|orderid|sessionid|customerid|visitorid|gaid|url|referrer|gclid/;
const reservedFields = new Set([
  "constructor",
  "prototype",
  "eventid",
  "siteid",
  "visitid",
  "sessionid",
  "visitorid",
  "userid",
  "timestamp",
  "source",
  "sequence",
  "properties",
  "name",
]);
const property = publicToken.refine((key) => {
  const plain = key.replace(/[-_]/g, "");
  return !PERSONAL_FIELD.test(plain) && !reservedFields.has(plain);
});
export const OrdinaryEventRuleDocument = z.strictObject({
  rules: z
    .array(
      z.strictObject({
        from: ordinaryEventRuleName,
        to: ordinaryEventRuleName,
        fields: z
          .array(
            z.strictObject({
              from: property,
              to: property,
              values: z
                .array(z.strictObject({ from: publicToken, to: publicToken }))
                .min(1)
                .max(MAX_ENUM),
            }),
          )
          .max(MAX_FIELDS),
      }),
    )
    .max(MAX_RULES),
});

export type OrdinaryEventRuleConfig = z.infer<typeof OrdinaryEventRuleDocument>;

export class OrdinaryEventRulesValidationError extends Error {
  constructor() {
    super("Invalid ordinary event rules");
  }
}

type NameProjection = { name: string; properties: CollectProperties };
export type PreparedOrdinaryRules = {
  isBridgeOwned: (name: string) => boolean;
  project: (
    name: string,
    properties: CollectProperties,
  ) => NameProjection | null;
};

function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
function string(value: unknown): value is string {
  return typeof value === "string";
}

type ActiveBridgeSettings = Pick<
  TrackerFeatureSettings,
  "commerce" | "dataLayer" | "customDom"
>;
function bridgeNames(features?: ActiveBridgeSettings): ReadonlySet<string> {
  const names = new Set<string>();
  if (features?.commerce) COMMERCE_EVENTS.forEach((name) => names.add(name));
  const { dataLayer, customDom } = features ?? {};
  for (const { source, target } of [
    ...(dataLayer && dataLayer.mode === "mapped" ? dataLayer.rules : []),
    ...(customDom ? customDom.rules : []),
  ]) {
    names.add(source);
    names.add(target);
  }
  return names;
}

export function compileOrdinaryEventRules(
  input: unknown,
  features?: ActiveBridgeSettings,
): PreparedOrdinaryRules {
  // Reject oversized documents before parsing nested structures.
  const raw = object(input)?.rules;
  if (
    !Array.isArray(raw) ||
    raw.length > MAX_RULES ||
    raw.some((r) => {
      const fields = object(r)?.fields;
      return (
        !Array.isArray(fields) ||
        fields.length > MAX_FIELDS ||
        fields.some((f) => {
          const values = object(f)?.values;
          return !Array.isArray(values) || values.length > MAX_ENUM;
        })
      );
    })
  )
    throw new OrdinaryEventRulesValidationError();
  const parsed = OrdinaryEventRuleDocument.safeParse(input);
  if (!parsed.success) throw new OrdinaryEventRulesValidationError();
  const owned = bridgeNames(features);
  const normalized = new Map<
    string,
    {
      to: string;
      fields: { from: string; to: string; values: Map<string, string> }[];
    }
  >();
  const targets = new Set<string>();
  for (const rule of parsed.data.rules) {
    if (
      normalized.has(rule.from) ||
      targets.has(rule.to) ||
      owned.has(rule.from) ||
      owned.has(rule.to)
    )
      throw new OrdinaryEventRulesValidationError();
    targets.add(rule.to);
    const seenSources = new Set<string>(),
      seenTargets = new Set<string>();
    const fields = rule.fields.map(({ from, to, values }) => {
      if (seenSources.has(from) || seenTargets.has(to))
        throw new OrdinaryEventRulesValidationError();
      seenSources.add(from);
      seenTargets.add(to);
      const map = new Map<string, string>();
      for (const item of values) {
        if (map.has(item.from)) throw new OrdinaryEventRulesValidationError();
        map.set(item.from, item.to);
      }
      return { from, to, values: map };
    });
    // Do not permit ambiguous multi-step field renames.
    if (fields.some(({ from, to }) => from !== to && seenSources.has(to)))
      throw new OrdinaryEventRulesValidationError();
    normalized.set(rule.from, { to: rule.to, fields });
  }
  for (const name of normalized.keys())
    if (targets.has(name)) throw new OrdinaryEventRulesValidationError();
  return {
    isBridgeOwned: (name) => owned.has(name),
    project: (name, properties) => {
      const rule = normalized.get(name);
      // An opted-in alias destination is owned by its one rule. A direct
      // submission must not bypass that rule's allowlisted projection.
      if (!rule) return targets.has(name) ? null : { name, properties };
      const result: CollectProperties = {};
      for (const field of rule.fields) {
        if (!Object.hasOwn(properties, field.from)) continue;
        const original = properties[field.from];
        const value = string(original) ? field.values.get(original) : undefined;
        if (value !== undefined) result[field.to] = value;
      }
      return { name: rule.to, properties: result };
    },
  };
}
