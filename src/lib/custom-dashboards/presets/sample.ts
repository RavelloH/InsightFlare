import { executeCanvasCardTransforms } from "@/lib/analytics/canvas-transforms";
import {
  type DatasetColumn,
  type DatasetRow,
  type DatasetTable,
  type DatasetValue,
  datasetValue,
  type TypedDataset,
} from "@/lib/analytics/dataset";
import type { DataSource } from "@/lib/custom-dashboards/contract/config";
import type {
  DashboardCardV2,
  DashboardQueryV2,
} from "@/lib/custom-dashboards/contract/config-v2";
import {
  type CanvasDatasetSchema,
  inferCanvasCardSchema,
} from "@/lib/custom-dashboards/query/canvas-card-schema";
import { adaptFixedDataset } from "@/lib/custom-dashboards/query/canvas-fixed-dataset";

import type {
  CardPresetDefinition,
  CardPresetValue,
  CardPresetValues,
} from "./types";

/**
 * Made-up figures for a preset that has no source yet, so that a gallery can
 * show the card itself instead of a picture of its chart type. Only the rows
 * are invented: the columns come from the card's own schema, the steps really
 * run, and the ordinary renderer draws the result. Every dataset is marked as
 * mock, which the renderer says on the card. Nothing here is ever saved, and
 * the same card always gets the same figures.
 */
const DAY = 86_400_000;
/** A Monday, so that weeks and weekdays line up the same way everywhere. */
const END = Date.UTC(2026, 5, 1);
const WINDOW = { fromMs: END - 28 * DAY, toMs: END, timeZone: "UTC" };

/** Names and codes that need no translation, most frequent first. */
const VOCABULARY: readonly (readonly [RegExp, readonly string[]])[] = [
  [/channel/i, ["organic_search", "direct", "social", "referral", "email"]],
  [/campaign/i, ["spring-sale", "newsletter-12", "launch", "webinar"]],
  [/medium/i, ["cpc", "email", "social"]],
  [/link|referrerUrl/i, ["https://google.com/", "https://github.com/"]],
  [
    /domain|referrerHost|utmSource|source\.name/i,
    ["google.com", "github.com", "news.ycombinator.com", "bing.com", "x.com"],
  ],
  [/browser/i, ["Chrome", "Safari", "Edge", "Firefox", "Opera"]],
  [/osVersion|"os"/i, ["Windows 11", "iOS 18", "macOS 15", "Android 15"]],
  [/deviceType/i, ["desktop", "mobile", "tablet"]],
  [/language/i, ["en-US", "zh-CN", "de-DE", "ja-JP", "fr-FR"]],
  [/screen/i, ["1920x1080", "390x844", "2560x1440", "1440x900"]],
  [/country|location/i, ["US", "DE", "CN", "JP", "GB", "FR", "BR", "IN"]],
  [/continent/i, ["NA", "EU", "AS", "SA"]],
  [/region/i, ["California", "Bavaria", "Tokyo", "Zhejiang"]],
  [/city/i, ["San Francisco", "Berlin", "Tokyo", "Hangzhou", "London"]],
  [/timezone/i, ["America/New_York", "Europe/Berlin", "Asia/Tokyo"]],
  [/organization/i, ["Example Telecom", "Example Net", "Example Cloud"]],
  [/event\.source/i, ["browser", "server"]],
  [/event|"name"/i, ["signup", "add_to_cart", "search", "share"]],
  [/title/i, ["Home", "Pricing", "Docs", "Blog", "About"]],
  [/hostname/i, ["example.com", "docs.example.com"]],
  [/"property"/i, ["pro", "free", "team"]],
  [/site/i, ["example.com", "shop.example.com", "blog.example.com"]],
];
const PATHS = ["/", "/pricing", "/docs", "/blog", "/about", "/changelog"];

/** The same number from 0 to 1 for the same words, every time. */
function noise(...parts: readonly (string | number)[]) {
  let hash = 2_166_136_261;
  for (const char of parts.join("\u0000"))
    hash = Math.imul(hash ^ char.charCodeAt(0), 16_777_619);
  hash = Math.imul(hash ^ (hash >>> 15), 0x85_eb_ca_6b);
  return ((hash ^ (hash >>> 13)) >>> 0) / 4_294_967_296;
}

function periods(grain: string | undefined, days: number): readonly number[] {
  if (grain === "month")
    return Array.from({ length: 12 }, (_, i) => Date.UTC(2025, 6 + i, 1));
  const [step, count] =
    grain === "week"
      ? [7 * DAY, 12]
      : grain === "hour"
        ? [DAY / 24, 48]
        : [DAY, days];
  return Array.from({ length: count }, (_, i) => END - (count - i) * step);
}

function vocabulary(column: DatasetColumn) {
  const about = `${column.dimensionIdentity ?? ""} ${column.semanticType ?? ""}`;
  return VOCABULARY.find(([name]) => name.test(about))?.[1] ?? PATHS;
}

interface Cell {
  /** Which query of the card, and which of its measures. */
  readonly query: number;
  readonly measure: number;
  /** The part of everything this row stands for. */
  readonly weight: number;
  readonly scale: number;
  readonly seed: string;
}

/** A believable figure: counts split by row, everything else varies around
 * a level of its own kind. Later measures of one kind stay on one side of the
 * earlier ones, as visitors do of views and p95 does of p75. */
function figure(column: DatasetColumn, cell: Cell) {
  const { query, measure, weight, scale, seed } = cell;
  const about = `${column.aggregation ?? ""} ${column.id}`;
  const vary = 0.88 + 0.24 * noise(seed, column.unit ?? "");
  const later = query + measure;
  if (column.aggregation === "realtime.active-visitors") return 23;
  if (column.type === "integer" || column.additivity === "additive")
    return Math.round(9_200 * weight * scale * vary * 0.62 ** later);
  const rising = vary * (0.7 + 0.35 * later);
  if (/per-session|perSession/i.test(about)) return 2.4 * vary;
  if (/cls/i.test(about)) return 0.09 * rising;
  if (/goal|conversion/i.test(about)) return 0.042 * vary;
  if (column.unit === "ratio" || column.unit === "percent")
    return Math.min(0.92, 0.44 * vary * 0.8 ** later);
  if (/performance/.test(about))
    return Math.round(
      (/inp/.test(about) ? 190 : /ttfb/.test(about) ? 520 : 2_100) * rising,
    );
  if (column.unit === "ms") return Math.round(41_000 * rising);
  return Math.round(48 * rising * 10) / 10;
}

/** Bars of a distribution: low, a peak early on, then a long tail. */
const shape = (index: number, count: number) => {
  const at = (index + 0.5) / count;
  return at * Math.exp(-4.2 * at) * 4.2 * Math.E;
};

function binnedRows(
  columns: readonly DatasetColumn[],
  base: readonly (readonly [string, DatasetValue])[],
): DatasetRow[] {
  const bins = columns.filter(({ type }) => type === "interval");
  const count = bins.length > 1 ? 8 : 12;
  const width = bins[0]?.unit === "ms" ? 15_000 : 10;
  const interval = (index: number) =>
    datasetValue({
      lower: index * width,
      upper: (index + 1) * width,
      upperInclusive: index === count - 1,
    });
  const weights = Array.from({ length: count }, (_, i) => shape(i, count));
  const whole = weights.reduce((sum, weight) => sum + weight, 0);
  const at =
    bins.length > 1
      ? weights.flatMap((_, x) => weights.map((__, y) => [x, y] as const))
      : weights.map((_, x) => [x] as const);
  let cumulative = 0;
  return at.map((indexes) => {
    const [x = 0, y] = indexes;
    // Two properties that rise together, rather than independent ones.
    const near = y === undefined ? 1 : Math.exp(-((x - y) ** 2) / 4);
    const share = (weights[x]! / whole) * near;
    cumulative += share;
    const keys = indexes.map(interval);
    const named = bins.map(({ id }, i) => [id, keys[i]!] as const);
    const values = columns.flatMap((column) => {
      if (column.role === "dimension") return [];
      const value = column.id.endsWith("_frequency")
        ? Math.round(share * 2_400)
        : column.id.endsWith("_cumulative_ratio")
          ? Math.min(1, cumulative)
          : column.id.endsWith("_value")
            ? (x + (column.aggregation === "cdf" ? 1 : 0.5)) * width
            : share / width;
      return [[column.id, datasetValue(value)] as const];
    });
    return {
      key: [...base.map(([, value]) => value), ...keys],
      values: Object.fromEntries([...base, ...named, ...values]),
    };
  });
}

function sampleRows(
  { columns, grain }: Extract<CanvasDatasetSchema, { status: "known" }>,
  query: number,
  days: number,
  scale: number,
): DatasetRow[] {
  const dimensions = columns.filter(
    ({ role, semanticType, type }) =>
      role === "dimension" &&
      semanticType !== "display-label" &&
      type !== "interval",
  );
  const measures = columns.filter(({ role }) => role === "measure");
  let rows: { values: [string, DatasetValue][]; weight: number }[] = [
    { values: [], weight: 1 },
  ];
  for (const column of dimensions) {
    const time = column.type === "instant";
    const options: readonly (string | number)[] = time
      ? periods(grain, days)
      : column.semanticType === "day-of-week"
        ? [0, 1, 2, 3, 4, 5, 6]
        : column.semanticType === "hour-of-day"
          ? Array.from({ length: 24 }, (_, hour) => hour)
          : column.type === "string"
            ? vocabulary(column)
            : [1, 2, 3, 4, 5, 6, 7, 8];
    const weights = options.map((option, index) => {
      if (time)
        return (
          (0.8 + (0.4 * index) / options.length) *
          (grain === "day" && index % 7 > 4 ? 0.66 : 1) *
          (0.9 + 0.2 * noise(option))
        );
      if (column.semanticType === "hour-of-day")
        return 0.15 + Math.exp(-((index - 14) ** 2) / 26);
      if (column.semanticType === "day-of-week")
        return index === 0 || index === 6 ? 0.55 : 1;
      return 1 / (index + 1) ** 0.85;
    });
    const whole = weights.reduce((sum, weight) => sum + weight, 0);
    rows = rows.flatMap((row) =>
      options.map((option, index) => ({
        values: [...row.values, [column.id, datasetValue(option)]],
        weight: (row.weight * weights[index]!) / whole,
      })),
    );
  }
  const labels = columns.filter(
    ({ semanticType }) => semanticType === "display-label",
  );
  return rows.flatMap(({ values, weight }) => {
    if (columns.some(({ type }) => type === "interval"))
      return binnedRows(columns, values);
    const key = values.map(([, value]) => value);
    const seed = JSON.stringify(key);
    return [
      {
        key,
        values: Object.fromEntries([
          ...values,
          ...labels.map(({ id }) => [id, key[0]!]),
          ...measures.map((column, measure) => [
            column.id,
            datasetValue(
              figure(column, { query, measure, weight, scale, seed }),
            ),
          ]),
        ]) as DatasetRow["values"],
      },
    ];
  });
}

const FUNNEL = [1, 0.62, 0.41, 0.23];
/** A funnel and a retention table keep a richer shape than rows. */
function sampleBusiness(
  query: Exclude<DashboardQueryV2, { kind: "explore" }>,
  scale: number,
): TypedDataset | undefined {
  const read = (body: object, fromMs = WINDOW.fromMs): TypedDataset => {
    const dataset = adaptFixedDataset(query.id, {
      definitionId: query.definitionId,
      shape: query.shape,
      status: "ok",
      meta: { source: "mock", approximateVisitors: false },
      ...body,
    });
    const window = { ...WINDOW, fromMs };
    return { ...dataset, metadata: { ...dataset.metadata, window } };
  };
  if (query.shape === "ordered-steps") {
    const count = (index: number) => Math.round(4_800 * scale * FUNNEL[index]!);
    return read({
      progressionScope: "session",
      steps: FUNNEL.map((rate, index) => ({
        stepId: String(index + 1),
        label: PATHS[index],
        index,
        progression: {
          count: count(index),
          conversionRate: rate,
          stepConversionRate: index ? rate / FUNNEL[index - 1]! : 1,
          dropOffCount: index ? count(index - 1) - count(index) : 0,
          dropOffRate: index ? 1 - rate / FUNNEL[index - 1]! : 0,
        },
      })),
      summary: {
        totalProgressions: count(0),
        convertedProgressions: count(FUNNEL.length - 1),
        overallConversionRate: FUNNEL.at(-1),
        largestDropOffStepIndex: FUNNEL.length - 1,
      },
    });
  }
  if (query.shape !== "cohort-matrix") return undefined;
  const granularity =
    query.semanticParams.granularity === "day" ? "day" : "week";
  const starts = periods(granularity, 12).slice(-8);
  const cohorts = {
    granularity,
    cohorts: starts.map((bucket, index) => {
      const size = Math.round((620 + 260 * noise(bucket)) * scale);
      return {
        bucket,
        size,
        periods: starts.slice(index).map((_, age) => {
          const visitors = age
            ? Math.round(
                (size * (0.34 + 0.06 * noise(bucket, age))) / age ** 0.5,
              )
            : size;
          return { index: age, visitors, rate: visitors / size };
        }),
      };
    }),
  };
  return read(cohorts, starts[0]);
}

function sampleDataset(
  card: DashboardCardV2,
  query: DashboardQueryV2,
  schema: Extract<CanvasDatasetSchema, { status: "known" }>,
  scale: number,
): TypedDataset {
  const business =
    query.kind === "explore" ? undefined : sampleBusiness(query, scale);
  if (business) return business;
  const calendar =
    card.visualization.mode === "preset" &&
    card.visualization.presetId === "calendar-heatmap";
  // Reports follow the dashboard's interval, which is a day here.
  const known = { ...schema, grain: schema.grain ?? "day" };
  const rows = sampleRows(
    known,
    card.queries.indexOf(query),
    calendar ? 182 : 28,
    scale,
  );
  const additive = schema.columns.filter(
    ({ additivity }) => additivity === "additive",
  );
  const sum = (id: string) =>
    rows.reduce((total, row) => {
      const cell = row.values[id];
      return total + (cell?.kind === "value" ? Number(cell.value) : 0);
    }, 0);
  const single = rows.length === 1 && !rows[0]!.key.length;
  const live = query.kind === "realtime";
  const breakdown =
    query.kind !== "explore" && query.shape === "category-series";
  return {
    id: query.id,
    kind: "table",
    columns: schema.columns,
    rows,
    ...(single
      ? { totals: rows[0]!.values }
      : additive.length
        ? {
            totals: Object.fromEntries(
              additive.map(({ id }) => [id, datasetValue(sum(id))]),
            ),
          }
        : {}),
    metadata: {
      factSource: query.kind === "explore" ? query.definition.source : "fixed",
      precision: "exact",
      completeness: "complete",
      provenance: "mock",
      // Who is online belongs to this moment, not to the range.
      ...(live ? { realtimeLive: true } : { window: WINDOW }),
      grain: known.grain,
      observedPeriods: { untilMs: END },
      ...(single
        ? { totalBasis: "scalar" as const }
        : additive.length
          ? {
              totalBasis: "computed" as const,
              additivePartitionFields: additive.map(({ id }) => id),
            }
          : {}),
      ...(breakdown
        ? {
            categoryShare: {
              basis: "all-views" as const,
              denominator: Math.max(1, sum("value")),
            },
          }
        : {}),
    },
  } satisfies DatasetTable;
}

export interface CardSample {
  readonly datasets: readonly TypedDataset[];
  readonly reference: readonly TypedDataset[];
  readonly issues: readonly string[];
}

/** What the card would show, over the made-up figures. */
export function sampleCardData(card: DashboardCardV2): CardSample {
  const schemas = inferCanvasCardSchema(card);
  const read = (queries: readonly DashboardQueryV2[], scale: number) =>
    queries.flatMap((query) => {
      const schema = schemas.get(query.id);
      return schema?.status === "known"
        ? [sampleDataset(card, query, schema, scale)]
        : [];
    });
  const { current, reference } = executeCanvasCardTransforms(
    read(card.queries, 1),
    read(
      card.queries.filter(({ context }) => context.comparison === "previous"),
      0.84,
    ),
    card.transforms,
  );
  // A step's output no longer names its origin; here all of it is made up.
  const mock = (datasets: readonly TypedDataset[] = []) =>
    datasets.map((dataset) => ({
      ...dataset,
      metadata: { ...dataset.metadata, provenance: "mock" as const },
    }));
  return {
    datasets: mock(current.datasets),
    reference: mock(reference?.datasets),
    issues: current.issues.map(({ code, message }) => code + ": " + message),
  };
}

const SAMPLE_SITES = ["example.com", "shop.example.com"];
/** Stand-ins for the answers only a user can give. */
export function samplePresetAnswers({
  params,
}: Pick<CardPresetDefinition, "params">): CardPresetValues {
  return Object.fromEntries(
    params.flatMap((param): [string, CardPresetValue][] => {
      switch (param.kind) {
        case "choice":
          return [[param.id, param.initial]];
        case "number":
          return [[param.id, param.initial ?? 120]];
        case "source": {
          const [first, second] = SAMPLE_SITES as [string, string];
          const kind = param.accepts[0];
          return [
            [
              param.id,
              kind === "team"
                ? { type: "team", teamId: "sample" }
                : kind === "sites"
                  ? { type: "sites", siteIds: [first, second] }
                  : {
                      type: "site",
                      siteId: param.id === "baseline" ? second : first,
                    },
            ],
          ];
        }
        case "event":
          return [[param.id, "custom:signup"]];
        case "property":
          return [[param.id, "/" + param.id]];
        default:
          return [[param.id, "sample"]];
      }
    }),
  );
}

/** What a stand-in source is called. */
export const sampleSourceName = (source: DataSource) =>
  source.type === "site"
    ? source.siteId
    : source.type === "sites"
      ? source.siteIds.join(" + ")
      : "Team";
