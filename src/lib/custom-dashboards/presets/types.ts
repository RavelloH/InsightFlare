import type { DataSource } from "@/lib/custom-dashboards/contract/config";
import type { DashboardCardV2 } from "@/lib/custom-dashboards/contract/config-v2";
import type { CardSize } from "@/lib/custom-dashboards/contract/sizes";
import type { PresetId } from "@/lib/custom-dashboards/contract/visualization-v2";

/**
 * Card presets: business scenarios that build an ordinary card once.
 *
 * Three kinds of id stay apart. A chart type (`PresetId`) is a way to draw.
 * A card preset id names a scenario, and a dashboard preset id a set of
 * them; both carry a version, which only records what a later release
 * changed. A built card keeps none of them: it is a plain configuration that
 * later versions never touch.
 */
export const CARD_PRESET_CATEGORIES = [
  "overview",
  "acquisition",
  "content",
  "audience",
  "events",
  "performance",
  "sites",
  "advanced",
] as const;
export type CardPresetCategory = (typeof CARD_PRESET_CATEGORIES)[number];

export type SourceKind = DataSource["type"];

/** The vocabulary that names a choice's values. */
export type ChoiceVocabulary =
  "definition" | "dimension" | "field" | "interval" | "stat";

/**
 * One question the user answers before a preset builds its card. Resources
 * (events, properties, goals, funnels) belong to a site, so they name the
 * source parameter they are listed from.
 */
export type CardPresetParam =
  | {
      readonly id: string;
      readonly kind: "source";
      readonly accepts: readonly SourceKind[];
    }
  | {
      readonly id: string;
      readonly kind: "choice";
      readonly vocabulary: ChoiceVocabulary;
      readonly values: readonly string[];
      readonly initial: string;
      /** The values a kind of source can answer, when not all of them. */
      readonly valuesFor?: Partial<Record<SourceKind, readonly string[]>>;
    }
  | {
      readonly id: string;
      readonly kind: "number";
      readonly min: number;
      readonly max: number;
      /** Left out when only the user can know a sensible one. */
      readonly initial?: number;
      /** Typed as a percentage, stored as a ratio. */
      readonly percent?: true;
    }
  | {
      readonly id: string;
      readonly kind: "event" | "goal" | "funnel";
      readonly source: string;
    }
  | {
      readonly id: string;
      readonly kind: "property";
      readonly event: string;
      readonly source: string;
      readonly valueType: "number" | "string";
    };

export type CardPresetValue = DataSource | string | number;
export type CardPresetValues = Readonly<
  Record<string, CardPresetValue | undefined>
>;

/** A field of the card's last step, or `[dataset, field]` for another. */
export type RecipeField = string | readonly [dataset: string, field: string];

type PresetVisual = Extract<
  DashboardCardV2["visualization"],
  { mode: "preset" }
>;

/**
 * A card before it has ids of its own. Dataset ids are readable names local
 * to the recipe; instantiation replaces every one.
 */
export interface CardRecipe {
  readonly chart: PresetId;
  readonly queries: readonly Readonly<Record<string, unknown>>[];
  readonly transforms?: readonly Readonly<Record<string, unknown>>[];
  readonly bind: Readonly<Record<string, readonly RecipeField[]>>;
  readonly options?: PresetVisual["options"];
  readonly styles?: readonly {
    readonly field: RecipeField;
    readonly style: PresetVisual["overrides"][number]["style"];
  }[];
  /**
   * The data names the card, in each reader's language. Otherwise the
   * preset's own name is saved as the title.
   */
  readonly titledByData?: true;
}

/** Validated answers, read by the kind of the parameter. */
export interface RecipeContext {
  readonly source: (id?: string) => DataSource;
  readonly text: (id: string) => string;
  readonly number: (id: string) => number;
  /** What a source is called, for series that only differ by it. */
  readonly name: (id?: string) => string;
  readonly title: string;
}

export interface CardPresetDefinition {
  readonly id: string;
  readonly version: number;
  readonly category: CardPresetCategory;
  /** Shown first, before any category is chosen. */
  readonly featured?: true;
  readonly chart: PresetId;
  readonly size: CardSize;
  readonly params: readonly CardPresetParam[];
  readonly build: (context: RecipeContext) => CardRecipe;
}

export type CardPresetIssueCode =
  "required" | "unsupported_source" | "invalid_value" | "invalid_card";
export interface CardPresetIssue {
  readonly code: CardPresetIssueCode;
  /** The parameter to fix; absent when the built card itself is refused. */
  readonly param?: string;
  readonly detail?: string;
}

export type CardPresetResult =
  | {
      readonly ok: true;
      readonly card: DashboardCardV2;
      readonly size: CardSize;
    }
  | { readonly ok: false; readonly issues: readonly CardPresetIssue[] };
