import { systemEventRegistry } from "@insightflare/sdk-core/registry";

import { UNIT_DIMENSION } from "@/lib/analytics/dataset";
import {
  type DataSource,
  dataSourceSchema,
} from "@/lib/custom-dashboards/contract/config";
import {
  type DashboardConfigV2,
  dashboardConfigV2Schema,
} from "@/lib/custom-dashboards/contract/config-v2";
import {
  BASE_LAYOUT_COLUMNS,
  type CardSize,
} from "@/lib/custom-dashboards/contract/sizes";
import {
  eventTargetFromKey,
  parseEventKey,
} from "@/lib/edge/analytics/contract/event-identity";
import type { CanonicalEventField } from "@/lib/edge/analytics/contract/operation-results";
import {
  type EventFieldRef,
  EventFieldRefSchema,
  EventTargetInputSchema,
} from "@/lib/edge/analytics/contract/operations/events";

import { getCardPreset } from "./cards";
import { checkPresetValues, instantiateCardPreset } from "./instantiate";
import {
  countOf,
  eventTime,
  explore,
  percentile,
  ratio,
  reduce,
} from "./recipes";
import { samplePresetAnswers } from "./sample";
import type {
  CardPresetDefinition,
  CardPresetIssue,
  CardPresetParam,
  CardPresetValues,
  CardRecipe,
} from "./types";

export const ANALYSIS_PRESET_LIMITS = {
  eventTargets: 4,
  fieldsPerEvent: 40,
  cards: 12,
} as const;

const site = (siteId: string) => ({ type: "site" as const, siteId });
type SiteSource = Extract<DataSource, { type: "site" }>;
type Property = Extract<EventFieldRef, { kind: "property" }>;
type NumericProperty = Property & { readonly valueType: "number" };
type FieldCatalogEntry = Pick<
  CanonicalEventField,
  "path" | "valueType" | "events"
> & {
  readonly distinctValues?: number;
};

export interface AnalysisPresetInput {
  readonly siteId: string;
  readonly eventKeys: readonly string[];
  readonly values?: CardPresetValues;
}

export interface AnalysisGenerationInput {
  readonly siteId: string;
  readonly eventKeys: readonly string[];
  /** A bounded catalog for each selected event, loaded by the caller. */
  readonly fieldsByEvent?: Readonly<
    Record<string, readonly FieldCatalogEntry[]>
  >;
}

export interface AnalysisPresetNames {
  readonly title?: (cardId: string, fallback: string) => string;
}

export interface AnalysisOmittedField {
  readonly eventKey: string;
  readonly path: string;
  readonly reason:
    | "invalid_path"
    | "privacy"
    | "mixed_type"
    | "unsupported_type"
    | "missing_currency"
    | "budget";
}

export type AnalysisPresetIssue =
  | CardPresetIssue
  | {
      readonly code:
        "unknown_preset" | "invalid_site" | "invalid_event_targets";
      readonly param?: never;
    };

export type AnalysisPresetResult =
  | {
      readonly ok: true;
      readonly config: DashboardConfigV2;
      readonly omittedFields: readonly AnalysisOmittedField[];
    }
  | { readonly ok: false; readonly issues: readonly AnalysisPresetIssue[] };

export type AnalysisCard = {
  readonly id: string;
  readonly title: string;
} & (
  | { readonly recipe: CardRecipe; readonly size: CardSize }
  | { readonly presetId: string; readonly values: CardPresetValues }
);

type AnalysisPresetCategory =
  "events" | "operations" | "engagement" | "conversion";
export interface AnalysisPresetDefinition {
  readonly id: string;
  readonly version: number;
  readonly category: AnalysisPresetCategory;
  readonly title: string;
  readonly description: string;
  readonly events: { readonly min: number; readonly max: number };
  readonly params: readonly CardPresetParam[];
}

interface RecipeInput {
  readonly source: SiteSource;
  readonly keys: readonly string[];
  readonly values: CardPresetValues;
}
type AnalysisPreset = AnalysisPresetDefinition & {
  readonly cards: (input: RecipeInput) => readonly AnalysisCard[];
};

function propertyParam(
  id: string,
  valueType: "string" | "number",
): CardPresetParam {
  return { id, kind: "property", source: "source", event: "event", valueType };
}

export function eventQuery(
  id: string,
  source: SiteSource,
  keys: readonly string[],
  selection: Omit<Parameters<typeof explore>[3], "event" | "eventTargets"> = {},
) {
  return explore(id, source, "event", { ...selection, eventTargets: keys });
}

const shownName = (key: string) => parseEventKey(key)?.name ?? key;

const eventKeyField = { kind: "event", field: "key" } as const;
const eventSourceField = { kind: "event", field: "source" } as const;
const eventCount = { value: countOf("event") };

export function breakdown(
  id: string,
  title: string,
  source: SiteSource,
  keys: readonly string[],
  field: EventFieldRef,
  measures: Parameters<typeof explore>[3]["measures"] = eventCount,
  dimension = "category",
): AnalysisCard {
  return {
    id,
    title,
    size: "fat",
    recipe: {
      chart: "category-bar",
      queries: [
        eventQuery("groups", source, keys, {
          dimensions: { [dimension]: field },
          measures,
          top: "value",
        }),
      ],
      bind: { category: [dimension], value: ["value"] },
      options: { orientation: "horizontal", displayLimit: 10 },
    },
  };
}

function overview({
  source,
  keys,
}: Pick<RecipeInput, "source" | "keys">): AnalysisCard[] {
  const multiple = keys.length > 1;
  return [
    {
      id: "activity",
      title: "Event activity",
      size: "fat",
      recipe: {
        chart: "metric-list",
        queries: [
          eventQuery("activity", source, keys, {
            measures: {
              events: countOf("event"),
              visitors: countOf("visitor"),
              sessions: countOf("session"),
              visits: countOf("visit"),
            },
          }),
        ],
        bind: { values: ["events", "visitors", "sessions", "visits"] },
      },
    },
    {
      id: "activity-over-time",
      title: multiple ? "Activity over time by event" : "Activity over time",
      size: "fat",
      recipe: {
        chart: "time-bar",
        queries: [
          eventQuery("trend", source, keys, {
            dimensions: {
              time: eventTime,
              ...(multiple ? { series: eventKeyField } : {}),
            },
            measures: eventCount,
            interval: "day",
          }),
        ],
        bind: {
          time: ["time"],
          value: ["value"],
          ...(multiple ? { series: ["series"] } : {}),
        },
      },
    },
    ...(multiple
      ? [
          breakdown(
            "by-event",
            "Occurrences by event",
            source,
            keys,
            eventKeyField,
          ),
        ]
      : []),
    breakdown(
      "by-source",
      "Occurrences by collection source",
      source,
      keys,
      eventSourceField,
    ),
    breakdown("by-page", "Occurrences by page", source, keys, {
      kind: "visit",
      field: "pathname",
    }),
    breakdown("by-device", "Occurrences by device", source, keys, {
      kind: "visit",
      field: "deviceType",
    }),
    breakdown("by-country", "Occurrences by country", source, keys, {
      kind: "visit",
      field: "country",
    }),
  ];
}

export function propertyField<T extends Property["valueType"]>(
  path: string,
  valueType: T,
) {
  return { kind: "property" as const, path, valueType };
}

export function numericCards(
  source: SiteSource,
  key: string,
  field: NumericProperty,
  title: string,
): AnalysisCard[] {
  return [
    {
      id: "numeric-summary",
      title: `${title} · Numeric statistics`,
      size: "fat",
      recipe: {
        chart: "metric-list",
        queries: [
          eventQuery("statistics", source, [key], {
            measures: {
              present: reduce("count_present", field),
              average: reduce("avg", field),
            },
            statistics: {
              median: { operation: "median", field },
              p90: percentile(field, 0.9),
            },
          }),
        ],
        bind: { values: ["present", "average", "median", "p90"] },
      },
    },
    {
      id: "numeric-distribution",
      title: `${title} · Distribution`,
      size: "fat",
      recipe: {
        chart: "histogram",
        queries: [
          eventQuery("histogram", source, [key], {
            statistics: { range: { operation: "histogram", field, bins: 12 } },
          }),
        ],
        bind: { bin: ["range_bin"], frequency: ["range_frequency"] },
      },
    },
  ];
}

function propertyCoverageRate(
  id: string,
  title: string,
  source: SiteSource,
  key: string,
  numerator: string,
  denominator: string,
): AnalysisCard {
  const count = (name: string, filterDsl: string) =>
    eventQuery(name, source, [key], {
      context: { filterDsl },
      measures: eventCount,
    });
  return {
    id,
    title,
    size: "cube",
    recipe: {
      chart: "metric",
      queries: [count("matched", numerator), count("known", denominator)],
      transforms: [ratio("share", "matched", "known")],
      bind: { value: ["value"] },
      options: { trend: "off" },
      styles: [{ field: "value", style: { format: "percent", decimals: 1 } }],
    },
  };
}

function categorizedPreset(
  id: string,
  title: string,
  description: string,
  category: AnalysisPresetCategory,
  param: string,
  cardTitle: string,
): AnalysisPreset {
  return {
    id,
    version: 1,
    title,
    description,
    category,
    events: { min: 1, max: 1 },
    params: [propertyParam(param, "string")],
    cards: (input) => [
      ...overview(input),
      breakdown(
        "mapped-category",
        cardTitle,
        input.source,
        input.keys,
        propertyField(String(input.values[param]), "string"),
      ),
    ],
  };
}

const PRESETS: readonly AnalysisPreset[] = [
  {
    id: "event-overview",
    version: 1,
    category: "events",
    title: "Event overview",
    description: "Follow one event and the visits associated with it.",
    events: { min: 1, max: 1 },
    params: [],
    cards: overview,
  },
  {
    id: "event-comparison",
    version: 1,
    category: "events",
    title: "Compare events",
    description: "Compare event identities and activity trends.",
    events: { min: 2, max: ANALYSIS_PRESET_LIMITS.eventTargets },
    params: [],
    cards: overview,
  },
  {
    id: "numeric-property",
    version: 1,
    category: "events",
    title: "Numeric property",
    description:
      "Explore the distribution and percentiles of a measured property in its recorded unit.",
    events: { min: 1, max: 1 },
    params: [propertyParam("property", "number")],
    cards: (input) => [
      ...overview(input),
      ...numericCards(
        input.source,
        input.keys[0]!,
        propertyField(String(input.values.property), "number"),
        String(input.values.property),
      ),
    ],
  },
  categorizedPreset(
    "api-usage",
    "API usage",
    "Map an API request event and its endpoint group.",
    "operations",
    "endpoint",
    "Requests by endpoint group",
  ),
  categorizedPreset(
    "ai-usage",
    "AI usage",
    "Map an AI usage event and its recorded model.",
    "operations",
    "model",
    "Activity by model",
  ),
  categorizedPreset(
    "feature-adoption",
    "Feature adoption",
    "Map a feature-use event and its feature key.",
    "engagement",
    "feature",
    "Occurrences by feature",
  ),
  categorizedPreset(
    "content-engagement",
    "Content interaction",
    "Map a content interaction event and its content key.",
    "engagement",
    "content",
    "Interactions by content",
  ),
  {
    id: "business-conversion",
    version: 1,
    category: "conversion",
    title: "Business conversion",
    description:
      "Use an existing project goal and funnel for conversion and progression.",
    events: { min: 0, max: 0 },
    params: [
      { id: "goal", kind: "goal", source: "source" },
      { id: "funnel", kind: "funnel", source: "source" },
    ],
    cards: ({ values }) => [
      {
        id: "goal-rate",
        title: "Goal conversion rate",
        presetId: "goal-rate",
        values,
      },
      {
        id: "conversion-funnel",
        title: "Conversion funnel",
        presetId: "conversion-funnel",
        values,
      },
    ],
  },
  {
    id: "site-search",
    version: 1,
    category: "engagement",
    title: "Site search",
    description:
      "Map a search event and result count. The empty-result rate uses searches that reported a count.",
    events: { min: 1, max: 1 },
    params: [propertyParam("resultCount", "number")],
    cards: (input) => {
      const target = payload(String(input.values.resultCount));
      return [
        ...overview(input),
        propertyCoverageRate(
          "empty-result-rate",
          "Empty-result rate among reported searches",
          input.source,
          input.keys[0]!,
          `${target} eq 0`,
          `${target} gte 0`,
        ),
      ];
    },
  },
  {
    id: "ecommerce-activity",
    version: 1,
    category: "conversion",
    title: "Ecommerce activity",
    description: "Compare selected commerce interactions as activity counts.",
    events: { min: 1, max: ANALYSIS_PRESET_LIMITS.eventTargets },
    params: [],
    cards: overview,
  },
];

export const ANALYSIS_PRESETS: readonly AnalysisPresetDefinition[] =
  PRESETS.map(({ cards: _cards, ...preset }) => preset);

export function validTargets(
  keys: readonly string[],
  min: number,
  max: number,
) {
  return (
    keys.length >= min &&
    keys.length <= max &&
    new Set(keys).size === keys.length &&
    keys.every(
      (key) =>
        key.length <= 255 &&
        EventTargetInputSchema.safeParse(eventTargetFromKey(key)).success,
    )
  );
}

export function assembleAnalysis(
  source: SiteSource,
  specs: readonly AnalysisCard[],
  names: AnalysisPresetNames | undefined,
  omittedFields: readonly AnalysisOmittedField[] = [],
): AnalysisPresetResult {
  const cards = [];
  const issues: AnalysisPresetIssue[] = [];
  for (const [index, spec] of specs.entries()) {
    let preset: CardPresetDefinition | undefined;
    if ("presetId" in spec) preset = getCardPreset(spec.presetId);
    else
      preset = {
        id: spec.id,
        category: "events",
        version: 1,
        size: spec.size,
        chart: spec.recipe.chart,
        params: [],
        build: () => spec.recipe,
      };
    if (!preset) {
      issues.push({ code: "invalid_card", detail: spec.id });
      continue;
    }
    const values = "values" in spec ? spec.values : {};
    const title = names?.title?.(spec.id, spec.title) ?? spec.title;
    const built = instantiateCardPreset(
      preset,
      { ...values, source },
      {
        title,
        cardId: `${spec.id}-${index + 1}`,
      },
    );
    if (!built.ok) issues.push(...built.issues);
    else cards.push(built);
  }
  if (issues.length) return { ok: false, issues };
  const config = dashboardConfigV2Schema.safeParse({
    version: 2,
    defaults: {},
    cards: cards.map(({ card }) => card),
    layout: {
      baseColumns: BASE_LAYOUT_COLUMNS,
      items: cards.map(({ card, size }) => ({ cardId: card.id, size })),
    },
  });
  return config.success
    ? { ok: true, config: config.data, omittedFields }
    : {
        ok: false,
        issues: [
          { code: "invalid_card", detail: config.error.issues[0]?.message },
        ],
      };
}

const byCodePoint = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function invalid(
  code: "unknown_preset" | "invalid_site" | "invalid_event_targets",
): AnalysisPresetResult {
  return { ok: false, issues: [{ code }] };
}

export function validSite(source: SiteSource) {
  return (
    !source.siteId.startsWith("public:") &&
    dataSourceSchema.safeParse(source).success
  );
}

export function riskyNumericPath(path: string) {
  const words = path
    .replace(/([a-z])([A-Z])/g, "$1/$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/);
  return words.some((word) =>
    [
      "id",
      "uuid",
      "guid",
      "key",
      "currency",
      "price",
      "amount",
      "minor",
      "revenue",
      "timestamp",
    ].includes(word),
  );
}

export function instantiateAnalysisPreset(
  id: string,
  { siteId, eventKeys, values = {} }: AnalysisPresetInput,
  names?: AnalysisPresetNames,
): AnalysisPresetResult {
  const preset = PRESETS.find((entry) => entry.id === id);
  if (!preset) return invalid("unknown_preset");
  const source = site(siteId);
  if (!validSite(source)) return invalid("invalid_site");
  if (!validTargets(eventKeys, preset.events.min, preset.events.max))
    return invalid("invalid_event_targets");
  const issues = checkPresetValues(preset, values);
  for (const param of preset.params) {
    if (
      param.kind !== "property" ||
      issues.some(({ param: key }) => key === param.id)
    )
      continue;
    const path = String(values[param.id]);
    if (
      !validPropertyPath(path, param.valueType) ||
      (param.valueType === "number" && riskyNumericPath(path))
    ) {
      issues.push({ code: "invalid_value", param: param.id });
    }
  }
  if (issues.length) return { ok: false, issues };
  return assembleAnalysis(
    source,
    preset.cards({ source, keys: [...eventKeys].sort(byCodePoint), values }),
    names,
  );
}

export function sampleAnalysisPreset(
  id: string,
  names?: AnalysisPresetNames,
): AnalysisPresetResult {
  const preset = PRESETS.find((entry) => entry.id === id);
  if (!preset) return invalid("unknown_preset");
  const eventKeys = ["custom:example-event", "custom:another-event"].slice(
    0,
    preset.events.min,
  );
  return instantiateAnalysisPreset(
    id,
    {
      siteId: "example.com",
      eventKeys,
      values: samplePresetAnswers(preset),
    },
    names,
  );
}

export function validPropertyPath(
  path: string,
  valueType: Property["valueType"],
) {
  return (
    EventFieldRefSchema.safeParse(propertyField(path, valueType)).success &&
    !path
      .split("/")
      .slice(1)
      .some(
        (segment) =>
          !segment ||
          Array.from(segment).some((char) => {
            const code = char.charCodeAt(0);
            return code < 32 || code === 127;
          }),
      )
  );
}

function fieldName(path: string) {
  return path
    .slice(1)
    .split("/")
    .map((part) => part.replaceAll("~1", "/").replaceAll("~0", "~"))
    .join(" / ");
}

export function payload(path: string) {
  return `event.payload(${JSON.stringify(path)})`;
}

export function classifiedField(key: string, path: string) {
  const target = eventTargetFromKey(key);
  const official =
    typeof target === "object" && target !== null
      ? systemEventRegistry.get(target.name)
      : null;
  const field = fieldName(path);
  const words = field
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/);
  const privacy =
    official?.fields && Object.hasOwn(official.fields, field)
      ? official.fields[field]
      : undefined;
  const sensitive =
    privacy === "userInput" ||
    privacy === "pageText" ||
    (official !== null && !privacy) ||
    words.some((word) =>
      [
        "email",
        "phone",
        "ip",
        "token",
        "secret",
        "password",
        "address",
        "username",
        "query",
        "url",
      ].includes(word),
    );
  return {
    privacy,
    sensitive,
    identifier:
      privacy === "identifier" ||
      words.some((word) => ["id", "uuid", "guid", "key"].includes(word)),
    categorical:
      privacy === "fact" ||
      words.some((word) =>
        [
          "category",
          "kind",
          "method",
          "mode",
          "outcome",
          "plan",
          "platform",
          "status",
          "tier",
          "type",
        ].includes(word),
      ),
  };
}

export function distinctCard(
  source: SiteSource,
  key: string,
  field: Property,
  title: string,
): AnalysisCard {
  return {
    id: "distinct-property",
    title: `${title} · Distinct values`,
    size: "cube",
    recipe: {
      chart: "metric",
      queries: [
        eventQuery("distinct", source, [key], {
          measures: { value: reduce("count_distinct", field) },
        }),
      ],
      bind: { value: ["value"] },
      options: { trend: "off" },
    },
  };
}

function suggestField(
  source: SiteSource,
  key: string,
  entry: FieldCatalogEntry,
  multiple: boolean,
): AnalysisCard[] | AnalysisOmittedField["reason"] {
  const { path, valueType, distinctValues } = entry;
  if (
    valueType !== "string" &&
    valueType !== "number" &&
    valueType !== "boolean"
  )
    return "unsupported_type";
  if (!validPropertyPath(path, valueType)) return "invalid_path";
  const { privacy, sensitive, identifier, categorical } = classifiedField(
    key,
    path,
  );
  if (sensitive) return "privacy";
  if (privacy && privacy !== "fact" && valueType !== "string")
    return "mixed_type";
  const title = `${multiple ? `${shownName(key)} · ` : ""}${fieldName(path)}`;
  const property = propertyField(path, valueType);
  if (
    identifier ||
    (distinctValues !== undefined && distinctValues > 40) ||
    (valueType === "string" && distinctValues === undefined && !categorical)
  )
    return [distinctCard(source, key, property, title)];
  if (valueType === "number")
    return riskyNumericPath(path)
      ? "unsupported_type"
      : numericCards(source, key, propertyField(path, "number"), title);
  if (valueType === "boolean") {
    const target = payload(path);
    return [
      propertyCoverageRate(
        "boolean-rate",
        `${title} · True among boolean values`,
        source,
        key,
        `${target} eq true`,
        `(${target} eq true OR ${target} eq false)`,
      ),
    ];
  }
  const ranking = breakdown("string-values", title, source, [key], property);
  // For a catalog without a cardinality estimate, typed groups are limited by
  // the provider budget and the chart presents the leading categories only.
  return [ranking];
}

const MONEY_WORDS = [
  "amount",
  "discount",
  "price",
  "revenue",
  "shipping",
  "tax",
  "total",
  "value",
];
const BUSINESS_WORDS = [
  ...MONEY_WORDS,
  "category",
  "channel",
  "count",
  "coupon",
  "currency",
  "duration",
  "method",
  "outcome",
  "plan",
  "provider",
  "quantity",
  "reason",
  "result",
  "status",
  "tier",
];
/** Where and on what an event happened; the overview already covers these. */
const CONTEXT_ROOTS = [
  "context",
  "device",
  "flags",
  "items",
  "page",
  "screen",
  "viewport",
];

function pathWords(path: string) {
  return path
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/);
}

/** Lower is suggested first. */
function fieldPriority(path: string) {
  const root = path.split("/")[1]?.toLowerCase() ?? "";
  const words = pathWords(path);
  if (
    CONTEXT_ROOTS.includes(root) ||
    words.includes("width") ||
    words.includes("height")
  )
    return 3;
  // After the amounts that may take it as their grouping.
  if (words.includes("currency")) return 2;
  return words.some((word) => BUSINESS_WORDS.includes(word)) ? 0 : 1;
}

const parentPath = (path: string) => path.slice(0, path.lastIndexOf("/"));

function moneyPath(path: string) {
  const words = pathWords(path.slice(path.lastIndexOf("/") + 1));
  return (
    !words.includes("minor") &&
    !words.includes("id") &&
    words.some((word) => MONEY_WORDS.includes(word))
  );
}

/** Amounts are only added up within one currency. */
export function currencyCard(
  source: SiteSource,
  key: string,
  field: NumericProperty,
  currency: string,
  title: string,
): AnalysisCard {
  return {
    id: "amount-by-currency",
    title: `${title} · Total by currency`,
    size: "fat",
    recipe: {
      chart: "category-bar",
      queries: [
        eventQuery("totals", source, [key], {
          dimensions: { [UNIT_DIMENSION]: propertyField(currency, "string") },
          measures: { value: reduce("sum", field) },
          top: "value",
        }),
      ],
      bind: { category: [UNIT_DIMENSION], value: ["value"] },
      options: { orientation: "horizontal", displayLimit: 10 },
    },
  };
}

/** Build cards without fetching or persisting data. A path that changes type
 * within an event is skipped. Between events, each property's cards keep
 * their own identity and field type. No event or field is selected by name. */
export function generateAnalysisFromEvents(
  { siteId, eventKeys, fieldsByEvent = {} }: AnalysisGenerationInput,
  names?: AnalysisPresetNames,
): AnalysisPresetResult {
  const source = site(siteId);
  if (!validSite(source)) return invalid("invalid_site");
  if (!validTargets(eventKeys, 1, ANALYSIS_PRESET_LIMITS.eventTargets))
    return invalid("invalid_event_targets");
  const keys = [...eventKeys].sort(byCodePoint);
  // Field cards come before the general breakdowns, which fill what is left.
  const general = new Set(["by-source", "by-device", "by-country"]);
  const summary = overview({ source, keys });
  const cards = summary.filter(({ id }) => !general.has(id));
  const omitted: AnalysisOmittedField[] = [];
  const candidates = keys.flatMap((eventKey) => {
    const byPath = new Map<string, FieldCatalogEntry[]>();
    const entries = Object.hasOwn(fieldsByEvent, eventKey)
      ? (fieldsByEvent[eventKey] ?? [])
      : [];
    for (const entry of entries.slice(
      0,
      ANALYSIS_PRESET_LIMITS.fieldsPerEvent,
    )) {
      if (entry.valueType === "null" || !(entry.events > 0)) continue;
      const typed = byPath.get(entry.path) ?? [];
      typed.push(entry);
      byPath.set(entry.path, typed);
    }
    return [...byPath].flatMap(([path, entries]) => {
      if (new Set(entries.map(({ valueType }) => valueType)).size > 1) {
        omitted.push({ eventKey, path, reason: "mixed_type" });
        return [];
      }
      const entry = entries.reduce((best, current) => ({
        ...best,
        events: Math.max(best.events, current.events),
        distinctValues:
          best.distinctValues === undefined
            ? current.distinctValues
            : Math.max(best.distinctValues, current.distinctValues ?? 0),
      }));
      const { privacy } = classifiedField(eventKey, path);
      return [{ eventKey, entry, schemaBacked: privacy !== undefined }];
    });
  });
  // The `currency` property beside an amount, per event.
  const currencies = new Set(
    candidates
      .filter(
        ({ entry }) =>
          entry.valueType === "string" && entry.path.endsWith("/currency"),
      )
      .map(({ eventKey, entry }) => `${eventKey} ${entry.path}`),
  );
  const currencyOf = (eventKey: string, path: string) => {
    const currency = `${parentPath(path)}/currency`;
    return currencies.has(`${eventKey} ${currency}`) ? currency : null;
  };
  const used = new Set<string>();
  candidates.sort(
    (a, b) =>
      Number(b.schemaBacked) - Number(a.schemaBacked) ||
      fieldPriority(a.entry.path) - fieldPriority(b.entry.path) ||
      b.entry.events - a.entry.events ||
      byCodePoint(a.eventKey, b.eventKey) ||
      byCodePoint(a.entry.path, b.entry.path),
  );
  for (const { eventKey, entry } of candidates) {
    const { path, valueType } = entry;
    if (used.has(`${eventKey} ${path}`)) continue;
    let suggested = suggestField(source, eventKey, entry, keys.length > 1);
    if (
      valueType === "number" &&
      moneyPath(path) &&
      validPropertyPath(path, valueType) &&
      !classifiedField(eventKey, path).sensitive
    ) {
      const currency = currencyOf(eventKey, path);
      if (currency) {
        const title = `${keys.length > 1 ? `${shownName(eventKey)} · ` : ""}${fieldName(path)}`;
        suggested = [
          currencyCard(
            source,
            eventKey,
            propertyField(path, "number"),
            currency,
            title,
          ),
        ];
        used.add(`${eventKey} ${currency}`);
      } else if (riskyNumericPath(path)) suggested = "missing_currency";
    }
    const reason =
      typeof suggested === "string"
        ? suggested
        : cards.length + suggested.length > ANALYSIS_PRESET_LIMITS.cards
          ? "budget"
          : null;
    if (reason) omitted.push({ eventKey, path: entry.path, reason });
    else if (typeof suggested !== "string") cards.push(...suggested);
  }
  cards.push(
    ...summary
      .filter(({ id }) => general.has(id))
      .slice(0, ANALYSIS_PRESET_LIMITS.cards - cards.length),
  );
  omitted.sort(
    (a, b) =>
      byCodePoint(a.eventKey, b.eventKey) || byCodePoint(a.path, b.path),
  );
  return assembleAnalysis(source, cards, names, omitted);
}
