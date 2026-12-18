/**
 * TEMPORARY development pages. They show card states and options that the
 * "All card types" pages leave out: empty, error and unavailable cards,
 * comparison on every kind of card, the remaining option values, colour and
 * number-format overrides, and optional fields (a second value, targets read
 * from a field, several series, a colour field and three-level hierarchies).
 *
 * To remove them: delete this file and the one line in
 * canvas-showcases.ts that spreads `canvasDevFixtures(cards)`.
 */
import {
  type DashboardCardV2,
  type DashboardConfigV2,
  dashboardConfigV2Schema,
} from "@/lib/custom-dashboards/contract/config-v2";
import type { CardSize } from "@/lib/custom-dashboards/contract/sizes";

import {
  canvasCard,
  canvasCount,
  canvasEventQuery,
  canvasNumeric,
  canvasProperty,
  canvasTime,
} from "./canvas-showcase-helpers";

type Preset = Extract<DashboardCardV2["visualization"], { mode: "preset" }>;

interface DevFixture {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly config: DashboardConfigV2;
}

const prefix = "00000000-0000-4000-8000-00000000c";
const DESCRIPTION =
  "Temporary development page. Remove canvas-dev-fixtures.ts to drop it.";
/** No demo observation carries this event, so queries for it return no rows. */
const NO_EVENT = "custom:temp-dev-never-recorded";
/** The demo has no such site, so every read for it is refused. */
const MISSING_SITE = "demo-site-temp-dev-missing";
const durationField = {
  kind: "property",
  path: "/durationMs",
  valueType: "number",
} as const;
const durationEdges = [0, 100, 250, 500, 1000, 2000, 3500];

const model = canvasProperty("model", "/model", "string");
const source = {
  id: "source",
  field: { kind: "event", field: "source" },
} as const;
const count = canvasCount();
const byDimension = (dimension: typeof model | typeof source) =>
  canvasEventQuery({
    dimensions: [canvasTime(), dimension],
    interval: "day",
    measures: [count],
  });
const threeMeasures = canvasEventQuery({
  dimensions: [canvasTime()],
  interval: "day",
  measures: [
    count,
    { id: "models", operation: "count_distinct", field: model.field },
    { id: "sources", operation: "count_distinct", field: source.field },
  ],
});
const smallOnRight = ["models", "sources"].map((fieldId) => ({
  ref: { datasetId: "q", fieldId },
  style: { axis: "right" as const },
}));

function preset(card: DashboardCardV2): Preset {
  if (card.visualization.mode !== "preset")
    throw Error("Canvas dev fixture needs a preset card");
  return card.visualization;
}

function pick(cards: readonly DashboardCardV2[], id: string): DashboardCardV2 {
  const card = cards.find((entry) => entry.id === id);
  if (!card) throw Error("Unknown Canvas dev fixture card " + id);
  return card;
}

function variant(
  card: DashboardCardV2,
  id: string,
  title: string,
  options: Preset["options"] = {},
  overrides?: Preset["overrides"],
): DashboardCardV2 {
  const visual = preset(card);
  return {
    ...card,
    id,
    title,
    visualization: {
      ...visual,
      options: { ...visual.options, ...options },
      overrides: overrides ?? visual.overrides,
    },
  };
}

/** Same card reading an event that is never recorded, so it has no rows. */
function empty(card: DashboardCardV2, id: string): DashboardCardV2 {
  return {
    ...card,
    id,
    title: card.title + " / empty",
    queries: card.queries.map((query) =>
      query.kind === "explore" && "eventTargets" in query.definition
        ? {
            ...query,
            definition: { ...query.definition, eventTargets: [NO_EVENT] },
          }
        : query,
    ),
  };
}

/** Same card with its first binding pointing at a field no query returns. */
function broken(card: DashboardCardV2, id: string): DashboardCardV2 {
  const visual = preset(card);
  const [role, fields] = Object.entries(visual.bindings)[0] ?? [];
  if (!role || !fields?.[0]) throw Error("Canvas dev fixture needs bindings");
  return {
    ...card,
    id,
    title: card.title + " / error",
    visualization: {
      ...visual,
      bindings: {
        ...visual.bindings,
        [role]: [{ ...fields[0], fieldId: "missingField" }, ...fields.slice(1)],
      },
    },
  };
}

/** Same card reading a site the demo does not have: "unavailable". */
function unavailable(card: DashboardCardV2, id: string): DashboardCardV2 {
  return {
    ...card,
    id,
    title: card.title + " / unavailable",
    queries: card.queries.map((query) =>
      query.source.type === "site"
        ? { ...query, source: { type: "site", siteId: MISSING_SITE } }
        : query,
    ),
  };
}

/** Explicit style overrides, one entry per field of dataset "q". */
function styled(
  styles: Readonly<
    Record<string, NonNullable<Preset["overrides"]>[number]["style"]>
  >,
  datasetId = "q",
): Preset["overrides"] {
  return Object.entries(styles).map(([fieldId, style]) => ({
    ref: { datasetId, fieldId },
    style,
  }));
}

/** A duration statistic split by event source. */
function durationStatistic(operation: "histogram" | "density") {
  return canvasEventQuery({
    dimensions: [source],
    measures: [],
    statistics: [
      { id: "stat", field: durationField, operation, edges: durationEdges },
    ],
  });
}

function series(
  presetId: "line" | "area" | "time-bar",
  id: string,
  title: string,
  dimension: typeof model | typeof source,
  options: Preset["options"] = {},
): DashboardCardV2 {
  return {
    ...canvasCard(
      presetId,
      title,
      [byDimension(dimension)],
      { time: ["time"], value: ["count"], series: [dimension.id] },
      { options },
    ),
    id,
  };
}

/** Several value fields on one time axis: each gets its own comparison line. */
function measures(
  presetId: "line" | "area" | "time-bar",
  id: string,
  title: string,
  fields: readonly string[],
  options: Preset["options"] = {},
  overrides: Preset["overrides"] = [],
): DashboardCardV2 {
  return {
    ...canvasCard(
      presetId,
      title,
      [threeMeasures],
      { time: ["time"], value: fields },
      { options, overrides },
    ),
    id,
  };
}

function page(
  id: string,
  name: string,
  layout: readonly (readonly [DashboardCardV2, CardSize])[],
  comparison: "off" | "previous" = "off",
): DevFixture {
  return {
    id: prefix + id,
    name,
    description: DESCRIPTION,
    config: dashboardConfigV2Schema.parse({
      version: 2,
      defaults: { range: { preset: "7d" }, comparison: { mode: comparison } },
      cards: layout.map(([card]) => card),
      layout: {
        baseColumns: 6,
        items: layout.map(([card, size]) => ({ cardId: card.id, size })),
      },
    }),
  };
}

export function canvasDevFixtures(
  cards: readonly DashboardCardV2[],
): DevFixture[] {
  const card = (id: string) => pick(cards, id);
  const metricList = card("metric-list");
  const listOverrides = preset(metricList).overrides;
  const durationRef = { datasetId: "q", fieldId: "averageDuration" };
  const lowerIsBetter = [
    ...listOverrides.map((entry) =>
      entry.ref.datasetId === durationRef.datasetId &&
      entry.ref.fieldId === durationRef.fieldId
        ? { ...entry, style: { ...entry.style, polarity: "negative-up" } }
        : entry,
    ),
    ...(listOverrides.some(
      ({ ref }) =>
        ref.datasetId === durationRef.datasetId &&
        ref.fieldId === durationRef.fieldId,
    )
      ? []
      : [{ ref: durationRef, style: { polarity: "negative-up" } }]),
  ] as Preset["overrides"];

  const states = page("301", "TEMP · Card states", [
    [empty(card("line"), "line_empty"), "bigCube"],
    [empty(card("category-bar"), "category-bar_empty"), "bigCube"],
    [empty(card("pie"), "pie_empty"), "bigCube"],
    [empty(card("time-bar"), "time-bar_empty"), "fat"],
    [empty(card("ranking"), "ranking_empty"), "fat"],
    [empty(card("table"), "table_empty"), "fat"],
    [broken(card("line"), "line_error"), "bigCube"],
    [broken(card("category-bar"), "category-bar_error"), "bigCube"],
    [broken(card("pie"), "pie_error"), "bigCube"],
    [broken(card("metric"), "metric_error"), "fat"],
    [broken(card("ranking"), "ranking_error"), "fat"],
    [broken(card("table"), "table_error"), "fat"],
    [unavailable(card("line"), "line_unavailable"), "bigCube"],
    [unavailable(card("geo-map"), "geo-map_unavailable"), "bigCube"],
    [unavailable(card("funnel"), "funnel_unavailable"), "bigCube"],
    [unavailable(card("metric"), "metric_unavailable"), "fat"],
    [unavailable(card("ranking"), "ranking_unavailable"), "fat"],
    [unavailable(card("table"), "table_unavailable"), "fat"],
    [broken(card("geo-map"), "geo-map_error"), "bigCube"],
    [broken(card("heatmap"), "heatmap_error"), "bigCube"],
    [broken(card("funnel"), "funnel_error"), "bigCube"],
    [broken(card("retention"), "retention_error"), "bigCube"],
    [broken(card("treemap"), "treemap_error"), "bigCube"],
    [broken(card("scatter"), "scatter_error"), "bigCube"],
    [empty(card("heatmap"), "heatmap_empty"), "bigCube"],
    [empty(card("treemap"), "treemap_empty"), "bigCube"],
    [empty(card("scatter"), "scatter_empty"), "bigCube"],
    [empty(card("gauge"), "gauge_empty"), "fat"],
    [empty(card("bullet"), "bullet_empty"), "fat"],
    [empty(card("progress"), "progress_empty"), "fat"],
  ]);

  const compared = (id: string) =>
    variant(card(id), id + "_compare", card(id).title);

  const comparisons = page(
    "302",
    "TEMP · Comparisons",
    [
      [
        variant(card("line"), "line_compare", "Daily runs / previous period"),
        "bigCube",
      ],
      [
        measures(
          "line",
          "line_two_compare",
          "Runs and distinct models / previous period",
          ["count", "models"],
          {},
          smallOnRight,
        ),
        "bigCube",
      ],
      [
        measures(
          "line",
          "line_three_compare",
          "Runs, models and sources / previous period",
          ["count", "models", "sources"],
          {},
          smallOnRight,
        ),
        "bigCube",
      ],
      [variant(card("metric"), "metric_compare", card("metric").title), "fat"],
      [
        variant(
          metricList,
          "metric-list_polarity",
          "Lower latency is better",
          {},
          lowerIsBetter,
        ),
        "fat",
      ],
      [
        measures(
          "time-bar",
          "time-bar_two_compare",
          "Runs and distinct models / grouped bars",
          ["count", "models"],
          { stack: "grouped" },
          smallOnRight,
        ),
        "fat",
      ],
      [
        variant(
          card("category-bar"),
          "category-bar_compare",
          card("category-bar").title,
        ),
        "bigCube",
      ],
      [
        measures(
          "area",
          "area_two_compare",
          "Runs and distinct models / area",
          ["count", "models"],
          {},
          smallOnRight,
        ),
        "bigCube",
      ],
      [
        variant(card("time-bar"), "time-bar_compare", card("time-bar").title),
        "bigCube",
      ],
      [compared("table"), "bigCube"],
      [compared("ranking"), "bigCube"],
      [compared("funnel"), "bigCube"],
      [compared("pie"), "bigCube"],
      [compared("heatmap"), "bigCube"],
      [compared("treemap"), "bigCube"],
      [compared("gauge"), "fat"],
      [compared("bullet"), "fat"],
      [compared("progress"), "fat"],
      [compared("donut"), "cube"],
      [compared("waffle"), "cube"],
      [compared("ratio-bar"), "cube"],
      [compared("radar"), "cube"],
      [compared("lollipop"), "cube"],
      [compared("sunburst"), "cube"],
    ],
    "previous",
  );

  const options = page("303", "TEMP · Remaining options", [
    [
      variant(card("line"), "line_step", "Daily runs / step line", {
        interpolation: "step",
      }),
      "bigCube",
    ],
    [
      measures(
        "line",
        "line_line-styles",
        "Runs and distinct models / dashed and dotted",
        ["count", "models"],
        {},
        [
          {
            ref: { datasetId: "q", fieldId: "count" },
            style: { lineStyle: "dash" },
          },
          {
            ref: { datasetId: "q", fieldId: "models" },
            style: { lineStyle: "dot", axis: "right" },
          },
        ],
      ),
      "bigCube",
    ],
    [
      measures(
        "line",
        "line_legacy-palette",
        "Runs, models and sources / old palette",
        ["count", "models", "sources"],
        { legacyPalette: true },
        smallOnRight,
      ),
      "bigCube",
    ],
    [
      measures(
        "time-bar",
        "time-bar_legacy-palette",
        "Runs and distinct models / old palette",
        ["count", "models"],
        { legacyPalette: true, stack: "grouped" },
        smallOnRight,
      ),
      "bigCube",
    ],
    [
      variant(
        card("time-bar"),
        "time-bar_no-labels",
        "Daily runs / labels off",
        { labels: "never" },
      ),
      "fat",
    ],
    [
      series(
        "line",
        "line_legend-shown",
        "Daily runs by source / legend on",
        source,
        { legend: "show" },
      ),
      "fat",
    ],
    [
      variant(
        card("category-bar"),
        "category-bar_no-labels",
        "Runs by model / labels off",
        { labels: "never" },
      ),
      "fat",
    ],
    [
      variant(card("area"), "area_step", "Daily runs / step area", {
        interpolation: "step",
      }),
      "fat",
    ],
  ]);

  const tokens = canvasNumeric("totalTokens", "sum", "/tokens");
  const averageDuration = canvasNumeric(
    "averageDuration",
    "avg",
    "/durationMs",
  );
  const totals = canvasEventQuery({
    measures: [count, averageDuration, tokens],
  });
  const funnel = card("funnel");
  const colours = page("304", "TEMP · Colours and formats", [
    [
      measures(
        "line",
        "line_colours",
        "Runs, models and sources / slot 3, positive, secondary-3",
        ["count", "models", "sources"],
        {},
        styled({
          count: { color: { kind: "seriesSlot", slot: 3 } },
          models: {
            axis: "right",
            color: { kind: "semanticRole", role: "positive" },
          },
          sources: {
            axis: "right",
            color: {
              kind: "approvedThemeToken",
              token: "chart-secondary-3",
            },
          },
        }),
      ),
      "bigCube",
    ],
    [
      variant(
        card("lollipop"),
        "lollipop_colour",
        "Runs by model / negative colour",
        {},
        styled({
          count: { color: { kind: "semanticRole", role: "negative" } },
        }),
      ),
      "bigCube",
    ],
    [
      variant(
        funnel,
        "funnel_formats",
        "Signup funnel / compact and percent",
        {},
        styled(
          {
            count: { format: "compact" },
            conversion: { format: "percent", decimals: 2 },
          },
          "data",
        ),
      ),
      "bigCube",
    ],
    [
      variant(
        card("time-bar"),
        "time-bar_colour",
        "Daily runs / secondary-2 token",
        {},
        styled({
          count: {
            color: { kind: "approvedThemeToken", token: "chart-secondary-2" },
          },
        }),
      ),
      "fat",
    ],
    [
      variant(
        card("area"),
        "area_colour",
        "Daily runs / slot 1",
        {},
        styled({ count: { color: { kind: "seriesSlot", slot: 1 } } }),
      ),
      "fat",
    ],
    [
      {
        ...canvasCard(
          "metric",
          "Tokens / compact",
          [totals],
          { value: ["totalTokens"] },
          { overrides: styled({ totalTokens: { format: "compact" } }) },
        ),
        id: "metric_compact",
      },
      "fat",
    ],
    [
      {
        ...canvasCard(
          "metric-list",
          "Full, compact and 2 decimals",
          [totals],
          { values: ["count", "totalTokens", "averageDuration"] },
          {
            overrides: styled({
              count: { label: "Runs / full", format: "full" },
              totalTokens: { label: "Tokens / compact", format: "compact" },
              averageDuration: {
                label: "Mean duration / 2 decimals",
                format: "decimal",
                decimals: 2,
              },
            }),
          },
        ),
        id: "metric-list_formats",
      },
      "fat",
    ],
    [
      {
        ...canvasCard(
          "metric-list",
          "Integer, full and duration",
          [totals],
          { values: ["count", "totalTokens", "averageDuration"] },
          {
            overrides: styled({
              count: { label: "Runs / integer", format: "integer" },
              totalTokens: { label: "Tokens / full", format: "full" },
              averageDuration: {
                label: "Mean duration / duration",
                format: "duration",
              },
            }),
          },
        ),
        id: "metric-list_duration",
      },
      "fat",
    ],
    [
      {
        ...funnel,
        id: "ranking_percent",
        title: "Funnel steps by conversion / percent, 1 decimal",
        visualization: {
          mode: "preset",
          presetId: "ranking",
          presetVersion: 1,
          bindings: {
            category: [{ datasetId: "data", fieldId: "step" }],
            value: [{ datasetId: "data", fieldId: "conversion" }],
          },
          options: {},
          overrides: styled(
            { conversion: { format: "percent", decimals: 1 } },
            "data",
          ),
        },
      },
      "fat",
    ],
  ]);

  const today = canvasEventQuery(
    { measures: [count, averageDuration] },
    { id: "today", context: { range: { preset: "today" } } },
  );
  const yesterday = canvasEventQuery(
    { measures: [count, averageDuration] },
    { id: "yesterday", context: { range: { preset: "yesterday" } } },
  );
  const againstYesterday = (
    presetId: "gauge" | "bullet" | "progress",
    lead: "value" | "actual",
    fieldId: "count" | "averageDuration",
    title: string,
  ): DashboardCardV2 => ({
    ...canvasCard(
      presetId,
      title,
      [today, yesterday],
      {
        [lead]: [["today", fieldId]],
        target: [["yesterday", fieldId]],
      },
      fieldId === "averageDuration"
        ? {
            options: { range: { min: 0, max: 1500 } },
            overrides: styled(
              { averageDuration: { format: "duration" } },
              "today",
            ),
          }
        : {},
    ),
    id: presetId + "_target-field",
  });
  const hierarchy3 = canvasEventQuery({
    dimensions: [
      source,
      model,
      canvasProperty("version", "/version", "string"),
    ],
    measures: [count],
  });
  const threeLevels = (presetId: "treemap" | "sunburst" | "icicle") => ({
    ...canvasCard(presetId, "Runs by source, model and version", [hierarchy3], {
      hierarchy: ["source", "model", "version"],
      weight: ["count"],
    }),
    id: presetId + "_three-levels",
  });
  const fields = page("305", "TEMP · Optional fields", [
    [
      {
        ...canvasCard(
          "radar",
          "Mean latency by model / one line per source",
          [
            canvasEventQuery({
              dimensions: [model, source],
              measures: [averageDuration],
            }),
          ],
          {
            dimension: ["model"],
            value: ["averageDuration"],
            series: ["source"],
          },
        ),
        id: "radar_series",
      },
      "bigCube",
    ],
    [
      {
        ...canvasCard(
          "histogram",
          "Run duration histogram / by source",
          [durationStatistic("histogram")],
          {
            bin: ["stat_bin"],
            frequency: ["stat_frequency"],
            series: ["source"],
          },
        ),
        id: "histogram_series",
      },
      "bigCube",
    ],
    [
      {
        ...canvasCard(
          "treemap",
          "Runs by model and version / coloured by mean latency",
          [
            canvasEventQuery({
              dimensions: [
                model,
                canvasProperty("version", "/version", "string"),
              ],
              measures: [count, averageDuration],
            }),
          ],
          {
            hierarchy: ["model", "version"],
            weight: ["count"],
            color: ["averageDuration"],
          },
        ),
        id: "treemap_colour-field",
      },
      "bigCube",
    ],
    [threeLevels("treemap"), "bigCube"],
    [threeLevels("sunburst"), "bigCube"],
    [threeLevels("icicle"), "bigCube"],
    [
      {
        ...canvasCard(
          "metric",
          "Runs today / against yesterday",
          [today, yesterday],
          { value: [["today", "count"]], compare: [["yesterday", "count"]] },
        ),
        id: "metric_compare-field",
      },
      "fat",
    ],
    [
      againstYesterday(
        "gauge",
        "value",
        "averageDuration",
        "Mean latency today / target is yesterday",
      ),
      "fat",
    ],
    [
      againstYesterday(
        "bullet",
        "actual",
        "count",
        "Runs today / target is yesterday",
      ),
      "fat",
    ],
    [
      againstYesterday(
        "progress",
        "actual",
        "count",
        "Runs today toward yesterday's total",
      ),
      "fat",
    ],
    [
      {
        ...canvasCard(
          "line",
          "Daily runs / one step line per source",
          [byDimension(source)],
          { time: ["time"], value: ["count"], series: ["source"] },
          { options: { interpolation: "step" } },
        ),
        id: "step_series",
      },
      "fat",
    ],
    [
      {
        ...canvasCard(
          "density",
          "Run duration density / by source",
          [durationStatistic("density")],
          {
            value: ["stat_value"],
            density: ["stat_density"],
            group: ["source"],
          },
        ),
        id: "density_group",
      },
      "fat",
    ],
  ]);

  return [states, comparisons, options, colours, fields];
}
