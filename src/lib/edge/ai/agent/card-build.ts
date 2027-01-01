import { executeCanvasTransforms } from "@/lib/analytics/canvas-transforms";
import { canvasTransformSchema } from "@/lib/analytics/canvas-transforms-schema";
import type { ColumnRef, TypedDataset } from "@/lib/analytics/dataset";
import {
  type DashboardCardV2,
  dashboardCardV2Schema,
} from "@/lib/custom-dashboards/contract/config-v2";
import type { CardSize } from "@/lib/custom-dashboards/contract/sizes";
import {
  type CanvasOptionKey,
  type CanvasPreset,
  canvasRoleAccepts,
  compileCanvasVisualization,
  getCanvasPreset,
  P3_PRESET_IDS,
  type PresetId,
  presetSupportsOption,
  visualizationV2Schema,
} from "@/lib/custom-dashboards/contract/visualization-v2";
import {
  autoBindVisual,
  type BindableField,
  type PresetVisual,
} from "@/lib/custom-dashboards/editor/auto-bind";
import { checkCanvasCard } from "@/lib/custom-dashboards/presets/instantiate";
import {
  align,
  type RecipeStep,
} from "@/lib/custom-dashboards/presets/recipes";
import {
  canvasSchemaResolvers,
  inferCanvasCardSchema,
} from "@/lib/custom-dashboards/query/canvas-card-schema";

import {
  buildQuery,
  type BuiltQuery,
  type CardInterval,
  type CardLookup,
  idOf,
  isObject,
  type Json,
  listOf,
  onlyKeys,
  refuse,
  textsOf,
} from "./card-query";
import type { ResultData } from "./card-results";
import { filterErrorHelp } from "./cli-help";

const COMPARISONS: Readonly<Record<string, string>> = {
  "=": "eq",
  "==": "eq",
  "!=": "ne",
  ">": "gt",
  ">=": "ge",
  "<": "lt",
  "<=": "le",
};
/** Every form of a step, for the description of the tool and for errors. */
export const STEP_FORMS = `{"formula":"views / visitors","as":"x"}, {"top":5,"of":"views","other":true}, {"join":"q2","on":"time"}, {"window":"rollingAvg","of":"views","as":"x","size":7} (or cumulativeSum, cumulativeAvg, rollingSum, difference, rateOfChange, rank), {"share":"views","as":"x"}, {"where":["views",">",10]}, {"sort":"-views","limit":10}`;

type Columns = readonly BindableField["column"][];
/** The data of a card so far, by the names that the model uses. */
interface Datasets {
  /** Reads the groups of a dataset over the whole time, for a ranking. */
  rank(dataset: string, series: string, weight: string): string | undefined;
  note(text: string): void;
  /** What the rows of a dataset are sorted by, when that was asked for. */
  orderOf(dataset: string): string | undefined;
  columnsOf(dataset: string): Columns;
  /** The id of a field, or an error that lists the fields. */
  fieldOf(dataset: string, name: string): string;
}

/** One entry of `steps`, over the data before it. */
function buildStep(
  input: unknown,
  id: string,
  dataset: string,
  { columnsOf, fieldOf, rank, note, orderOf }: Datasets,
): RecipeStep {
  if (!isObject(input)) return refuse(`A step is one of: ${STEP_FORMS}.`);
  const columns = columnsOf(dataset);
  const text = (key: string) => {
    const value = input[key];
    return typeof value === "string"
      ? value
      : refuse(`The step ${JSON.stringify(input)} needs "${key}".`);
  };
  const as = (fallback: string) =>
    typeof input.as === "string" ? idOf(input.as) : idOf(fallback);
  const step = (kind: string, params: Json): RecipeStep => ({
    id,
    kind,
    inputs: [dataset],
    params,
  });
  const keys = columns.filter(({ role }) => role === "dimension");
  const time = keys.find(({ type }) => type === "instant")?.id;
  const groups = keys
    .map((column) => column.id)
    .filter((column) => column !== time);

  if ("formula" in input) {
    const expression = text("formula").replace(
      /\b([A-Za-z_]\w*)\.([A-Za-z_]\w*)/g,
      "$1_$2",
    );
    const words = new Set(
      // A word before a parenthesis is a function.
      [...expression.matchAll(/[A-Za-z_]\w*(?!\w*\s*\()/g)].map(([x]) => x),
    );
    return step("formula", {
      dialect: "expr-v1",
      outputs: [
        {
          fieldId: as("result"),
          expression,
          variables: [...words].map((name) => ({
            name,
            ref: { datasetId: dataset, fieldId: fieldOf(dataset, name) },
          })),
        },
      ],
    });
  }
  const first = () => columns.find(({ role }) => role === "measure")?.id ?? "";
  const sortBy = (sort: string, limit: unknown) =>
    step("sort", {
      order: [
        {
          fieldId: fieldOf(dataset, sort.replace(/^-/, "")),
          direction: sort.startsWith("-") ? "desc" : "asc",
          absent: "last",
        },
      ],
      ...(limit !== undefined && { limit: Number(limit) }),
    });
  if ("top" in input) {
    const series =
      input.series === undefined
        ? groups.at(-1)
        : fieldOf(dataset, text("series"));
    const weight =
      input.of === undefined ? first() : fieldOf(dataset, text("of"));
    // Without a time every row is a group of its own.
    if (series === undefined || time === undefined) {
      if (input.other === true)
        note("The rest is left out: top adds up the others only by time.");
      return sortBy(`-${weight}`, input.top);
    }
    const additive =
      columns.find(({ id: field }) => field === weight)?.additivity ===
      "additive";
    const ranking = additive ? undefined : rank(dataset, series, weight);
    if (!additive && input.other === true)
      note(
        `The rest is left out: ${weight} of several groups does not add up. For the rest as one group use views or events.`,
      );
    return {
      ...step("seriesSplit", {
        seriesField: series,
        periodKeys: keys.map((column) => column.id).filter((x) => x !== series),
        weightField: weight,
        limit: Number(input.top),
        other: additive && input.other === true ? "verified" : "off",
        ...(ranking && {
          ranking: { seriesField: series, weightField: weight },
        }),
      }),
      inputs: ranking ? [dataset, ranking] : [dataset],
    };
  }
  if ("join" in input) {
    const other = text("join");
    const on = input.on === undefined ? "time" : text("on");
    const left = fieldOf(dataset, on);
    const right = fieldOf(other, on);
    const joined = align(
      id,
      [dataset, other],
      left,
      Object.fromEntries(
        columnsOf(other)
          .filter((column) => column.id !== right)
          .map((column) => [column.id, idOf(`${other}_${column.id}`)]),
      ),
    );
    return {
      ...joined,
      params: { ...(joined.params as object), keys: [{ left, right }] },
    };
  }
  if ("window" in input) {
    const operation = text("window");
    const of = fieldOf(dataset, text("of"));
    const rank = operation === "rank";
    if (!rank && time === undefined) refuse(`${operation} needs data by time.`);
    return step("window", {
      operation,
      fieldId: of,
      as: as(`${of}_${operation}`),
      partitionBy: rank ? (time === undefined ? [] : [time]) : groups,
      order: [
        rank
          ? { fieldId: of, direction: "desc", absent: "last" }
          : { fieldId: time, direction: "asc", absent: "last" },
      ],
      ...(operation.startsWith("rolling") && {
        frame: Number(input.size ?? 7),
        warmup: "partial",
      }),
    });
  }
  if ("share" in input)
    return step("normalize", {
      method: "percentOfTotal",
      fieldId: fieldOf(dataset, text("share")),
      as: as("share"),
      partitionBy: [],
    });
  if ("where" in input) {
    const where = listOf(input.where);
    return step("filter", {
      mode: "all",
      predicates: (Array.isArray(where[0]) ? where : [where]).map((entry) => {
        const [name, operator, value] = listOf(entry);
        return {
          fieldId: fieldOf(dataset, String(name)),
          operator: COMPARISONS[String(operator)] ?? operator,
          value,
        };
      }),
    });
  }
  if ("sort" in input) return sortBy(text("sort"), input.limit);
  if ("limit" in input)
    return sortBy(orderOf(dataset) ?? `-${first()}`, input.limit);
  return refuse(`A step is one of: ${STEP_FORMS}.`);
}

const CARD_KEYS = [
  "id",
  "title",
  "chart",
  "data",
  "steps",
  "bind",
  "options",
  "styles",
  "size",
  "site",
  "range",
  "filter",
  "compare",
];

export const describeRoles = ({ roles }: CanvasPreset) =>
  Object.entries(roles)
    .map(
      ([role, { min, max }]) =>
        role + (max > 1 ? "[]" : "") + (min === 0 ? "?" : ""),
    )
    .join(" ");

const beforeHint = (name: string) =>
  /before|prev/i.test(name)
    ? ' "compare" only shows the time before. To use its figures as fields, read it as a second entry of data with its own "range", and join the two.'
    : "";

/** The role that is meant by a name that the chart does not have. */
const ROLE_ALIASES: Readonly<Record<string, readonly string[]>> = {
  value: ["values", "weight", "frequency", "y", "size"],
  values: ["value"],
  weight: ["value"],
  category: ["label", "bin", "group", "location"],
  label: ["category", "group"],
  x: ["category", "time"],
  y: ["value"],
};

export interface BuiltCard {
  /** What was changed about the request, for the model. */
  notes: string[];
  card: DashboardCardV2;
  size: CardSize;
  /** What the reports by time are read by. */
  interval: CardInterval;
  /** What it is drawn from, when that was not read for it. */
  datasets?: readonly TypedDataset[];
}

/** What the model wrote, as a card that a dashboard could save. */
export async function buildCard(
  input: Json,
  lookup: CardLookup,
  /** What to draw instead of reading `data`. */
  results: readonly ResultData[] = [],
): Promise<BuiltCard> {
  onlyKeys(input, CARD_KEYS, "A card");
  const preset = getCanvasPreset(String(input.chart));
  if (!preset || ["text", "histogram-2d"].includes(preset.id))
    return refuse(
      `There is no chart "${String(input.chart)}". Charts: ${P3_PRESET_IDS.filter((id) => !["text", "histogram-2d"].includes(id)).join(", ")}.`,
    );
  if (typeof input.title !== "string" || !input.title.trim())
    refuse('A card needs a "title" in the language of the question.');
  const notes: string[] = [];
  let size = (input.size ?? preset.defaultSize) as CardSize;
  if (!preset.allowedSizes.includes(size)) {
    size = preset.defaultSize;
    notes.push(
      `${preset.id} takes the sizes ${preset.allowedSizes.join(", ")}; it is ${size}.`,
    );
  }
  const options: Json = {};
  for (const [key, value] of Object.entries(
    isObject(input.options) ? input.options : {},
  ))
    if (presetSupportsOption(preset, key as CanvasOptionKey, value))
      options[key] = value;
    else
      notes.push(
        `${preset.id} does not use the option ${key}: ${JSON.stringify(value)}; it is left out.`,
      );

  const queries: BuiltQuery[] = [];
  if (results.length === 0)
    for (const [index, entry] of listOf(input.data).entries())
      queries.push(await buildQuery(entry, index, input, lookup));
  const parts = (): readonly Pick<BuiltQuery, "id" | "names" | "extra">[] =>
    results.length > 0 ? results : queries;
  if (parts().length === 0) refuse('A card needs "data".');

  const empty: PresetVisual = {
    mode: "preset",
    presetId: preset.id as PresetId,
    presetVersion: 1,
    bindings: {},
    options: {},
    overrides: [],
  };
  const steps: RecipeStep[] = [];
  const parseAs = <T>(
    schema: {
      safeParse(value: unknown):
        | { success: true; data: T }
        | {
            success: false;
            error: { issues: { path: PropertyKey[]; message: string }[] };
          };
    },
    value: unknown,
  ): T => {
    const parsed = schema.safeParse(value);
    return parsed.success
      ? parsed.data
      : refuse(
          parsed.error.issues
            .slice(0, 5)
            .map(({ path, message }) => `${path.join(".")}: ${message}`)
            .join("\n"),
        );
  };
  const title = String(input.title).slice(0, 120);
  const parse = (visualization: unknown): DashboardCardV2 =>
    results.length > 0
      ? // Its steps are done already, and nothing is left to read.
        {
          id: "card",
          title,
          description: "",
          queries: [],
          transforms: [],
          visualization: parseAs(visualizationV2Schema, visualization),
        }
      : parseAs(dashboardCardV2Schema, {
          id: "card",
          title,
          queries: queries.map(({ query }) => query),
          transforms: steps,
          visualization,
        });
  /** The results with the steps so far. */
  const calculate = (): readonly TypedDataset[] => {
    const done = executeCanvasTransforms(
      results.map(({ dataset }) => dataset),
      steps.map((step) => parseAs(canvasTransformSchema, step)),
    );
    if (!done.ok) return refuse(done.issue.message);
    if (done.issues.length > 0)
      refuse([...new Set(done.issues.map((x) => x.message))].join(" "));
    return [...done.datasets.values()];
  };
  const readSchemas = (): ReturnType<typeof inferCanvasCardSchema> =>
    results.length > 0
      ? new Map(
          calculate().map(({ id, columns, metadata: { grain } }) => [
            id,
            {
              id,
              columns,
              ...(grain && { grain }),
              status: "known",
              kind: "table",
            },
          ]),
        )
      : inferCanvasCardSchema(parse(empty));
  /** With the steps so far. */
  const readDatasets = (): Datasets => {
    const schemas = readSchemas();
    const columnsOf = (dataset: string): Columns => {
      const schema = schemas.get(dataset);
      if (!schema)
        return refuse(
          `There is no data "${dataset}". There is: ${[...schemas.keys()].join(", ")}.`,
        );
      return schema.status === "error"
        ? refuse(`${dataset}: ${schema.message}`)
        : schema.columns;
    };
    return {
      columnsOf,
      note: (text) => void notes.push(text),
      orderOf(dataset) {
        const definition = queries.find(({ id }) => id === dataset)?.query
          .definition as { sort?: { id: string; direction: string } };
        const sort = definition?.sort;
        return sort && `${sort.direction === "desc" ? "-" : ""}${sort.id}`;
      },
      rank(dataset, series, weight) {
        const at = queries.findIndex(({ id }) => id === dataset);
        const query = queries[at]?.query;
        const definition = query?.definition as {
          dimensions: { id: string }[];
          measures: { id: string }[];
          interval?: string;
        };
        const measures = definition?.measures?.filter(
          ({ id }) => id === weight,
        );
        if (!measures?.length)
          return refuse(
            results.length > 0
              ? `${weight} does not add up over the time. Choose the largest groups with run_js.`
              : `top cannot rank by ${weight} here. Put top first, on a count such as views.`,
          );
        const { interval: _, ...rest } = definition;
        // The groups of one time have no ranking in the other.
        const { comparison, ...context } = query!.context as Json;
        if (comparison !== undefined)
          notes.push(
            `The time before is left out: ${weight} is ranked for one time only.`,
          );
        queries[at] = {
          ...queries[at]!,
          query: { ...query, context } as BuiltQuery["query"],
        };
        const id = `${dataset}_rank`;
        queries.push({
          id,
          names: new Map(),
          query: {
            ...query,
            context,
            id,
            definition: {
              ...rest,
              dimensions: definition.dimensions.filter(
                (dimension) => dimension.id === series,
              ),
              measures,
              statistics: undefined,
              sort: { id: weight, direction: "desc" },
            },
          } as BuiltQuery["query"],
        });
        return id;
      },
      fieldOf(dataset, name) {
        const ids = columnsOf(dataset).map((column) => column.id);
        // "old" and "old.views" are the figures that a join took from old.
        const [from = "", field] = name.split(".", 2);
        const part = parts().find(({ id }) => id === from);
        const own =
          part &&
          (field ?? columnsOf(from).find(({ role }) => role === "measure")?.id);
        const found = [
          name,
          ...parts().map(({ names }) => names.get(name)),
          ...(own
            ? [
                `${from}_${part.names.get(own) ?? own}`,
                part.names.get(own) ?? own,
              ]
            : []),
          idOf(name),
          // The first data of a join keeps its names: "q1_views" is "views".
          ...parts().flatMap(({ id, names }) => {
            const rest = name.startsWith(`${id}_`)
              ? name.slice(id.length + 1)
              : undefined;
            return rest ? [names.get(rest), rest] : [];
          }),
        ].find((id) => id !== undefined && ids.includes(id));
        return (
          found ??
          refuse(
            `${dataset} has no field "${name}". Its fields: ${ids.join(", ")}.${beforeHint(
              name,
            )}`,
          )
        );
      },
    };
  };
  let last = parts()[0]!.id;
  for (const [index, entry] of listOf(input.steps).entries()) {
    const id = `s${index + 1}`;
    steps.push(buildStep(entry, id, last, readDatasets()));
    last = id;
  }

  const { columnsOf, fieldOf } = readDatasets();
  const ids = [
    ...parts().map(({ id }) => id),
    ...steps.map(({ id }) => String(id)),
  ];
  const nearest = [last, ...ids.filter((id) => id !== last)];
  const describeFields = () =>
    `Fields: ${ids
      .map(
        (id) =>
          `${id}(${columnsOf(id)
            .map((x) => x.id)
            .join(", ")})`,
      )
      .join(" ")}`;
  /** Charts take the names of groups from their labels by themselves. */
  const groupOf = (ref: ColumnRef): ColumnRef => {
    const columns = columnsOf(ref.datasetId);
    return columns.find(({ id }) => id === ref.fieldId)?.semanticType ===
      "display-label" && columns.some(({ id }) => id === "category")
      ? { ...ref, fieldId: "category" }
      : ref;
  };
  /** "views", or "q2.views" when several have it. */
  const refOf = (name: string): ColumnRef => {
    const [dataset = "", field] = name.split(".", 2);
    if (field !== undefined && ids.includes(dataset))
      return groupOf({ datasetId: dataset, fieldId: fieldOf(dataset, field) });
    for (const datasetId of nearest)
      try {
        return groupOf({ datasetId, fieldId: fieldOf(datasetId, name) });
      } catch {
        // Perhaps another one has it.
      }
    return refuse(
      `No data has a field "${name}". ${describeFields()}.${beforeHint(name)}`,
    );
  };

  const wanted = isObject(input.bind) ? input.bind : {};
  const roleOf = (name: string) =>
    preset.roles[name]
      ? name
      : (ROLE_ALIASES[name]?.find(
          (role) => preset.roles[role] && wanted[role] === undefined,
        ) ?? name);
  const given = Object.fromEntries(
    Object.entries(wanted).map(([role, value]) => [
      roleOf(role),
      textsOf(value, `bind.${role}`).map(refOf),
    ]),
  );
  // A chart of one figure is about the one that was calculated for it.
  const figure = ["value", "values", "weight"].find(
    (role) => preset.roles[role],
  );
  if (figure && !given[figure]) {
    let made: string[] = [];
    for (const { kind, params } of steps) {
      const { as, fieldId, operation, outputs } = params as {
        as: string;
        fieldId: string;
        operation?: string;
        outputs?: { fieldId: string }[];
      };
      if (kind === "formula") made = outputs!.map((output) => output.fieldId);
      else if (kind === "normalize" || operation === "rank") made = [as];
      else if (kind === "window")
        // A smoothed course is shown with its own days.
        made = operation!.endsWith("Avg") ? [fieldId, as] : [as];
    }
    if (made.length > 0)
      given[figure] = made
        .slice(-preset.roles[figure]!.max)
        .map((fieldId) => ({ datasetId: last, fieldId }));
  }
  const fields: BindableField[] = ids.flatMap((datasetId) =>
    columnsOf(datasetId).map((column) => ({ datasetId, column })),
  );
  const extra = parts().flatMap(({ id, extra = [] }) =>
    extra.map((field) => `${id}.${field}`),
  );
  const bound = autoBindVisual(
    { ...empty, bindings: given },
    // What the steps made is what the chart is about.
    steps.length > 0
      ? fields.filter(({ datasetId }) => datasetId === last)
      : fields.filter(
          ({ datasetId, column }) =>
            !extra.includes(`${datasetId}.${column.id}`),
        ),
    Object.keys(given).length > 0 ? "required" : "all",
    [],
    steps.length > 0 ? last : undefined,
  );
  // A group that the chart does not show would draw its rows over each other.
  const bindings: Record<string, ColumnRef[]> = { ...bound.bindings };
  for (const [role, rule] of Object.entries(preset.roles)) {
    if (bindings[role]?.length) continue;
    const taken = Object.values(bindings).flat();
    const free = fields.find(
      ({ datasetId, column }) =>
        datasetId === taken[0]?.datasetId &&
        (column.id === role ||
          (["series", "group", "label"].includes(role) &&
            column.role === "dimension" &&
            column.type !== "instant")) &&
        column.semanticType !== "display-label" &&
        canvasRoleAccepts(rule.kind, column) &&
        taken.every(
          (ref) => ref.datasetId !== datasetId || ref.fieldId !== column.id,
        ),
    );
    if (free)
      bindings[role] = [{ datasetId: free.datasetId, fieldId: free.column.id }];
  }
  // Names such as paths have no room below a column.
  const [group] = bindings.category ?? [];
  if (
    preset.id === "category-bar" &&
    group &&
    options.orientation === undefined &&
    columnsOf(group.datasetId).find(({ id }) => id === group.fieldId)?.type ===
      "string"
  )
    options.orientation = "horizontal";
  if (
    ["stacked", "percent"].includes(String(options.stack)) &&
    !bindings.series?.length &&
    (bindings.value?.length ?? 0) > 1
  ) {
    options.stack = "grouped";
    notes.push(
      "Several figures do not add up to one bar, so they stand beside each other. To stack parts, use one figure with a second group.",
    );
  }
  const styles = new Map<string, { ref: ColumnRef; style: object }>();
  const styleAs = (name: string, style: unknown) => {
    const ref = refOf(name);
    const key = `${ref.datasetId}.${ref.fieldId}`;
    const more = typeof style === "string" ? { label: style } : style;
    if (!isObject(more))
      return refuse(`styles.${name} is an object such as {"label":"…"}.`);
    styles.set(key, { ref, style: { ...styles.get(key)?.style, ...more } });
  };
  for (const { labels } of queries)
    for (const [field, label] of labels ?? []) styleAs(field, label);
  for (const [name, style] of Object.entries(
    isObject(input.styles) ? input.styles : {},
  ))
    styleAs(name, style);
  // A calculated field has no name of its own to show.
  const named = steps.flatMap(({ params }) => {
    const { as, outputs = [] } = params as {
      as?: string;
      outputs?: { fieldId: string }[];
    };
    return [...(as ? [as] : []), ...outputs.map(({ fieldId }) => fieldId)];
  });
  const unnamed = Object.values(bindings)
    .flat()
    .filter(
      (ref) =>
        named.includes(ref.fieldId) &&
        !(
          styles.get(`${ref.datasetId}.${ref.fieldId}`)?.style as
            { label?: string } | undefined
        )?.label,
    );
  if (unnamed.length === 1)
    styleAs(`${unnamed[0]!.datasetId}.${unnamed[0]!.fieldId}`, {
      label: String(input.title).slice(0, 80),
    });
  else if (unnamed.length > 1)
    notes.push(
      `Give ${unnamed.map(({ fieldId }) => fieldId).join(", ")} a label with "styles": the chart shows these names.`,
    );
  const card = parse({
    ...bound,
    bindings,
    options,
    overrides: [...styles.values()],
  });
  const check = () => {
    if (results.length === 0)
      return checkCanvasCard(card, size).map(({ detail }) => detail ?? "");
    const { field, kind } = canvasSchemaResolvers(readSchemas());
    const compiled = compileCanvasVisualization(
      card.visualization,
      size,
      field,
      kind,
    );
    return compiled.ok
      ? []
      : compiled.issues.map((x) => `${x.path.join(".")}: ${x.suggestion}`);
  };
  const issues = check();
  if (issues.length > 0)
    refuse(
      [
        ...issues.slice(0, 5),
        ...(issues.some((detail) => detail.includes("filterDsl"))
          ? [filterErrorHelp(lookup.details)]
          : []),
        `Roles of ${preset.id}: ${describeRoles(preset) || "none"}. ${describeFields()}.`,
      ].join("\n"),
    );
  return {
    card,
    size,
    notes,
    interval:
      queries.find((query) => query.interval)?.interval ??
      results
        .flatMap(({ dataset }) => dataset.columns)
        .map(({ timeInterval }) => timeInterval)
        .find((x): x is CardInterval => x !== undefined && x !== "minute") ??
      "day",
    ...(results.length > 0 && { datasets: calculate() }),
  };
}
