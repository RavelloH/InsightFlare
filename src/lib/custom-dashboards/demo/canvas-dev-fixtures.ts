/**
 * TEMPORARY development pages. They show card states and options that the
 * "All card types" pages leave out: empty and error cards, comparison lines
 * for one and several series, and the remaining option values.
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
  ]);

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

  return [states, comparisons, options];
}
