/** Plugins that forward what a site already announces to other tools. */
import {
  cleanEventName,
  type MappingField,
} from "@insightflare/sdk-core/external";

import { boolean, configured, list, pattern } from "./config-checks";

export type { MappingField } from "@insightflare/sdk-core/external";

export interface MappingRule {
  source: string;
  target: string;
  fields: MappingField[];
}

export interface DataLayerConfig {
  /** The global variable. */
  layerName: string;
  /** "auto" forwards harmless fields of every event, "mapped" only what the
   * rules ask for. The settings of the other mode are kept. */
  mode: "auto" | "mapped";
  excludeEvents: string[];
  rules: MappingRule[];
}

export interface CommerceConfig {
  layerName: string;
  recordValue: boolean;
}

export interface CustomDomConfig {
  rules: (MappingRule & { fixed?: Record<string, string | boolean> })[];
}

export const DOM_EVENT_PREFIX = "if:analytics:";
export const MAX_RULES = 24;
export const MAX_FIELDS = 12;

export const DEFAULT_DATA_LAYER: DataLayerConfig = {
  layerName: "dataLayer",
  mode: "auto",
  excludeEvents: [],
  rules: [],
};

export const DEFAULT_COMMERCE: CommerceConfig = {
  layerName: "dataLayer",
  recordValue: true,
};

export const layerName = pattern(/^[a-zA-Z_$][\w$]{0,63}$/);

export const eventName = (value: unknown): value is string =>
  value !== "" && cleanEventName(value) === value;

const reserved = (value: string) => value in {} || value === "prototype";

/** What a property is called in the reports. */
export const propertyName = (value: unknown): value is string =>
  typeof value === "string" &&
  /^[\p{L}_][\p{L}\p{N}_.-]{0,63}$/u.test(value) &&
  !reserved(value);

/** Where a value is, one name per level: product.category. */
export const propertyPath = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length <= 200 &&
  value
    .split(".")
    .every((key) => /^[^\s\p{Cc}]{1,64}$/u.test(key) && !reserved(key));

export const enumValue = pattern(/^(?=\S)[^\p{Cc}]{1,64}(?<=\S)$/u);

const unique = (values: unknown[]) => new Set(values).size === values.length;

function isField(value: unknown): value is MappingField {
  const type = (value as MappingField | null)?.type;
  return configured(value, {
    from: propertyPath,
    to: propertyName,
    type: () => ["string", "number", "boolean", "enum"].includes(type!),
    ...(type === "enum"
      ? { values: (v) => list(enumValue)(v) && !!(v as unknown[]).length }
      : {}),
  });
}

const isRule =
  (source: (value: unknown) => boolean) =>
  (value: unknown): value is MappingRule =>
    configured(value, {
      source,
      target: eventName,
      fields: (fields) =>
        Array.isArray(fields) &&
        fields.length <= MAX_FIELDS &&
        fields.every(isField) &&
        unique(fields.map((field) => field.to)),
    });

const areRules = (
  value: unknown,
  check: (rule: unknown) => boolean,
): value is MappingRule[] =>
  Array.isArray(value) &&
  value.length <= MAX_RULES &&
  value.every(check) &&
  unique(value.map((rule) => rule.source)) &&
  unique(value.map((rule) => rule.target));

export function isDataLayerConfig(value: unknown): value is DataLayerConfig {
  const config = value as DataLayerConfig;
  return (
    configured(value, {
      layerName,
      mode: (mode) => mode === "auto" || mode === "mapped",
      excludeEvents: list(eventName),
      rules: (rules) => areRules(rules, isRule(eventName)),
    }) &&
    (config.mode === "auto" || !!config.rules.length)
  );
}

export const isCommerceConfig = (value: unknown): value is CommerceConfig =>
  configured(value, { layerName, recordValue: boolean });

const domSource = (value: unknown) =>
  typeof value === "string" &&
  value.startsWith(DOM_EVENT_PREFIX) &&
  /^[\w.:-]{1,64}$/.test(value.slice(DOM_EVENT_PREFIX.length));

export function isCustomDomConfig(value: unknown): value is CustomDomConfig {
  return (
    configured(value, {
      rules: (rules) =>
        areRules(rules, (rule) => {
          if (!rule || typeof rule !== "object") return false;
          const { fixed = {}, ...rest } =
            rule as CustomDomConfig["rules"][number];
          return (
            isRule(domSource)(rest) &&
            !!fixed &&
            typeof fixed === "object" &&
            Object.keys(fixed).length <= 6 &&
            Object.entries(fixed).every(
              ([name, item]) =>
                propertyName(name) &&
                !rest.fields.some((field) => field.to === name) &&
                (typeof item === "boolean" || enumValue(item)),
            )
          );
        }),
    }) && !!(value as CustomDomConfig).rules.length
  );
}

/** The first version limited events per minute, and numbers to counts. */
export const migrateCustomDom = (config: Record<string, unknown>) => ({
  rules: (config.rules as CustomDomConfig["rules"]).map((rule) => ({
    ...rule,
    fields: rule.fields.map((field) =>
      (field.type as string) === "count"
        ? { from: field.from, to: field.to, type: "number" }
        : field,
    ),
  })),
});
