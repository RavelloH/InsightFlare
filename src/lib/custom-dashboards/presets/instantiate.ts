import {
  type DataSource,
  dataSourceSchema,
} from "@/lib/custom-dashboards/contract/config";
import {
  CANVAS_CONFIG_LIMITS,
  type DashboardCardV2,
  dashboardCardV2Schema,
} from "@/lib/custom-dashboards/contract/config-v2";
import type { CardSize } from "@/lib/custom-dashboards/contract/sizes";
import { compileCanvasVisualization } from "@/lib/custom-dashboards/contract/visualization-v2";
import { newEditorId } from "@/lib/custom-dashboards/editor/draft";
import {
  canvasSchemaResolvers,
  inferCanvasCardSchema,
} from "@/lib/custom-dashboards/query/canvas-card-schema";
import { canvasQueryIssue } from "@/lib/custom-dashboards/query/canvas-query-issue";
import { parseEventKey } from "@/lib/edge/analytics/contract/event-identity";

import type {
  CardPresetDefinition,
  CardPresetIssue,
  CardPresetParam,
  CardPresetResult,
  CardPresetValue,
  CardPresetValues,
  CardRecipe,
  RecipeField,
} from "./types";

const isSource = (value: CardPresetValue | undefined): value is DataSource =>
  typeof value === "object";

/** What a choice offers for the source that has been picked. */
export function presetChoiceValues(
  param: Extract<CardPresetParam, { kind: "choice" }>,
  values: CardPresetValues,
): readonly string[] {
  const { source } = values;
  return (
    (isSource(source) ? param.valuesFor?.[source.type] : undefined) ??
    param.values
  );
}

/** Fills in what the preset itself can answer, and moves a choice the new
 * source cannot answer to one it can. Resources are never guessed. */
export function presetValuesWithDefaults(
  preset: Pick<CardPresetDefinition, "params">,
  values: CardPresetValues,
): CardPresetValues {
  const filled: Record<string, CardPresetValue | undefined> = { ...values };
  for (const param of preset.params) {
    const current = filled[param.id];
    if (param.kind === "number") filled[param.id] = current ?? param.initial;
    if (param.kind !== "choice") continue;
    // An answer the preset never offers is an error to report, not to fix.
    if (current !== undefined && !param.values.includes(String(current)))
      continue;
    const offered = presetChoiceValues(param, filled);
    if (current !== undefined && offered.includes(String(current))) continue;
    filled[param.id] = offered.includes(param.initial)
      ? param.initial
      : offered[0];
  }
  return filled;
}

function checkParam(
  param: CardPresetParam,
  values: CardPresetValues,
): CardPresetIssue[] {
  const value = values[param.id];
  const issue = (code: CardPresetIssue["code"]) => [{ code, param: param.id }];
  if (value === undefined || value === "") return issue("required");
  let valid: boolean;
  switch (param.kind) {
    case "source": {
      const parsed = dataSourceSchema.safeParse(value);
      if (parsed.success && !param.accepts.includes(parsed.data.type))
        return issue("unsupported_source");
      valid = parsed.success;
      break;
    }
    case "choice":
      valid =
        typeof value === "string" &&
        presetChoiceValues(param, values).includes(value);
      break;
    case "number":
      valid =
        typeof value === "number" && value >= param.min && value <= param.max;
      break;
    case "event":
      valid = typeof value === "string" && parseEventKey(value) !== null;
      break;
    case "property":
      valid = typeof value === "string" && /^\/./.test(value);
      break;
    default:
      valid = typeof value === "string";
  }
  return valid ? [] : issue("invalid_value");
}

/** What is still missing or wrong, in the order the questions are asked. */
export function checkPresetValues(
  preset: Pick<CardPresetDefinition, "params">,
  values: CardPresetValues,
): CardPresetIssue[] {
  const issues = preset.params.flatMap((param) => checkParam(param, values));
  // Comparing a site with itself is a mistake, not a comparison.
  const { source, baseline } = values;
  if (
    isSource(baseline) &&
    JSON.stringify(source) === JSON.stringify(baseline) &&
    !issues.some(({ param }) => param === "baseline")
  )
    issues.push({ code: "invalid_value", param: "baseline" });
  return issues;
}

/** Replaces dataset ids wherever a value names a dataset. */
export function renameDatasets<T>(value: T, fresh: (id: string) => string): T {
  const walk = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(walk);
    if (!item || typeof item !== "object") return item;
    return Object.fromEntries(
      Object.entries(item).map(([key, child]) => [
        key,
        key === "datasetId" && typeof child === "string"
          ? fresh(child)
          : walk(child),
      ]),
    );
  };
  return walk(value) as T;
}

/**
 * The same card under ids of its own: the card, its queries and its steps
 * are all new, and every reference follows. Used for a preset, and for a
 * copy on another dashboard, so the two never share an identity.
 */
export function withFreshIds(card: DashboardCardV2): DashboardCardV2 {
  const names = new Map([
    ...card.queries.map(({ id }) => [id, newEditorId("q")] as const),
    ...card.transforms.map(({ id }) => [id, newEditorId("t")] as const),
  ]);
  const fresh = (id: string) => names.get(id) ?? id;
  return dashboardCardV2Schema.parse({
    ...card,
    id: newEditorId("c"),
    queries: card.queries.map((query) => ({ ...query, id: fresh(query.id) })),
    transforms: card.transforms.map((step) => ({
      ...step,
      id: fresh(step.id),
      inputs: step.inputs.map(fresh),
      params: renameDatasets(step.params, fresh),
    })),
    visualization: renameDatasets(card.visualization, fresh),
  });
}

/** Provider reads one refresh may run, a comparison included. */
function readsWithComparison(card: DashboardCardV2) {
  return card.queries.reduce(
    (total, { kind, source }) =>
      total +
      2 *
        (kind !== "explore" && source.type === "sites"
          ? source.siteIds.length
          : 1),
    0,
  );
}

const refuse = (detail: string): CardPresetIssue => ({
  code: "invalid_card",
  detail,
});

/** Problems that would keep the card from being saved or read. */
export function checkCanvasCard(
  card: DashboardCardV2,
  size: CardSize,
): CardPresetIssue[] {
  const schemas = inferCanvasCardSchema(card);
  const { field, kind } = canvasSchemaResolvers(schemas);
  const compiled = compileCanvasVisualization(
    card.visualization,
    size,
    field,
    kind,
  );
  return [
    ...card.queries.flatMap((query) => {
      const issue = canvasQueryIssue(query);
      return issue
        ? [
            refuse(
              ["queries", query.id, ...issue.path].join(".") +
                ": " +
                issue.suggestion,
            ),
          ]
        : [];
    }),
    ...[...schemas.values()].flatMap((schema) =>
      schema.status === "error" ? [refuse(schema.message)] : [],
    ),
    ...(compiled.ok
      ? []
      : compiled.issues.map(({ path, suggestion }) =>
          refuse(path.join(".") + ": " + suggestion),
        )),
    ...(readsWithComparison(card) > CANVAS_CONFIG_LIMITS.readsPerCard
      ? [refuse("The card needs more reads than one refresh may run.")]
      : []),
  ];
}

function assemble(recipe: CardRecipe, title: string) {
  const last = String(
    recipe.transforms?.at(-1)?.id ?? recipe.queries[0]?.id ?? "",
  );
  const ref = (field: RecipeField) =>
    typeof field === "string"
      ? { datasetId: last, fieldId: field }
      : { datasetId: field[0], fieldId: field[1] };
  // Only reports have a name that every reader sees in their own language.
  const named =
    recipe.titledByData &&
    recipe.queries.every(({ kind }) => kind !== "explore");
  return dashboardCardV2Schema.safeParse({
    id: "card",
    title: named ? "" : title,
    queries: recipe.queries,
    transforms: recipe.transforms ?? [],
    visualization: {
      mode: "preset",
      presetId: recipe.chart,
      presetVersion: 1,
      bindings: Object.fromEntries(
        Object.entries(recipe.bind).map(([role, fields]) => [
          role,
          fields.map(ref),
        ]),
      ),
      options: recipe.options ?? {},
      overrides: (recipe.styles ?? []).flatMap(({ field, style }) =>
        style.label === "" ? [] : [{ ref: ref(field), style }],
      ),
    },
  });
}

export interface CardPresetNames {
  /** The preset's name in the author's language. */
  readonly title: string;
  readonly source?: (source: DataSource) => string;
  /** Keeps the readable ids of the recipe under this card id. */
  readonly cardId?: string;
}

/**
 * The one way from a preset to a card, whoever asks: the gallery, a
 * dashboard preset or a shortcut elsewhere. Answers are checked first, then
 * the card is held to the same static rules as one saved from the editor.
 */
export function instantiateCardPreset(
  preset: CardPresetDefinition,
  answers: CardPresetValues,
  names: CardPresetNames,
  size: CardSize = preset.size,
): CardPresetResult {
  const values = presetValuesWithDefaults(preset, answers);
  const missing = checkPresetValues(preset, values);
  if (missing.length) return { ok: false, issues: missing };
  const source = (id = "source") => dataSourceSchema.parse(values[id]);
  const title = names.title.slice(0, 120);
  const parsed = assemble(
    preset.build({
      source,
      text: (id) => String(values[id]),
      number: (id) => Number(values[id]),
      name: (id) => names.source?.(source(id)).slice(0, 120) ?? "",
      title,
    }),
    title,
  );
  if (!parsed.success)
    return {
      ok: false,
      issues: parsed.error.issues.map(({ path, message }) =>
        refuse(path.join(".") + ": " + message),
      ),
    };
  const issues = checkCanvasCard(parsed.data, size);
  if (issues.length) return { ok: false, issues };
  const card = names.cardId
    ? { ...parsed.data, id: names.cardId }
    : withFreshIds(parsed.data);
  return { ok: true, card, size };
}
