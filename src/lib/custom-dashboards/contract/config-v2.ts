import { z } from "zod";

import { canvasTransformSchema } from "@/lib/analytics/canvas-transforms-schema";
import { type ColumnRef, columnRefSchema } from "@/lib/analytics/dataset";
import {
  type CalculatedParams,
  calculatedParamsSchema,
  type OperandKey,
  parseFormula,
} from "@/lib/custom-dashboards/calc/formula";
import {
  ExploreEventParamsSchema,
  ExploreVisitParamsSchema,
} from "@/lib/edge/analytics/contract/operations/explore";

import {
  type Binding,
  bindingContextSchema,
  bindingSchema,
  DASHBOARD_LIMITS,
  type DashboardCard,
  type DashboardConfig,
  dashboardConfigSchema,
  dashboardDefaultsSchema,
  dashboardLayoutSchema,
  DATA_SHAPES,
  dataSourceSchema,
  parseDashboardConfig,
  VISUALIZATION_TYPES,
} from "./config";
import { dataDefinition } from "./definitions";
import {
  mapLegacyPreset,
  type PresetId,
  visualizationV2Schema,
} from "./visualization-v2";
import { VISUALIZATIONS } from "./visualizations";

export const DASHBOARD_CONFIG_VERSION_V2 = 2 as const;
const id = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const definitionId = z.string().regex(/^[a-z][a-z0-9-]*(\.[a-z0-9-]+)*$/);
const fieldValue = z.union([
  z.string().max(2_000),
  z.number().finite(),
  z.boolean(),
  z.null(),
]);
const knownSemanticParams = z.strictObject({
  dimension: z.string().max(2_000).optional(),
  basis: z.string().max(2_000).optional(),
  statistic: z.string().max(2_000).optional(),
  granularity: z.string().max(2_000).optional(),
  /** Retention cohort events, as `custom:<name>` / `system:<name>` keys. */
  startEvent: z.string().max(2_000).optional(),
  returnEvent: z.string().max(2_000).optional(),
});
const knownSourceParams = z.strictObject({
  goalId: fieldValue.optional(),
  funnelId: fieldValue.optional(),
});

const queryContextSchema = bindingContextSchema.extend({
  comparison: z.enum(["inherit", "off", "previous"]).optional(),
  operandFilterDsl: bindingContextSchema.shape.filterDsl.unwrap().optional(),
});
const commonQuery = {
  id,
  label: z.string().max(DASHBOARD_LIMITS.labelLength).optional(),
  source: dataSourceSchema,
  context: queryContextSchema,
};
const fixedParams = {
  sourceParams: knownSourceParams.default({}),
  semanticParams: knownSemanticParams.default({}),
};
const fixedQuery = z.strictObject({
  ...commonQuery,
  kind: z.literal("fixed"),
  definitionId,
  shape: z.enum(DATA_SHAPES),
  ...fixedParams,
});
const realtimeQuery = z.strictObject({
  ...commonQuery,
  kind: z.literal("realtime"),
  definitionId: z.literal("realtime.active-visitors"),
  shape: z.literal("scalar"),
  ...fixedParams,
});
const {
  page: _visitPage,
  comparison: _visitCompare,
  ...visitFields
} = ExploreVisitParamsSchema.shape;
const {
  page: _eventPage,
  comparison: _eventCompare,
  ...eventFields
} = ExploreEventParamsSchema.shape;
const exploreDefinitionSchema = z
  .discriminatedUnion("source", [
    z.strictObject(visitFields),
    z.strictObject(eventFields),
  ])
  .superRefine((value, ctx) => {
    const validated =
      value.source === "visit"
        ? ExploreVisitParamsSchema.safeParse(value)
        : ExploreEventParamsSchema.safeParse(value);
    if (!validated.success)
      for (const issue of validated.error.issues)
        ctx.addIssue({
          code: "custom",
          path: issue.path,
          message: issue.message,
        });
  });
const exploreQuery = z.strictObject({
  ...commonQuery,
  kind: z.literal("explore"),
  source: z.strictObject({
    type: z.literal("site"),
    siteId: z.string().min(1).max(120),
  }),
  definition: exploreDefinitionSchema,
});

export const dashboardQueryV2Schema = z.discriminatedUnion("kind", [
  fixedQuery,
  exploreQuery,
  realtimeQuery,
]);
export type DashboardQueryV2 = z.output<typeof dashboardQueryV2Schema>;
export type DashboardQueryContextV2 = z.output<typeof queryContextSchema>;

type JsonValue =
  null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

// Compatibility data is inert JSON, never converted to a renderer option,
// query parameter, or CSS value. Walk iteratively: old JSON was bounded by
// bytes, not by a synthetic nesting limit.
function isInertJson(value: unknown): value is JsonValue {
  const pending = [value];
  const visited = new Set<object>();
  for (let index = 0; index < pending.length; index++) {
    const item = pending[index];
    if (item === null || typeof item === "string" || typeof item === "boolean")
      continue;
    if (typeof item === "number") {
      if (!Number.isFinite(item)) return false;
      continue;
    }
    if (!item || typeof item !== "object" || visited.has(item)) return false;
    visited.add(item);
    const prototype: unknown = Object.getPrototypeOf(item);
    if (
      !Array.isArray(item) &&
      prototype !== Object.prototype &&
      prototype !== null
    )
      return false;
    for (const child of Object.values(item)) pending.push(child);
  }
  return true;
}
// Keep the JSON Schema structural representation deliberately opaque. The
// runtime predicate still permits finite, acyclic inert JSON only.
const residualJson = z
  .unknown()
  .refine(isInertJson, "Invalid legacy JSON") as z.ZodType<JsonValue>;
const residualRecord = z.record(z.string(), residualJson);
const residualSlot = z.strictObject({
  definitionId,
  shape: z.enum(DATA_SHAPES),
  semanticParams: residualRecord,
});
const legacySlot = z.strictObject({
  type: residualSlot.nullable(),
  bindingIds: z.array(id).max(DASHBOARD_LIMITS.bindingsPerSlot),
  unprojected: z
    .array(bindingSchema)
    .max(DASHBOARD_LIMITS.bindingsPerSlot)
    .optional(),
  sourceParams: z
    .record(id, z.record(z.string().max(64), fieldValue))
    .optional(),
});
const legacyCardSchema = z.strictObject({
  type: z.enum(VISUALIZATION_TYPES),
  slots: z
    .record(id, legacySlot)
    .refine(
      (slots) => Object.keys(slots).length <= DASHBOARD_LIMITS.slotsPerCard,
      "Too many legacy slots",
    ),
  options: residualRecord.optional(),
  copiedOptions: z
    .array(z.enum(["trend", "style", "text"]))
    .max(3)
    .optional(),
});

export const CANVAS_CONFIG_LIMITS = {
  queriesPerCard: 32,
  transformsPerCard: 16,
} as const;
const legacyBindingLimit =
  DASHBOARD_LIMITS.slotsPerCard * DASHBOARD_LIMITS.bindingsPerSlot;
const legacyOperandLimit = legacyBindingLimit * 6;
export const dashboardCardV2Schema = z
  .strictObject({
    id,
    title: z.string().max(DASHBOARD_LIMITS.titleLength).default(""),
    description: z.string().max(DASHBOARD_LIMITS.descriptionLength).default(""),
    queries: z.array(dashboardQueryV2Schema).max(legacyOperandLimit),
    transforms: z.array(canvasTransformSchema).max(legacyBindingLimit),
    visualization: visualizationV2Schema,
    legacy: legacyCardSchema.optional(),
  })
  .superRefine((card, ctx) => {
    if (!card.legacy) {
      if (card.queries.length > CANVAS_CONFIG_LIMITS.queriesPerCard)
        ctx.addIssue({
          code: "custom",
          path: ["queries"],
          message: "Too many queries",
        });
      if (card.transforms.length > CANVAS_CONFIG_LIMITS.transformsPerCard)
        ctx.addIssue({
          code: "custom",
          path: ["transforms"],
          message: "Too many transforms",
        });
    }
    const ids = new Map<string, number>();
    card.queries.forEach((query, ix) => {
      if (ids.has(query.id))
        ctx.addIssue({
          code: "custom",
          path: ["queries", ix, "id"],
          message: "Duplicate dataset ID",
        });
      ids.set(query.id, 0);
    });
    card.transforms.forEach((transform, ix) => {
      if (ids.has(transform.id))
        ctx.addIssue({
          code: "custom",
          path: ["transforms", ix, "id"],
          message: "Duplicate dataset ID",
        });
      let depth = 1;
      for (const input of transform.inputs) {
        const previous = ids.get(input);
        if (previous === undefined)
          ctx.addIssue({
            code: "custom",
            path: ["transforms", ix, "inputs"],
            message: "Unknown or forward dataset reference",
          });
        else depth = Math.max(depth, previous + 1);
      }
      if (depth > 8)
        ctx.addIssue({
          code: "custom",
          path: ["transforms", ix],
          message: "Dataset dependency depth exceeds 8",
        });
      ids.set(transform.id, depth);
    });
    const checkRef = (datasetId: string, path: (string | number)[]) => {
      if (!ids.has(datasetId))
        ctx.addIssue({
          code: "custom",
          path: ["visualization", ...path],
          message: "Unknown dataset reference",
        });
    };
    const visual = card.visualization;
    for (const [ix, override] of visual.overrides.entries())
      checkRef(override.ref.datasetId, ["overrides", ix, "ref"]);
    if (visual.mode === "preset") {
      for (const [role, refs] of Object.entries(visual.bindings))
        for (const [ix, ref] of refs.entries())
          checkRef(ref.datasetId, ["bindings", role, ix]);
    } else {
      for (const [ix, layer] of visual.layers.entries())
        for (const [channel, ref] of Object.entries(layer.channels))
          if (ref) checkRef(ref.datasetId, ["layers", ix, "channels", channel]);
      if (visual.composition.kind === "facet")
        checkRef(visual.composition.by.datasetId, ["composition", "by"]);
      if (visual.specialized)
        checkRef(visual.specialized.datasetId, ["specialized", "datasetId"]);
    }
  });

export type DashboardCardV2 = z.output<typeof dashboardCardV2Schema>;
type LegacyCard = NonNullable<DashboardCardV2["legacy"]>;
type LegacySlot = LegacyCard["slots"][string];
type CanvasTransform = DashboardCardV2["transforms"][number];

export const dashboardConfigV2Schema = z
  .strictObject({
    version: z.literal(DASHBOARD_CONFIG_VERSION_V2),
    defaults: dashboardDefaultsSchema,
    layout: dashboardLayoutSchema,
    cards: z.array(dashboardCardV2Schema).max(DASHBOARD_LIMITS.cards),
  })
  .superRefine((config, ctx) => {
    const cards = new Set<string>();
    config.cards.forEach((card, ix) => {
      if (cards.has(card.id))
        ctx.addIssue({
          code: "custom",
          path: ["cards", ix, "id"],
          message: "Duplicate card ID",
        });
      cards.add(card.id);
    });
    const placed = new Set<string>();
    config.layout.items.forEach((item, ix) => {
      if (!cards.has(item.cardId) || placed.has(item.cardId))
        ctx.addIssue({
          code: "custom",
          path: ["layout", "items", ix, "cardId"],
          message: "Unknown or duplicate layout card",
        });
      placed.add(item.cardId);
    });
    if (placed.size !== cards.size)
      ctx.addIssue({
        code: "custom",
        path: ["layout", "items"],
        message: "Missing layout card",
      });
  });
export type DashboardConfigV2 = z.output<typeof dashboardConfigV2Schema>;
export const dashboardConfigInputSchema = z.union([
  dashboardConfigV2Schema,
  dashboardConfigSchema,
]);
export const dashboardCardInputSchema = z.union([
  dashboardCardV2Schema,
  dashboardConfigSchema.shape.cards.element,
]);

function fromEntries<T>(
  entries: readonly (readonly [string, T])[],
): Record<string, T> {
  return Object.fromEntries(entries);
}
function semantics(value: Readonly<Record<string, unknown>>) {
  return knownSemanticParams.parse(
    fromEntries(
      Object.entries(value).filter(
        ([key, item]) =>
          Object.hasOwn(knownSemanticParams.shape, key) &&
          typeof item === "string" &&
          item.length <= 2_000,
      ),
    ),
  );
}
function sourceParts(value: Binding["sourceParams"]) {
  return {
    known: knownSourceParams.parse(
      fromEntries(
        Object.entries(value).filter(([key]) =>
          Object.hasOwn(knownSourceParams.shape, key),
        ),
      ),
    ),
    rest: fromEntries(
      Object.entries(value).filter(
        ([key]) => !Object.hasOwn(knownSourceParams.shape, key),
      ),
    ),
  };
}
function fixed(
  binding: Binding,
  slotType: NonNullable<DashboardCard["slots"][string]["type"]>,
): z.output<typeof fixedQuery> | z.output<typeof realtimeQuery> {
  const common = {
    id: binding.id,
    ...(binding.label === undefined ? {} : { label: binding.label }),
    source: binding.source,
    context: binding.context,
    sourceParams: sourceParts(binding.sourceParams).known,
    semanticParams: semantics(slotType.semanticParams),
  };
  if (
    slotType.definitionId === "realtime.active-visitors" &&
    slotType.shape === "scalar"
  )
    return {
      ...common,
      kind: "realtime",
      definitionId: slotType.definitionId,
      shape: "scalar",
    };
  return {
    ...common,
    kind: "fixed",
    definitionId: slotType.definitionId,
    shape: slotType.shape,
  };
}
function reference(datasetId: string, fieldId: string): ColumnRef {
  return columnRefSchema.parse({ datasetId, fieldId });
}

function addRoles(
  roles: Record<string, ColumnRef[]>,
  preset: PresetId,
  shape: (typeof DATA_SHAPES)[number],
  datasetId: string,
): void {
  const add = (role: string, field: string, unique = false) => {
    if (unique && roles[role]?.length) return;
    (roles[role] ??= []).push(reference(datasetId, field));
  };
  switch (preset) {
    case "metric":
      add("value", "value");
      break;
    case "metric-list":
      add("values", "value");
      break;
    case "line":
    case "area":
    case "time-bar":
      add("time", "time", true);
      add("value", "value");
      break;
    case "category-bar":
    case "ranking":
      add("category", "category", true);
      add("value", "value");
      break;
    case "donut":
    case "ratio-bar":
      add("category", "category");
      add("weight", "value");
      break;
    case "table":
      add("dimensions", shape === "category-series" ? "category" : "dimension");
      add("measures", "value");
      break;
    case "funnel":
      add("step", "step");
      add("count", "count");
      add("conversion", "conversion");
      break;
    case "geo-map":
      add("location", "location");
      add("value", "value");
      break;
    case "heatmap":
      add("x", "x");
      add("y", "y");
      add("value", "value");
      break;
    case "retention":
      add("cohort", "cohort");
      add("age", "age");
      add("retention", "retention");
      break;
    case "radar":
      // Fixed category reads name their axis field "category".
      add("dimension", shape === "category-series" ? "category" : "dimension");
      add("value", "value");
      break;
  }
}

function selectLegacyOptions(card: DashboardCard, presetId: PresetId) {
  const { options, type } = card.visualization;
  const output: Record<string, unknown> =
    type === "text" ? {} : { legacyPalette: true };
  const copiedOptions: ("trend" | "style" | "text")[] = [];
  if (
    type === "metric" &&
    (options.trend === "area" ||
      options.trend === "sparkline" ||
      options.trend === "off")
  ) {
    output.trend = options.trend;
    copiedOptions.push("trend");
  }
  if (type === "text" && typeof options.text === "string") {
    output.text = options.text;
    copiedOptions.push("text");
  }
  if (
    type === "time-series" &&
    ((presetId === "line" && options.style === "line") ||
      (presetId === "area" && options.style === "area") ||
      (presetId === "time-bar" && options.style === "bar"))
  )
    copiedOptions.push("style");
  const residual = fromEntries(
    Object.entries(options).filter(
      ([key]) => !copiedOptions.some((copied) => copied === key),
    ),
  );
  return {
    output,
    ...(copiedOptions.length ? { copiedOptions } : {}),
    ...(Object.keys(residual).length ? { options: residual } : {}),
  };
}

function formulaInputs(
  original: Binding,
  shape: "scalar" | "time-series",
  params: CalculatedParams,
  reserve: (bindingId: string, key: OperandKey) => string,
) {
  const parsed = parseFormula(params.formula);
  if (!parsed.ok) return null;
  const queries: DashboardQueryV2[] = [];
  const variables: { name: string; ref: ColumnRef }[] = [];
  for (const key of parsed.operands) {
    const operand = params.operands[key];
    if (!operand) return null;
    const binding: Binding = {
      id: reserve(original.id, key),
      source: operand.source === "inherit" ? original.source : operand.source,
      context: original.context,
      sourceParams:
        operand.goalId === undefined ? {} : { goalId: operand.goalId },
    };
    const query = fixed(binding, {
      definitionId: operand.definitionId,
      shape,
      semanticParams: operand.semanticParams,
    });
    queries.push({
      ...query,
      context: {
        ...query.context,
        ...(operand.filterDsl ? { operandFilterDsl: operand.filterDsl } : {}),
      },
    });
    variables.push({ name: key, ref: reference(query.id, "value") });
  }
  const transform: CanvasTransform = {
    id: original.id,
    kind: "formula",
    inputs: queries.map((query) => query.id),
    params: {
      dialect: "legacy-af",
      outputs: [
        {
          fieldId: "value",
          expression: params.formula,
          variables,
          ...(original.label ? { label: original.label } : {}),
        },
      ],
    },
  };
  return { queries, transform };
}

/** Deterministic V1→V2 conversion; never mutates or persists the input. */
export function migrateDashboardCardV1(card: DashboardCard): DashboardCardV2 {
  const type = card.visualization.type;
  const presetId = mapLegacyPreset(type, card.visualization.options);
  const { output, ...options } = selectLegacyOptions(card, presetId);
  const taken = new Set(
    Object.values(card.slots).flatMap((slot) => slot.bindings.map((b) => b.id)),
  );
  const reserve = (bindingId: string, key: OperandKey) => {
    // Preserve the derived ID when an unrelated earlier binding is changed.
    // The collision check (including authored IDs) is exact, not hash-based.
    let hash = 2166136261;
    for (let i = 0; i < bindingId.length; i++)
      hash = Math.imul(hash ^ bindingId.charCodeAt(i), 16777619);
    let index = 0;
    let candidate: string;
    do {
      const suffix =
        "-m-" +
        key +
        "-" +
        (hash >>> 0).toString(36) +
        (index ? "-" + String(index) : "");
      candidate = bindingId.slice(0, 64 - suffix.length) + suffix;
      index++;
    } while (taken.has(candidate));
    taken.add(candidate);
    return candidate;
  };
  const queries: DashboardQueryV2[] = [];
  const transforms: CanvasTransform[] = [];
  const bindings: Record<string, ColumnRef[]> = {};
  const overrides: DashboardCardV2["visualization"]["overrides"] = [];
  const slots: Record<string, LegacySlot> = {};
  for (const [slotId, slot] of Object.entries(card.slots)) {
    const legacyType = slot.type ? residualSlot.parse(slot.type) : null;
    const bindingIds = slot.bindings.map((binding) => binding.id);
    const sourceParams: NonNullable<LegacySlot["sourceParams"]> = {};
    const unprojected: Binding[] = [];
    const legacySlotDefinition = VISUALIZATIONS[type].slots.find(
      (definition) =>
        definition.repeatable
          ? slotId.startsWith(definition.id + "-")
          : slotId === definition.id,
    );
    if (slot.type)
      for (const [bindingIndex, binding] of slot.bindings.entries()) {
        if (
          !legacySlotDefinition ||
          bindingIndex >= legacySlotDefinition.maxBindings ||
          !legacySlotDefinition.shapes.includes(slot.type.shape)
        ) {
          unprojected.push(binding);
          continue;
        }
        if (slot.type.definitionId === "calculated") {
          unprojected.push(binding);
          const settings = calculatedParamsSchema.safeParse(
            slot.type.semanticParams,
          );
          const shape = slot.type.shape;
          if (
            !settings.success ||
            (shape !== "scalar" && shape !== "time-series")
          )
            continue;
          const compiled = formulaInputs(
            binding,
            shape,
            settings.data,
            reserve,
          );
          if (!compiled) continue;
          queries.push(...compiled.queries);
          transforms.push(compiled.transform);
          overrides.push({
            ref: reference(binding.id, "value"),
            style: {
              format:
                settings.data.format.kind === "number"
                  ? "integer"
                  : settings.data.format.kind,
              decimals: settings.data.format.decimals,
              polarity:
                settings.data.polarity === "higher-better"
                  ? "positive-up"
                  : settings.data.polarity === "lower-better"
                    ? "negative-up"
                    : "neutral",
            },
          });
        } else {
          queries.push(fixed(binding, slot.type));
          const { rest } = sourceParts(binding.sourceParams);
          if (Object.keys(rest).length)
            Object.defineProperty(sourceParams, binding.id, {
              value: rest,
              enumerable: true,
            });
        }
        addRoles(bindings, presetId, slot.type.shape, binding.id);
      }
    Object.defineProperty(slots, slotId, {
      value: {
        type: legacyType,
        bindingIds,
        ...(Object.keys(sourceParams).length ? { sourceParams } : {}),
        ...(unprojected.length ? { unprojected } : {}),
      },
      enumerable: true,
    });
  }
  return dashboardCardV2Schema.parse({
    id: card.id,
    title: card.title,
    description: card.description,
    queries,
    transforms,
    visualization: {
      mode: "preset",
      presetId,
      presetVersion: 1,
      bindings,
      options: output,
      overrides,
    },
    legacy: { type, slots, ...options },
  });
}

export function migrateDashboardConfigV1(
  config: DashboardConfig,
): DashboardConfigV2 {
  return dashboardConfigV2Schema.parse({
    version: DASHBOARD_CONFIG_VERSION_V2,
    defaults: config.defaults,
    layout: config.layout,
    cards: config.cards.map(migrateDashboardCardV1),
  });
}

export type DashboardConfigNormalization =
  | {
      ok: true;
      config: DashboardConfigV2;
      storedVersion: 1 | 2;
      migrated: boolean;
    }
  | {
      ok: false;
      reason: "too_large" | "invalid" | "unsupported_version";
      issues: readonly string[];
    };

export function normalizeDashboardConfig(
  json: string,
  storedVersion: number,
): DashboardConfigNormalization {
  if (storedVersion !== 1 && storedVersion !== 2)
    return { ok: false, reason: "unsupported_version", issues: [] };
  if (new TextEncoder().encode(json).byteLength > DASHBOARD_LIMITS.configBytes)
    return { ok: false, reason: "too_large", issues: [] };
  if (storedVersion === 1) {
    const parsed = parseDashboardConfig(json);
    if (!parsed.ok) return parsed;
    try {
      return {
        ok: true,
        config: migrateDashboardConfigV1(parsed.config),
        storedVersion,
        migrated: true,
      };
    } catch {
      return {
        ok: false,
        reason: "invalid",
        issues: ["V1 config could not be normalized"],
      };
    }
  }
  try {
    const parsed = dashboardConfigV2Schema.safeParse(JSON.parse(json));
    return parsed.success
      ? { ok: true, config: parsed.data, storedVersion, migrated: false }
      : {
          ok: false,
          reason: "invalid",
          issues: parsed.error.issues.map(
            (issue) => issue.path.join(".") + ": " + issue.message,
          ),
        };
  } catch {
    return { ok: false, reason: "invalid", issues: ["Invalid config JSON"] };
  }
}

export function serializeDashboardConfigV2(
  config: DashboardConfigV2,
): string | null {
  try {
    const json = JSON.stringify(config);
    return new TextEncoder().encode(json).byteLength <=
      DASHBOARD_LIMITS.configBytes
      ? json
      : null;
  } catch {
    return null;
  }
}

export function isDashboardConfigV2(
  value: z.output<typeof dashboardConfigInputSchema>,
): value is DashboardConfigV2 {
  return "version" in value;
}

/** Safety check before a save; retain an unknown old definition only at its
 * unchanged dataset identity, while newly authored fixed providers must be real. */
export function dashboardV2UnknownQueries(config: DashboardConfigV2): string[] {
  return config.cards.flatMap((card) =>
    card.queries.flatMap((query) =>
      query.kind === "explore" || dataDefinition(query.definitionId)
        ? []
        : [card.id + "." + query.id],
    ),
  );
}

/** Compatibility only. New V2 settings must never be serialized as a partial
 * V1 config. The strict round trip also rejects legacy drafts with new V2
 * visualization settings, extra queries, or edited operand programs. */
export function projectLegacyDashboardCard(
  card: DashboardCardV2,
): DashboardCard | null {
  const projected = projectLegacyDashboardConfig({
    version: DASHBOARD_CONFIG_VERSION_V2,
    defaults: dashboardDefaultsSchema.parse({}),
    layout: {
      baseColumns: 6,
      items: [{ cardId: card.id, size: "cube" }],
      overrides: {},
    },
    cards: [card],
  });
  return projected?.cards[0] ?? null;
}

export function projectLegacyDashboardConfig(
  config: DashboardConfigV2,
): DashboardConfig | null {
  const cards: DashboardCard[] = [];
  for (const card of config.cards) {
    if (!card.legacy || card.visualization.mode !== "preset") return null;
    const { legacy, visualization } = card;
    const options: Record<string, unknown> = { ...legacy.options };
    for (const copied of legacy.copiedOptions ?? []) {
      if (copied === "style")
        options.style =
          visualization.presetId === "time-bar"
            ? "bar"
            : visualization.presetId;
      else options[copied] = visualization.options[copied];
    }
    const queries = new Map(card.queries.map((query) => [query.id, query]));
    const slots: DashboardCard["slots"] = {};
    for (const [slotId, slot] of Object.entries(legacy.slots)) {
      const bindings: Binding[] = [];
      for (const bindingId of slot.bindingIds) {
        const original = slot.unprojected?.find(
          (entry) => entry.id === bindingId,
        );
        if (original) {
          bindings.push(original);
          continue;
        }
        const query = queries.get(bindingId);
        if (
          !query ||
          query.kind === "explore" ||
          query.context.comparison ||
          query.context.operandFilterDsl
        )
          return null;
        bindings.push({
          id: query.id,
          ...(query.label === undefined ? {} : { label: query.label }),
          source: query.source,
          sourceParams: {
            ...query.sourceParams,
            ...slot.sourceParams?.[bindingId],
          },
          context: bindingContextSchema.parse({
            filterDsl: query.context.filterDsl,
            filterMode: query.context.filterMode,
            scopePreference: query.context.scopePreference,
            ...(query.context.range ? { range: query.context.range } : {}),
          }),
        });
      }
      Object.defineProperty(slots, slotId, {
        value: { type: slot.type, bindings },
        enumerable: true,
      });
    }
    cards.push({
      id: card.id,
      title: card.title,
      description: card.description,
      visualization: { type: legacy.type, options },
      slots,
    });
  }
  const candidate = dashboardConfigSchema.safeParse({
    cards,
    defaults: config.defaults,
    layout: config.layout,
  });
  if (!candidate.success) return null;
  try {
    return JSON.stringify(migrateDashboardConfigV1(candidate.data)) ===
      JSON.stringify(config)
      ? candidate.data
      : null;
  } catch {
    return null;
  }
}
