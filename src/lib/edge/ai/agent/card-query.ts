import type { DataSource } from "@/lib/custom-dashboards/contract/config";
import {
  DATA_DEFINITIONS,
  definitionsForShape,
} from "@/lib/custom-dashboards/contract/definitions";
import {
  explore,
  fixed,
  type RecipeQuery,
} from "@/lib/custom-dashboards/presets/recipes";
import { dimensionsFor } from "@/lib/custom-dashboards/query/category";
import {
  SESSION_EXPLORE_DIMENSIONS,
  SESSION_EXPLORE_METRICS,
  SESSION_EXPLORE_NUMERIC_FIELDS,
  VISIT_EXPLORE_DIMENSIONS,
  VISIT_EXPLORE_METRICS,
  VISIT_EXPLORE_NUMERIC_FIELDS,
  VISITOR_EXPLORE_DIMENSIONS,
  VISITOR_EXPLORE_METRICS,
  VISITOR_EXPLORE_NUMERIC_FIELDS,
} from "@/lib/edge/analytics/contract/operations/explore";

import { assertShared, PLACES } from "./details";
import { isPropertyName } from "./properties";
import { CliUsageError } from "./ranges";

export type Json = Record<string, unknown>;
type Fact = "visit" | "session" | "visitor" | "event";

const INTERVALS = ["hour", "day", "week", "month"] as const;
export type CardInterval = (typeof INTERVALS)[number];
const isInterval = (text: string | undefined): text is CardInterval =>
  (INTERVALS as readonly (string | undefined)[]).includes(text);
/** Every one of them is the field `time`. */
const TIME_WORDS: ReadonlySet<string> = new Set([...INTERVALS, "date", "time"]);

/** What each kind of row can be grouped and measured by. */
export const FACTS: Readonly<
  Record<
    `${Fact}s`,
    {
      fact: Fact;
      time: string;
      by: readonly string[];
      metrics: readonly string[];
      numbers: readonly string[];
    }
  >
> = {
  visits: {
    fact: "visit",
    time: "visitedAt",
    by: VISIT_EXPLORE_DIMENSIONS,
    metrics: VISIT_EXPLORE_METRICS,
    numbers: VISIT_EXPLORE_NUMERIC_FIELDS,
  },
  sessions: {
    fact: "session",
    time: "startedAt",
    by: SESSION_EXPLORE_DIMENSIONS,
    metrics: SESSION_EXPLORE_METRICS,
    numbers: SESSION_EXPLORE_NUMERIC_FIELDS,
  },
  visitors: {
    fact: "visitor",
    time: "firstSeenAt",
    by: VISITOR_EXPLORE_DIMENSIONS,
    metrics: VISITOR_EXPLORE_METRICS,
    numbers: VISITOR_EXPLORE_NUMERIC_FIELDS,
  },
  events: {
    fact: "event",
    time: "occurredAt",
    by: [
      "event",
      "pathname",
      "title",
      "hostname",
      "country",
      "region",
      "city",
      "browser",
      "os",
      "deviceType",
    ],
    metrics: ["events", "visits", "sessions", "visitors"],
    numbers: [],
  },
};
export type FactName = keyof typeof FACTS;
/** The fields to group by, without the times that an interval stands for. */
export const groupsOf = (from: FactName, details: boolean) =>
  FACTS[from].by.filter(
    (field) => !field.endsWith("At") && (details || !PLACES.includes(field)),
  );

/** Names that models use for the same field. */
const FIELD_ALIASES: Readonly<Record<string, string>> = {
  page: "pathname",
  path: "pathname",
  source: "referrerHost",
  referrer: "referrerHost",
  device: "deviceType",
  campaign: "utmCampaign",
  utm_source: "utmSource",
  utm_medium: "utmMedium",
  utm_campaign: "utmCampaign",
  entry_page: "entryPage",
  exit_page: "exitPage",
  event_name: "event",
};

export const refuse = (message: string): never => {
  throw new CliUsageError(message);
};
export const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);
export const listOf = (value: unknown): unknown[] =>
  value === undefined || value === null
    ? []
    : Array.isArray(value)
      ? value
      : [value];
export const textsOf = (value: unknown, key: string): string[] =>
  listOf(value).map((item) =>
    typeof item === "string" && item.trim()
      ? item.trim()
      : refuse(`"${key}" takes names, not ${JSON.stringify(item)}.`),
  );
/** A name as a field may have it. */
export const idOf = (text: string) =>
  text
    .replace(/[^A-Za-z0-9_]+/g, "_")
    .replace(/^[^A-Za-z]+|_+$/g, "")
    .slice(0, 32) || "field";

export function onlyKeys(value: Json, keys: readonly string[], where: string) {
  const other = Object.keys(value).find((key) => !keys.includes(key));
  if (other !== undefined)
    refuse(`${where} has no "${other}". It takes: ${keys.join(", ")}.`);
}

/** What a card needs to know about the sites it reads. */
export interface CardLookup {
  /** Whether an administrator shares event properties, regions and cities. */
  readonly details: boolean;
  source(site: unknown): DataSource;
  /** The id of a saved goal or funnel. */
  definition(
    kind: "goal" | "funnel",
    name: string,
    source: DataSource,
  ): Promise<string>;
  /** Checks the names of events. Empty without a filter. */
  filter(text: unknown, source: DataSource): Promise<string>;
  range(text: string): { from: number; to: number };
  /** The key of an event. */
  event(name: string, source: DataSource): Promise<string>;
  /** A property that this event carried in the range, as a field. */
  property(
    name: string,
    event: string,
    source: DataSource,
    range: unknown,
  ): Promise<PropertyField>;
}
export interface PropertyField {
  kind: "property";
  path: string;
  valueType: "string" | "number" | "boolean";
}
type Properties = ReadonlyMap<string, PropertyField>;

export interface BuiltQuery {
  id: string;
  query: RecipeQuery;
  interval?: CardInterval;
  /** The fields by everything that the model may call them. */
  names: ReadonlyMap<string, string>;
  /** Other figures than the one it is about, only shown when named. */
  extra?: readonly string[];
  /** The names that the model gave to fields in another script. */
  labels?: ReadonlyMap<string, string>;
}

const DATA_KEYS = [
  "id",
  "from",
  "by",
  "measures",
  "sort",
  "site",
  "range",
  "filter",
  "compare",
  "event",
  "statistic",
  "goal",
  "funnel",
];

function groupField(
  name: string,
  from: FactName,
  properties: Properties,
  details: boolean,
): object {
  const { fact, by } = FACTS[from];
  const property = properties.get(name);
  if (property) return property;
  assertShared(details, PLACES.includes(name));
  if (!by.includes(name))
    refuse(
      name === "channel"
        ? `${from} have no channel. Use "from":"traffic.sessions" with "by":"source.channel". For a second group read it with cli, e.g. traffic --by day --and channel, and draw that result: "data":[{"result":"r3"}].`
        : /hour|week/i.test(name)
          ? `${from} cannot be grouped by "${name}". For hours and weekdays use {"from":"traffic.views","by":"hour_of_week"} with the chart heatmap.`
          : `${from} cannot be grouped by "${name}". By: ${[...INTERVALS, ...groupsOf(from, details)].join(", ")}.`,
    );
  if (fact !== "event") return { kind: fact, field: name };
  return name === "event"
    ? { kind: "event", field: "key" }
    : { kind: "visit", field: name };
}

/** Reads "views", "avg(durationMs)" or "x = p75(durationMs)", also turned round. */
function measureOf(
  text: string,
  from: FactName,
  properties: Properties,
  details: boolean,
) {
  const { fact, metrics, numbers, by } = FACTS[from];
  const [left = "", right] = text
    .split(/=|\sas\s/i, 2)
    .map((part) => part.trim());
  const turned = right !== undefined && /\)$/.test(left);
  const body = right === undefined || turned ? left : right;
  const name = right === undefined ? undefined : turned ? right : left;
  const alias = name && /^[A-Za-z]\w*$/.test(name) ? idOf(name) : undefined;
  const label = alias ? undefined : name;
  const call = /^([a-z]\w*)\s*\(([^,]*)(?:,(.*))?\)$/is.exec(body);
  const wrong = () =>
    refuse(
      `${from} cannot measure "${body}". Measures: ${metrics.join(", ")}${
        numbers.length > 0
          ? `; or avg, sum, min, max, median, p75, histogram, density, cdf, box_summary of ${numbers.join(", ")}`
          : ""
      }; or count_distinct(pathname) of visits and events.`,
    );
  if (!call) {
    if (!metrics.includes(body)) wrong();
    return {
      id: alias ?? body,
      body,
      label,
      measure:
        fact === "event"
          ? { operation: "count", entity: body.slice(0, -1) }
          : { operation: "metric", metric: body },
    };
  }
  const operation = call[1]!.toLowerCase();
  const number = call[2]!.trim();
  const id = alias ?? idOf(`${operation}_${number}`);
  if (operation === "count_distinct") {
    const field = FIELD_ALIASES[number] ?? number;
    if (
      (fact !== "event" && fact !== "visit") ||
      !(by.includes(field) || properties.has(field))
    )
      wrong();
    return {
      id,
      body,
      label,
      measure: {
        operation,
        field: groupField(field, from, properties, details),
      },
    };
  }
  const property = properties.get(number);
  if (property && property.valueType !== "number")
    refuse(`${number} is a ${property.valueType}, not a number. Group by it.`);
  if (!property && !numbers.includes(number)) wrong();
  const field = property ?? { kind: fact, field: number };
  if (["sum", "avg", "min", "max", "count_present"].includes(operation))
    return { id, body, label, measure: { operation, field } };
  const percent = /^p(\d{1,2}(?:\.\d+)?)$/.exec(operation);
  if (percent)
    return {
      id,
      body,
      label,
      statistic: {
        operation: "percentile",
        field,
        percentile: Number(percent[1]) / 100,
      },
    };
  if (["histogram", "density", "cdf"].includes(operation)) {
    let bins: unknown = 12;
    try {
      if (call[3]) bins = JSON.parse(call[3]);
    } catch {
      wrong();
    }
    return {
      id,
      body,
      label,
      // The figure that a name of the whole distribution stands for.
      figure: `${id}_${operation === "histogram" ? "frequency" : operation === "density" ? "density" : "cumulative_ratio"}`,
      statistic: {
        operation,
        field,
        ...(Array.isArray(bins) ? { edges: bins } : { bins }),
      },
    };
  }
  if (["median", "box_summary", "iqr", "range"].includes(operation))
    return { id, body, label, statistic: { operation, field } };
  return wrong();
}

/** Rows of visits, sessions, visitors or events, grouped and measured. */
async function factQuery(
  id: string,
  from: FactName,
  input: Json,
  source: DataSource,
  context: object,
  lookup: CardLookup,
  range: unknown,
): Promise<BuiltQuery> {
  const { fact, time, metrics } = FACTS[from];
  const { details } = lookup;
  const names = new Map<string, string>();
  const groups = textsOf(input.by, "by");
  const texts = textsOf(input.measures, "measures");
  const wanted = [
    ...groups,
    ...texts.flatMap((text) => text.match(/prop[./][^\s,()]+/g) ?? []),
  ].filter(isPropertyName);
  const properties = new Map<string, PropertyField>();
  if (wanted.length > 0) {
    assertShared(details, true);
    const { event } = input;
    if (from !== "events" || typeof event !== "string")
      return refuse('Properties need "from":"events" with "event":"NAME".');
    for (const name of new Set(wanted))
      properties.set(
        name,
        await lookup.property(name, event, source, input.range ?? range),
      );
  }
  const measures = texts.map((text) =>
    measureOf(text, from, properties, details),
  );
  if (measures.length === 0)
    refuse(`${from} needs "measures", e.g. ["${metrics[0]!}"].`);
  const dimensions: Record<string, object> = {};
  let interval: CardInterval | undefined;
  // The largest by time are only ranked when the time comes first.
  groups.sort((a, b) => Number(TIME_WORDS.has(b)) - Number(TIME_WORDS.has(a)));
  for (const word of groups) {
    if (TIME_WORDS.has(word)) {
      interval = isInterval(word) ? word : "day";
      dimensions.time = { kind: fact, field: time };
      for (const alias of TIME_WORDS) names.set(alias, "time");
      continue;
    }
    const name = FIELD_ALIASES[word] ?? word;
    const field = idOf(word);
    dimensions[field] = groupField(name, from, properties, details);
    names.set(word, field).set(name, field);
  }
  const labels = new Map<string, string>();
  for (const { id: field, body, label, ...rest } of measures) {
    const figure = "figure" in rest ? rest.figure! : field;
    names.set(field, figure).set(body, figure);
    if (label) {
      names.set(label, figure);
      labels.set(figure, label);
    }
  }
  const pick = (key: "measure" | "statistic") =>
    Object.fromEntries(
      measures.flatMap((item) => {
        const value = (item as Partial<Record<typeof key, object>>)[key];
        return value ? [[item.id, value] as const] : [];
      }),
    );
  const statistics = pick("statistic");
  const query = explore(id, source, fact, {
    dimensions,
    measures: pick("measure"),
    ...(Object.keys(statistics).length > 0 && { statistics }),
    ...(interval && { interval }),
    ...(typeof input.event === "string" && {
      event: await lookup.event(input.event, source),
    }),
    context,
  });
  // A distribution has its own order.
  const sort =
    typeof input.sort === "string" &&
    measures.some((measure) => !("figure" in measure))
      ? input.sort
      : undefined;
  const sorted = sort?.replace(/^-/, "") ?? "";
  return {
    id,
    interval,
    names,
    labels,
    query: sort
      ? {
          ...query,
          definition: {
            ...(query.definition as object),
            sort: {
              id: names.get(sorted) ?? sorted,
              direction: sort.startsWith("-") ? "desc" : "asc",
            },
          },
        }
      : query,
  };
}

const REPORT_ALIASES: Readonly<Record<string, string>> = {
  pathname: "page.path",
  page: "page.path",
  referrerHost: "source.domain",
  referrer: "source.domain",
  source: "source.domain",
  os: "client.osVersion",
  device: "client.deviceType",
  event: "event.name",
};
/** The group of a report by its last word: "country" is "geo.country". */
const reportGroup = (from: string, word: string) =>
  [REPORT_ALIASES[word], ...dimensionsFor(from)].find(
    (group) =>
      group !== undefined &&
      dimensionsFor(from).includes(group) &&
      (group === REPORT_ALIASES[word] || group.endsWith(`.${word}`)),
  ) ?? word;

/** Rows have no channel, but the reports do. */
function channelReport(input: Json): (Json & { from: string }) | undefined {
  const [measure, ...others] = listOf(input.measures);
  const { from } = input;
  return (
    // The views of whole sessions are others than those of a report.
    (from === "visits" || (from === "sessions" && measure === "sessions")) &&
      /^(?:source\.)?channel$/.test(String(listOf(input.by))) &&
      others.length === 0 &&
      ["views", "sessions", "visitors"].includes(String(measure))
      ? { ...input, from: `traffic.${String(measure)}`, by: "source.channel" }
      : undefined
  );
}

/** Reports of events are of all events, and of the whole time. */
function eventQuery(from: string, input: Json): Json | undefined {
  const metric = {
    count: "events",
    sessions: "sessions",
    visitors: "visitors",
  }[/^event\.(\w+)$/.exec(from)?.[1] ?? ""];
  const [by] = listOf(input.by);
  if (
    from === "event.types" &&
    /^event(?:[._]?name)?$/.test(String(input.by && listOf(input.by).join()))
  )
    return { ...input, from: "events", by: ["event"], measures: ["events"] };
  return metric &&
    (input.event !== undefined ||
      (by !== undefined && by !== "event.name" && from !== "event.count"))
    ? { ...input, from: "events", measures: [metric] }
    : undefined;
}

/** The groups of reports that rows have as well, with the same meaning. */
const ROW_GROUPS: Readonly<Record<string, string>> = {
  "page.path": "pathname",
  "page.title": "title",
  "page.hostname": "hostname",
  "page.entry": "entryPage",
  "page.exit": "exitPage",
  "source.domain": "referrerHost",
  "client.browser": "browser",
  "client.deviceType": "deviceType",
  "geo.country": "country",
};
/** A report takes one group, and not every one. */
function trafficQuery(from: string, input: Json): Json | undefined {
  const metric = /^traffic\.(views|sessions|visitors)$/.exec(from)?.[1];
  const groups = listOf(input.by).map(String);
  if (
    !metric ||
    groups.every((word) => TIME_WORDS.has(word)) ||
    // A report tells places of the same name apart, and rows do not.
    groups.some((word) =>
      /^geo\.(?:region|city)$/.test(reportGroup("traffic.views", word)),
    ) ||
    (groups.length === 1 &&
      dimensionsFor(from).includes(reportGroup(from, groups[0]!)))
  )
    return undefined;
  const by = groups.map((word) =>
    TIME_WORDS.has(word)
      ? word
      : (ROW_GROUPS[REPORT_ALIASES[word] ?? word] ??
        ROW_GROUPS[reportGroup("traffic.views", word)] ??
        FIELD_ALIASES[word] ??
        word),
  );
  // Where a visit came from and the page it began with are of its session. The
  // views of a session are others than those that a filter or a report counts.
  // With a filter a report also finds another first page than the session had.
  const ofSession = by.includes("referrerHost");
  const edge = by.includes("entryPage") || by.includes("exitPage");
  if (edge || (ofSession && metric !== "sessions"))
    return refuse(
      `${from} cannot be read by ${groups.join(" and ")}. Use "from":"sessions" with "by":${JSON.stringify(by)} and "measures":["sessions"].`,
    );
  const rows = (["visits", "sessions"] as const).find(
    (name) =>
      FACTS[name].metrics.includes(metric) &&
      !(ofSession && name === "visits") &&
      by.every((word) => TIME_WORDS.has(word) || FACTS[name].by.includes(word)),
  );
  return rows && { ...input, from: rows, by, measures: [metric] };
}

/** A map takes countries as visits have them. */
function mapQuery(from: string, input: Json): Json | undefined {
  const metric = from.replace(/^traffic\./, "").replace(/-r/, "R");
  return from.startsWith("traffic.") &&
    /^(?:geo\.)?country$/.test(String(listOf(input.by)[0])) &&
    FACTS.visits.metrics.includes(metric)
    ? { ...input, from: "visits", by: ["country"], measures: [metric] }
    : undefined;
}

/** A ready figure, whole, by time, or by one group. */
async function reportQuery(
  id: string,
  from: string,
  input: Json,
  source: DataSource,
  context: object,
  lookup: CardLookup,
): Promise<BuiltQuery> {
  const report = DATA_DEFINITIONS[from];
  if (!report || from === "calculated")
    return refuse(
      `There is no data "${from}". Use ${Object.keys(FACTS).join(", ")}, or a report: ${Object.keys(
        DATA_DEFINITIONS,
      )
        .filter((name) => name !== "calculated")
        .join(", ")}.`,
    );
  const by = textsOf(input.by, "by");
  const word = by[0] === undefined ? undefined : reportGroup(from, by[0]);
  assertShared(lookup.details, /^geo\.(?:region|city)$/.test(word ?? ""));
  if (by.length > 1)
    refuse(
      `${from} takes one "by". For more use "from":"visits", or read it with cli, e.g. traffic --by day --and channel, and draw that result: "data":[{"result":"r3"}].`,
    );
  const names = new Map([
    [from, "value"],
    [from.split(".").at(-1)!, "value"],
  ]);
  const semanticParams: Record<string, string> = {};
  let shape = report.shapes[0]!;
  if (shape === "cohort-matrix")
    semanticParams.granularity = word === "day" ? "day" : "week";
  else if (shape === "scalar" && word !== undefined) {
    if (TIME_WORDS.has(word)) {
      shape = "time-series";
      for (const alias of TIME_WORDS) names.set(alias, "time");
    } else if (word === "hour_of_week") shape = "matrix";
    else {
      shape = "category-series";
      if (/hour|week/i.test(word))
        refuse(
          `${from} cannot be grouped by "${word}". For hours and weekdays use "by":"hour_of_week" with the chart heatmap.`,
        );
      if (
        !definitionsForShape(shape, source.type).some(
          (other) => other.id === from,
        )
      )
        refuse(
          `${from} cannot be grouped by "${word}". It takes no "by"${report.shapes.includes("time-series") ? ' or "by":"day"' : ""}.`,
        );
      semanticParams.dimension = word;
      names.set(word, "category").set(word.split(".").at(-1)!, "category");
    }
  }
  if (report.params?.includes("statistic")) {
    semanticParams.statistic =
      typeof input.statistic === "string" ? input.statistic : "p75";
    names.set(semanticParams.statistic, "value");
  }
  const sourceParams: Record<string, string> = {};
  for (const kind of ["goal", "funnel"] as const)
    if (report.params?.includes(kind)) {
      const name = input[kind];
      sourceParams[`${kind}Id`] = await lookup.definition(
        kind,
        typeof name === "string"
          ? name
          : refuse(`${from} needs "${kind}": the name of a saved ${kind}.`),
        source,
      );
    }
  return {
    id,
    names,
    interval: isInterval(word) ? word : undefined,
    extra:
      shape === "category-series"
        ? ["views", "visitors", "sessions"]
        : undefined,
    query: fixed(id, source, from, shape, {
      semanticParams,
      sourceParams,
      context,
    }),
  };
}

/** One entry of `data` as a query of a dashboard. */
export async function buildQuery(
  entry: unknown,
  index: number,
  card: Json,
  lookup: CardLookup,
): Promise<BuiltQuery> {
  if (!isObject(entry) || typeof entry.from !== "string")
    return refuse(
      `Each entry of "data" says what to read with "from": ${Object.keys(FACTS).join(", ")}, or a report such as performance.lcp. To draw a result use {"result":"r3"}. Rows cannot be written by hand; use a table in the text for those.`,
    );
  onlyKeys(entry, DATA_KEYS, "data");
  const input = channelReport(entry) ?? { ...entry, from: entry.from };
  const rows =
    eventQuery(input.from, input) ??
    trafficQuery(input.from, input) ??
    (card.chart === "geo-map" ? mapQuery(input.from, input) : undefined);
  if (rows) {
    const built = await buildQuery(rows, index, card, lookup);
    return {
      ...built,
      names: new Map([
        ...built.names,
        ["geo.country", "country"],
        ["category", "country"],
        ["value", textsOf(rows.measures, "measures")[0]!],
        ...textsOf(input.by, "by").flatMap((word, i): [string, string][] => {
          const field = built.names.get(String(listOf(rows.by)[i]));
          return field ? [[word, field]] : [];
        }),
      ]),
    };
  }
  const { from } = input;
  const id = typeof input.id === "string" ? idOf(input.id) : `q${index + 1}`;
  // One site is no comparison of sites.
  const source = lookup.source(
    input.site ??
      card.site ??
      (listOf(input.by).includes("site") ? "all" : undefined),
  );
  const compare = input.compare ?? card.compare;
  const context = {
    filterDsl: await lookup.filter(input.filter ?? card.filter, source),
    ...(typeof input.range === "string" && {
      range: { preset: "custom" as const, ...lookup.range(input.range) },
    }),
    ...((compare === true || compare === "prev") && {
      comparison: "previous" as const,
    }),
  };
  return Object.hasOwn(FACTS, from)
    ? factQuery(
        id,
        from as FactName,
        input,
        source,
        context,
        lookup,
        card.range,
      )
    : reportQuery(id, from, input, source, context, lookup);
}

/** What each card takes at most, with the checks of access and of names. */
export const cardQueries = (cards: unknown): number[] =>
  listOf(cards)
    .filter(isObject)
    .map((card) =>
      Math.min(
        40,
        listOf(card.data).reduce<number>(
          (sum, data) =>
            sum + ((isObject(data) && data.compare) || card.compare ? 7 : 4),
          // A ranking of its own, and then only the largest again.
          listOf(card.steps).some((step) => isObject(step) && "top" in step)
            ? 24
            : 2,
        ),
      ),
    );
