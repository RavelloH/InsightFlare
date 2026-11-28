import {
  CALCULATED_DEFINITION_ID,
  calculatedParamsSchema,
} from "@/lib/custom-dashboards/calc/formula";

import type {
  DashboardCard,
  DashboardConfig,
  DataShape,
  VisualizationType,
} from "./config";
import type { CardSize } from "./sizes";

export interface SlotDefinition {
  /** Stable slot id; repeatable slots use `${id}-${n}` keys. */
  readonly id: string;
  readonly shapes: readonly DataShape[];
  /** Bindings required in each slot instance. */
  readonly minBindings: number;
  readonly maxBindings: number;
  /** metric-list: independent slots, each locking its own type. */
  readonly repeatable?: { readonly min: number; readonly max: number };
}

export interface VisualizationDefinition {
  readonly type: VisualizationType;
  readonly slots: readonly SlotDefinition[];
  readonly sizes: readonly CardSize[];
  readonly defaultSize: CardSize;
  /** A: first delivery; B: same release, after A. */
  readonly phase: "A" | "B";
}

const slot = (
  id: string,
  shapes: readonly DataShape[],
  maxBindings = 1,
): SlotDefinition => ({ id, shapes, minBindings: 1, maxBindings });

export const VISUALIZATIONS: Readonly<
  Record<VisualizationType, VisualizationDefinition>
> = {
  metric: {
    type: "metric",
    slots: [slot("value", ["scalar"])],
    sizes: ["cube", "fat", "bigCube"],
    defaultSize: "cube",
    phase: "A",
  },
  "metric-list": {
    type: "metric-list",
    slots: [{ ...slot("metric", ["scalar"]), repeatable: { min: 1, max: 6 } }],
    sizes: ["fat", "tall", "bigCube"],
    defaultSize: "fat",
    phase: "A",
  },
  "time-series": {
    type: "time-series",
    slots: [slot("series", ["time-series"], 8)],
    sizes: ["fat", "bigCube"],
    defaultSize: "fat",
    phase: "A",
  },
  "category-bar": {
    type: "category-bar",
    slots: [slot("series", ["category-series"], 4)],
    sizes: ["fat", "tall", "bigCube"],
    defaultSize: "fat",
    phase: "A",
  },
  ranking: {
    type: "ranking",
    slots: [slot("items", ["category-series"])],
    sizes: ["cube", "fat", "tall", "bigCube"],
    defaultSize: "tall",
    phase: "A",
  },
  donut: {
    type: "donut",
    slots: [slot("distribution", ["category-series"])],
    sizes: ["cube", "fat", "bigCube"],
    defaultSize: "cube",
    phase: "A",
  },
  "ratio-bar": {
    type: "ratio-bar",
    slots: [slot("distribution", ["category-series"])],
    sizes: ["cube", "fat", "tall", "bigCube"],
    defaultSize: "fat",
    phase: "A",
  },
  table: {
    type: "table",
    slots: [slot("data", ["table", "category-series"])],
    sizes: ["fat", "tall", "bigCube"],
    defaultSize: "bigCube",
    phase: "A",
  },
  funnel: {
    type: "funnel",
    slots: [slot("steps", ["ordered-steps"])],
    sizes: ["fat", "bigCube"],
    defaultSize: "bigCube",
    phase: "A",
  },
  "geo-map": {
    type: "geo-map",
    slots: [slot("geo", ["geo-series"])],
    sizes: ["fat", "bigCube"],
    defaultSize: "bigCube",
    phase: "B",
  },
  heatmap: {
    type: "heatmap",
    slots: [slot("cells", ["matrix"])],
    sizes: ["fat", "bigCube"],
    defaultSize: "bigCube",
    phase: "B",
  },
  retention: {
    type: "retention",
    slots: [slot("cohorts", ["cohort-matrix"])],
    sizes: ["bigCube"],
    defaultSize: "bigCube",
    phase: "B",
  },
  radar: {
    type: "radar",
    slots: [slot("axes", ["category-series"])],
    sizes: ["cube", "bigCube"],
    defaultSize: "bigCube",
    phase: "B",
  },
  text: {
    type: "text",
    slots: [],
    sizes: ["cube", "fat", "tall", "bigCube"],
    defaultSize: "fat",
    phase: "A",
  },
};

export type CardIssue =
  | { readonly kind: "missing-slot"; readonly slotId: string }
  | { readonly kind: "too-many-bindings"; readonly slotId: string }
  | { readonly kind: "unsupported-shape"; readonly slotId: string }
  | { readonly kind: "unknown-slot"; readonly slotId: string }
  | { readonly kind: "repeat-count"; readonly slotId: string }
  | { readonly kind: "invalid-calculation"; readonly slotId: string }
  | { readonly kind: "incompatible-ranges"; readonly slotId: string };

/**
 * Structural completeness of one card against its visualization. Runtime
 * failures (permissions, removed sites) are not issues: saved dashboards
 * keep stale bindings so other cards stay editable.
 */
export function cardIssues(card: DashboardCard): CardIssue[] {
  const definition = VISUALIZATIONS[card.visualization.type];
  const issues: CardIssue[] = [];
  const known = new Set<string>();
  for (const slotDefinition of definition.slots) {
    const keys = slotDefinition.repeatable
      ? Object.keys(card.slots).filter((key) =>
          key.startsWith(`${slotDefinition.id}-`),
        )
      : [slotDefinition.id];
    if (slotDefinition.repeatable) {
      const { min, max } = slotDefinition.repeatable;
      if (keys.length < min || keys.length > max)
        issues.push({ kind: "repeat-count", slotId: slotDefinition.id });
    }
    for (const key of keys) {
      known.add(key);
      const value = card.slots[key];
      if (!value?.type || value.bindings.length < slotDefinition.minBindings) {
        issues.push({ kind: "missing-slot", slotId: key });
        continue;
      }
      if (value.bindings.length > slotDefinition.maxBindings)
        issues.push({ kind: "too-many-bindings", slotId: key });
      if (!slotDefinition.shapes.includes(value.type.shape))
        issues.push({ kind: "unsupported-shape", slotId: key });
      if (
        value.type.shape === "time-series" &&
        new Set(
          value.bindings.map((binding) => {
            const range = binding.context.range;
            return range?.preset === "custom"
              ? `custom:${range.from}:${range.to}`
              : (range?.preset ?? "inherit");
          }),
        ).size > 1
      )
        issues.push({ kind: "incompatible-ranges", slotId: key });
      if (
        value.type.definitionId === CALCULATED_DEFINITION_ID &&
        !calculatedParamsSchema.safeParse(value.type.semanticParams).success
      )
        issues.push({ kind: "invalid-calculation", slotId: key });
    }
  }
  for (const key of Object.keys(card.slots))
    if (!known.has(key)) issues.push({ kind: "unknown-slot", slotId: key });
  return issues;
}

export function incompleteCardIds(config: DashboardConfig): string[] {
  return config.cards
    .filter((card) => cardIssues(card).length > 0)
    .map((card) => card.id);
}

/** Layout sizes must be ones the card's visualization registers. */
export function unsupportedSizeCardIds(config: DashboardConfig): string[] {
  const types = new Map(
    config.cards.map((card) => [card.id, card.visualization.type]),
  );
  const invalid = new Set<string>();
  const check = (cardId: string, size: CardSize) => {
    const type = types.get(cardId);
    if (type && !VISUALIZATIONS[type].sizes.includes(size)) invalid.add(cardId);
  };
  for (const item of config.layout.items) check(item.cardId, item.size);
  for (const override of Object.values(config.layout.overrides))
    for (const [cardId, size] of Object.entries(override?.sizes ?? {}))
      check(cardId, size);
  return [...invalid];
}
