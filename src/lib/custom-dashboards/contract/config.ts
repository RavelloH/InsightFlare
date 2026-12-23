import { z } from "zod";

import type { RangePreset } from "@/lib/dashboard/query-state";
import { FILTER_DSL_MAX_LENGTH } from "@/lib/filter-contract/filter-dsl";

import {
  BASE_LAYOUT_COLUMNS,
  CARD_SIZES,
  type CardSize,
  LAYOUT_COLUMN_COUNTS,
} from "./sizes";

/**
 * Browser-safe custom dashboard configuration contract (config_version 1).
 * Record metadata (name, description, icon, visibility, owner) lives on the
 * D1 row, not here. Server-only adapters must validate with the same schema.
 */
export const DASHBOARD_CONFIG_VERSION = 1;

/** Conservative bounds; tune with measured D1/Worker budgets, never raise blindly. */
export const DASHBOARD_LIMITS = {
  cards: 256,
  slotsPerCard: 12,
  bindingsPerSlot: 8,
  sitesPerSource: 50,
  titleLength: 120,
  descriptionLength: 500,
  labelLength: 80,
  configBytes: 1024 * 1024,
} as const;

export const VISUALIZATION_TYPES = [
  "metric",
  "metric-list",
  "time-series",
  "category-bar",
  "ranking",
  "donut",
  "ratio-bar",
  "table",
  "funnel",
  "geo-map",
  "heatmap",
  "retention",
  "radar",
  "text",
] as const;
export type VisualizationType = (typeof VISUALIZATION_TYPES)[number];

export const DATA_SHAPES = [
  "scalar",
  "time-series",
  "category-series",
  "geo-series",
  "ordered-steps",
  "matrix",
  "cohort-matrix",
  "table",
] as const;
export type DataShape = (typeof DATA_SHAPES)[number];

export const DASHBOARD_RANGE_PRESETS = [
  "30m",
  "1h",
  "today",
  "yesterday",
  "thisWeek",
  "thisMonth",
  "thisYear",
  "24h",
  "7d",
  "30d",
  "90d",
  "6m",
  "12m",
] as const satisfies readonly RangePreset[];
export type DashboardRangePreset = (typeof DASHBOARD_RANGE_PRESETS)[number];

const id = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const resourceId = z.string().min(1).max(120);
const filterDsl = z.string().max(FILTER_DSL_MAX_LENGTH);
const scopePreference = z.enum(["auto", "event", "session", "visitor"]);
const cardSize = z.enum(CARD_SIZES);
const params = z.record(
  z.string().max(64),
  z.union([z.string().max(2_000), z.number().finite(), z.boolean(), z.null()]),
);

export const dataSourceSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("site"), siteId: resourceId }).strict(),
  z.object({ type: z.literal("team"), teamId: resourceId }).strict(),
  z
    .object({
      type: z.literal("sites"),
      siteIds: z
        .array(resourceId)
        .min(2)
        .max(DASHBOARD_LIMITS.sitesPerSource)
        .refine(
          (ids) => new Set(ids).size === ids.length,
          "duplicate site ids",
        ),
    })
    .strict(),
]);
export type DataSource = z.infer<typeof dataSourceSchema>;

/** Omitted range inherits the dashboard. Custom bounds use epoch milliseconds. */
export const bindingRangeSchema = z.union([
  z.object({ preset: z.enum(DASHBOARD_RANGE_PRESETS) }).strict(),
  z
    .object({
      preset: z.literal("custom"),
      from: z.number().int().nonnegative().max(8.64e15),
      to: z.number().int().positive().max(8.64e15),
    })
    .strict()
    .refine(
      (range) =>
        range.from < range.to && range.to - range.from <= 366 * 86400000,
      "invalid fixed range",
    ),
]);
export type BindingRange = z.infer<typeof bindingRangeSchema>;

export const bindingContextSchema = z
  .object({
    /** inherit = AND(global, binding); independent ignores the global filter. */
    filterMode: z.enum(["inherit", "independent"]),
    /** Exact user-authored DSL; empty means no binding-level condition. */
    filterDsl: filterDsl.default(""),
    scopePreference: scopePreference.default("auto"),
    range: bindingRangeSchema.optional(),
  })
  .strict();
export type BindingContext = z.infer<typeof bindingContextSchema>;

export const bindingSchema = z
  .object({
    id,
    label: z.string().max(DASHBOARD_LIMITS.labelLength).optional(),
    source: dataSourceSchema,
    /** Source-local references such as goalId / funnelId. */
    sourceParams: params.default({}),
    context: bindingContextSchema,
  })
  .strict();
export type Binding = z.infer<typeof bindingSchema>;

/** Locked by the first binding: every binding in a slot shares this type. */
export const slotTypeSchema = z
  .object({
    definitionId: z.string().regex(/^[a-z][a-z0-9-]*(\.[a-z0-9-]+)*$/),
    shape: z.enum(DATA_SHAPES),
    semanticParams: z.record(z.string().max(64), z.unknown()).default({}),
  })
  .strict();
export type SlotType = z.infer<typeof slotTypeSchema>;

export const slotSchema = z
  .object({
    type: slotTypeSchema.nullable(),
    bindings: z.array(bindingSchema).max(DASHBOARD_LIMITS.bindingsPerSlot),
  })
  .strict()
  .refine((slot) => slot.type !== null || slot.bindings.length === 0, {
    message: "an untyped slot cannot hold bindings",
  });
export type Slot = z.infer<typeof slotSchema>;

export const cardSchema = z
  .object({
    id,
    title: z.string().max(DASHBOARD_LIMITS.titleLength).default(""),
    description: z.string().max(DASHBOARD_LIMITS.descriptionLength).default(""),
    visualization: z
      .object({
        type: z.enum(VISUALIZATION_TYPES),
        options: z.record(z.string().max(64), z.unknown()).default({}),
      })
      .strict(),
    slots: z
      .record(id, slotSchema)
      .refine(
        (slots) => Object.keys(slots).length <= DASHBOARD_LIMITS.slotsPerCard,
        { message: "too many slots" },
      ),
  })
  .strict();
export type DashboardCard = z.infer<typeof cardSchema>;

export const dashboardDefaultsSchema = z
  .object({
    range: z
      .object({ preset: z.enum(DASHBOARD_RANGE_PRESETS) })
      .strict()
      .default({ preset: "30d" }),
    filterDsl: filterDsl.default(""),
    scopePreference: scopePreference.default("auto"),
    comparison: z
      .object({ mode: z.enum(["off", "previous"]) })
      .strict()
      .default({ mode: "off" }),
  })
  .strict();
export type DashboardDefaults = z.infer<typeof dashboardDefaultsSchema>;

const layoutItemSchema = z.object({ cardId: id, size: cardSize }).strict();

const layoutOverrideSchema = z
  .object({
    /** Omitted: follow the base order. Unknown ids are dropped on read. */
    order: z.array(id).optional(),
    sizes: z.record(id, cardSize).default({}),
  })
  .strict();
export type LayoutOverride = z.infer<typeof layoutOverrideSchema>;

export const dashboardLayoutSchema = z
  .object({
    baseColumns: z.literal(BASE_LAYOUT_COLUMNS),
    items: z.array(layoutItemSchema),
    /** Keyed by column count ("2" / "4"); the base count is never overridden. */
    overrides: z
      .partialRecord(
        z.enum(
          LAYOUT_COLUMN_COUNTS.filter(
            (count) => count !== BASE_LAYOUT_COLUMNS,
          ).map(String) as [string, ...string[]],
        ),
        layoutOverrideSchema,
      )
      .default({}),
  })
  .strict();
export type DashboardLayout = z.infer<typeof dashboardLayoutSchema>;
export interface LayoutItem {
  readonly cardId: string;
  readonly size: CardSize;
}

export const dashboardConfigSchema = z
  .object({
    defaults: dashboardDefaultsSchema,
    cards: z.array(cardSchema).max(DASHBOARD_LIMITS.cards),
    layout: dashboardLayoutSchema,
  })
  .strict()
  .superRefine((config, ctx) => {
    const cardIds = new Set<string>();
    const bindingIds = new Set<string>();
    for (const card of config.cards) {
      if (cardIds.has(card.id))
        ctx.addIssue({
          code: "custom",
          message: `duplicate card id ${card.id}`,
        });
      cardIds.add(card.id);
      for (const slot of Object.values(card.slots)) {
        for (const binding of slot.bindings) {
          if (bindingIds.has(binding.id))
            ctx.addIssue({
              code: "custom",
              message: `duplicate binding id ${binding.id}`,
            });
          bindingIds.add(binding.id);
        }
      }
    }
    const placed = new Set<string>();
    for (const item of config.layout.items) {
      if (!cardIds.has(item.cardId))
        ctx.addIssue({
          code: "custom",
          message: `layout references unknown card ${item.cardId}`,
        });
      if (placed.has(item.cardId))
        ctx.addIssue({
          code: "custom",
          message: `card ${item.cardId} is placed twice`,
        });
      placed.add(item.cardId);
    }
    for (const cardId of cardIds) {
      if (!placed.has(cardId))
        ctx.addIssue({
          code: "custom",
          message: `card ${cardId} is missing from the layout`,
        });
    }
  });
export type DashboardConfig = z.infer<typeof dashboardConfigSchema>;

export function emptyDashboardConfig(): DashboardConfig {
  return dashboardConfigSchema.parse({
    defaults: {},
    cards: [],
    layout: { baseColumns: BASE_LAYOUT_COLUMNS, items: [] },
  });
}

export type DashboardConfigParseResult =
  | { readonly ok: true; readonly config: DashboardConfig }
  | {
      readonly ok: false;
      readonly reason: "too_large" | "invalid";
      readonly issues: readonly string[];
    };

/** Validates stored or submitted JSON, including the UTF-8 byte budget. */
export function parseDashboardConfig(json: string): DashboardConfigParseResult {
  if (new TextEncoder().encode(json).byteLength > DASHBOARD_LIMITS.configBytes)
    return { ok: false, reason: "too_large", issues: [] };
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return { ok: false, reason: "invalid", issues: ["invalid JSON"] };
  }
  const parsed = dashboardConfigSchema.safeParse(value);
  return parsed.success
    ? { ok: true, config: parsed.data }
    : {
        ok: false,
        reason: "invalid",
        issues: parsed.error.issues.map(
          (issue) => `${issue.path.join(".") || "config"}: ${issue.message}`,
        ),
      };
}
