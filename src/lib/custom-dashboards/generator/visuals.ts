/** How a figure can be drawn. What it is worked out from never changes here:
 * a display only names a chart, its sizes and the fields that are bound. */
import type { CardSize } from "@/lib/custom-dashboards/contract/sizes";
import { getCanvasPreset } from "@/lib/custom-dashboards/contract/visualization-v2";
import { isCountry } from "@/lib/custom-dashboards/presets/field-hints";
import { fieldName } from "@/lib/custom-dashboards/presets/metric-text";
import type {
  CompiledMetric,
  Metric,
} from "@/lib/custom-dashboards/presets/metrics";
import type { CardRecipe } from "@/lib/custom-dashboards/presets/types";

import type { EventProfile, FieldProfile } from "./profile";

export interface Display {
  /** Names it among the displays of one figure. */
  readonly id: string;
  readonly size: CardSize;
  /** Every size that it can be read at, the best one first. */
  readonly sizes: readonly CardSize[];
  /** Those it may be given to close a gap: a large card with little in it is
   * as empty as the gap was. */
  readonly fills: readonly CardSize[];
  readonly recipe: CardRecipe;
}

/** The bars that fit a card of one row, and of two. */
const LOW = 3;
/** The parts of a whole that can be told apart as such. */
const PARTS = 6;
/** The groups that come before the many small ones. */
const MANY = 8;
const MOST = 60;
/** A list of no more than these is shown to its end. */
const ALL = MANY * 2;
/** The names at the side of a square card, and the colours of a stack. */
const SIDE = 20;
const COLOURS = 6;
/** Bars for more days than these run into each other. */
const DAYS = 45;
/** The rows that fit a table of one row, below its head. */
const LOW_ROWS = 2;
const HIGH = 10;
/** Wider names than this leave no room for bars in one column. */
const SHORT_LABEL = 10;
const LABEL_LENGTH = 80;
/** A usual name of a country, which its code is shown as. */
const COUNTRY_NAME = 14;

const COUNTRIES = new Intl.DisplayNames("en", {
  type: "region",
  fallback: "none",
});
/** Cloudflare has two codes of its own, for Tor and for an unknown one. */
const isCountryCode = (text: string) =>
  text === "T1" ||
  text === "XX" ||
  (/^[A-Z]{2}$/.test(text) && COUNTRIES.of(text) !== undefined);

/** Whether a field holds codes of countries, which read better as names. */
function countries({ path, field }: FieldProfile) {
  const texts = field.values.flatMap(({ value }) =>
    value === null || value === "" ? [] : [String(value)],
  );
  return isCountry(path) && texts.length > 0 && texts.every(isCountryCode);
}

/** What the groups of a figure look like, as far as it is known. */
function shapeOf(metric: Metric, profile: EventProfile) {
  const fields = metric.groups.flatMap((group) => {
    const entry = group.kind === "field" ? profile.at(group.path) : undefined;
    const kept = metric.conditions.find(
      ({ path, operator }) => path === entry?.path && operator === "is",
    );
    return entry
      ? {
          // Records without the field are a group of their own.
          rows:
            kept?.values.length ?? entry.kinds + (entry.coverage < 1 ? 1 : 0),
          longest: countries(entry)
            ? Math.max(COUNTRY_NAME, entry.longest)
            : entry.longest,
          counted: entry.counted,
          ordered: group.kind === "field" && group.ordered === true,
        }
      : [];
  });
  return {
    timed: metric.groups.some(({ kind }) => kind === "time"),
    splits: metric.groups.filter(({ kind }) => kind !== "time").length,
    rows: fields.reduce((rows, field) => rows * field.rows, 1),
    longest: Math.max(0, ...fields.map(({ longest }) => longest)),
    fields,
  };
}

/**
 * The displays of a compiled figure, the best one first. `split` tells that
 * its groups are units, which share no axis; `name` is written at the axis
 * in place of the name of a column.
 */
export function displaysOf(
  card: CompiledMetric,
  metric: Metric,
  profile: EventProfile,
  {
    split,
    detailed = false,
    name,
    days = 0,
  }: {
    readonly split?: string;
    /** The second field only says more about the first. */
    readonly detailed?: boolean;
    readonly name: string;
    /** The length of the time that is looked at, as far as it is known. */
    readonly days?: number;
  },
): Display[] {
  const { recipe } = card;
  const { timed, splits, rows, longest, fields } = shapeOf(metric, profile);
  const value = (recipe.bind.value ?? recipe.bind.values ?? [])[0];
  const styles = recipe.styles ?? [];
  const style = styles.find(({ field }) => field === value)?.style;
  const bound = [
    ...(recipe.bind.dimensions ?? []),
    ...(recipe.bind.category ?? []),
    ...(recipe.bind.series ?? []),
    ...(recipe.bind.group ?? []),
    ...(recipe.bind.label ?? []),
  ];
  const isCountries = (path: string) => {
    const entry = profile.at(path);
    return entry !== undefined && countries(entry);
  };
  const places = [
    ...metric.groups.filter(({ kind }) => kind !== "time"),
    // The last text of each thing stands beside it, as one more column.
    ...(metric.operation === "latest" && metric.path
      ? [{ kind: "field" as const, path: metric.path }]
      : []),
  ].flatMap((group, index) =>
    group.kind === "field" &&
    bound[index] !== undefined &&
    isCountries(group.path)
      ? [bound[index]]
      : [],
  );
  type Styles = NonNullable<CardRecipe["styles"]>;
  /** Only the first style of a field is looked at, so each has one. */
  const withPlaces = (list: Styles): Styles => [
    ...list.map((entry) =>
      places.includes(entry.field)
        ? {
            ...entry,
            style: { ...entry.style, valueDisplay: "country" as const },
          }
        : entry,
    ),
    ...places
      .filter((place) => !list.some(({ field }) => field === place))
      .map((field) => ({ field, style: { valueDisplay: "country" as const } })),
  ];
  const named =
    value === undefined || style?.label
      ? styles
      : [
          ...styles.filter(({ field }) => field !== value),
          {
            field: value,
            style: { ...style, label: name.slice(0, LABEL_LENGTH) },
          },
        ];
  const written: CardRecipe =
    named === styles && !places.length
      ? recipe
      : { ...recipe, styles: withPlaces(named) };
  const isAddress = (path: string) => {
    const values = profile.at(path)?.field.values ?? [];
    return (
      values.length > 0 &&
      values.every(({ value }) => /^https?:\/\//i.test(String(value)))
    );
  };
  /** A table heads its columns with names, not with paths. */
  const headed = withPlaces([
    ...named,
    ...metric.groups
      .filter(({ kind }) => kind !== "time")
      .flatMap((group, index) =>
        group.kind === "field" &&
        bound[index] !== undefined &&
        !styles.some(({ field }) => field === bound[index])
          ? {
              field: bound[index],
              style: {
                label: fieldName(group.path).slice(0, LABEL_LENGTH),
                // Without what they all begin with, more of each is seen.
                ...(isAddress(group.path)
                  ? { valueDisplay: "link" as const }
                  : {}),
              },
            }
          : [],
      ),
  ]);
  const display = (
    chart: CardRecipe["chart"],
    sizes: readonly CardSize[],
    change: Partial<CardRecipe> = {},
    { id = chart, fills = sizes }: Partial<Pick<Display, "id" | "fills">> = {},
  ): Display[] => {
    const allowed = getCanvasPreset(chart)?.allowedSizes ?? [];
    const fitting = sizes.filter((size) => allowed.includes(size));
    return fitting.length
      ? [
          {
            id,
            size: fitting[0]!,
            sizes: fitting,
            fills: fitting.filter((size) => fills.includes(size)),
            recipe: { ...written, chart, ...change },
          },
        ]
      : [];
  };
  if (recipe.chart === "metric") {
    // A number alone needs no more room, whatever is beside it.
    const number = display(
      "metric",
      // Hours of many things, written out in seconds, need the room of two.
      metric.operation === "sum" && metric.unit.kind === "duration"
        ? ["fat", "cube"]
        : ["cube", "fat"],
    );
    const [actual, target] = metric.parts ?? [];
    // Only what somebody called a goal is one: no figure is its own target.
    return metric.operation === "ratio" &&
      actual?.path &&
      target?.path &&
      metric.unit.kind === "percent" &&
      // One with conditions of its own is read apart from the other.
      recipe.queries.length === 1
      ? [
          ...number,
          ...(["progress", "bullet"] as const).flatMap((chart) =>
            display(chart, ["fat", "cube"], {
              options: {},
              bind: {
                actual: [["figures", "first"]],
                target: [["figures", "second"]],
              },
              styles: [actual.path!, target.path!].map((path, index) => ({
                field: ["figures", index ? "second" : "first"] as const,
                style: { label: fieldName(path).slice(0, LABEL_LENGTH) },
              })),
            }),
          ),
        ]
      : number;
  }
  if (recipe.chart === "histogram")
    return display("histogram", ["fat", "bigCube"]);
  if (recipe.chart === "box-plot")
    return display(
      "box-plot",
      rows <= LOW * 2 && longest <= SHORT_LABEL
        ? ["fat", "bigCube"]
        : ["bigCube", "fat"],
    );
  if (recipe.chart === "scatter")
    return [
      ...display("scatter", ["bigCube", "fat"]),
      ...display("table", ["bigCube", "tall"], {
        bind: {
          dimensions: ["category"],
          measures: ["value", "other", "records"],
        },
        options: {},
      }),
    ];
  if (metric.operation === "reach")
    return [
      ...display(
        "category-bar",
        rows <= LOW ? ["fat", "tall", "bigCube"] : ["tall", "bigCube"],
        { options: { ...recipe.options, labels: "always" } },
        { fills: rows <= LOW ? ["fat"] : ["tall", "bigCube"] },
      ),
      ...display("table", ["tall", "bigCube"], {
        bind: { dimensions: ["category"], measures: ["reached", "value"] },
        options: { shading: "hide" },
      }),
    ];
  if (recipe.chart === "metric-list")
    return display("metric-list", ["fat", "bigCube"]);
  if (recipe.chart === "table")
    return display(
      "table",
      rows > LOW_ROWS ? ["tall", "bigCube"] : ["fat", "tall"],
      { styles: headed },
    );

  if (timed) {
    const sizes: CardSize[] = splits ? ["bigCube", "fat"] : ["fat", "bigCube"];
    const adds =
      metric.operation === "count" ||
      (metric.operation === "sum" &&
        metric.each === undefined &&
        // What came in on top of what went out is the height of nothing.
        !metric.groups.some(
          (group) =>
            group.kind === "field" && group.path === profile.ways?.path,
        ));
    // Bars beside each other for every group and day are too thin to read.
    const stacked = {
      options: { ...recipe.options, stack: "stacked" as const },
    };
    const bars =
      adds && splits
        ? display("time-bar", sizes, stacked, { id: "time-bar-stacked" })
        : // A line of one row has no axis to read a value from, and bars do.
          splits
          ? []
          : display("time-bar", sizes);
    const areas = !adds
      ? []
      : splits
        ? display("area", sizes, stacked, { id: "area-stacked" })
        : display("area", sizes);
    const line = display("line", sizes);
    return days > DAYS
      ? [...areas, ...line, ...bars]
      : [...bars, ...line, ...areas];
  }

  // One column has no room for long names, which only a gap is worse than.
  const wide = bound.length > 1 || longest > SHORT_LABEL;
  const table = display(
    "table",
    wide
      ? ["bigCube", "tall", "fat"]
      : rows > LOW_ROWS
        ? ["tall", "bigCube", "fat"]
        : ["fat", "tall", "bigCube"],
    {
      bind: { dimensions: bound, measures: recipe.bind.value ?? [] },
      options: split ? { shading: "hide" } : {},
      styles: headed,
    },
    wide ? { fills: ["bigCube"] } : {},
  );
  // Amounts in two currencies are no longer or shorter than each other.
  // Nor is an address one of two things that are set against each other.
  if (split || detailed) return table;
  const amount = recipe.bind.value ?? [];
  const [first, second] = fields;
  /** Each record is in one group, and every group is there. */
  const whole =
    metric.operation === "count" &&
    !metric.each &&
    fields.length === splits &&
    fields.every(({ counted }) => counted);
  if (splits > 1) {
    const [side = "", across = ""] = bound as readonly string[];
    // What has an order runs across, and long names stand at the side.
    const turned =
      first && second && !second.ordered && second.longest > first.longest;
    const grid =
      first && second && Math.max(first.rows, second.rows) <= SIDE
        ? display("heatmap", ["bigCube"], {
            bind: {
              x: [turned ? side : across],
              y: [turned ? across : side],
              value: amount,
            },
            options: {},
          })
        : [];
    const stack =
      whole && second && second.rows <= COLOURS && first!.rows <= HIGH
        ? display(
            "category-bar",
            ["bigCube"],
            {
              options: {
                ...recipe.options,
                stack: "stacked",
                displayLimit: HIGH,
              },
            },
            { id: "category-bar-stacked" },
          )
        : [];
    return stack.length && Math.min(first!.rows, second!.rows) <= LOW
      ? [...stack, ...grid, ...table]
      : [...grid, ...stack, ...table];
  }
  const ordered = first?.ordered === true;
  const bars = display(
    "category-bar",
    rows <= LOW
      ? ["fat", "tall", "bigCube"]
      : longest <= SHORT_LABEL
        ? ["tall", "bigCube"]
        : ["bigCube"],
    {
      options: {
        ...recipe.options,
        // A narrow card has no axis to read a length from.
        labels: "always",
        displayLimit: ordered || rows <= ALL ? ALL : HIGH,
      },
    },
    { fills: rows <= LOW ? ["fat"] : ["tall", "bigCube"] },
  );
  const parts = whole && rows > 1 && rows <= PARTS && !ordered;
  const weighed = { bind: { category: bound, weight: amount }, options: {} };
  const rings = parts
    ? display("donut", ["fat", "tall", "bigCube"], weighed, {
        fills: rows <= LOW ? ["fat"] : ["fat", "tall"],
      })
    : [];
  const strips = parts
    ? // Two parts leave most of a large card empty.
      display(
        "ratio-bar",
        rows <= 2 ? ["fat", "tall"] : ["fat", "tall", "bigCube"],
        weighed,
        {
          fills: ["fat"],
        },
      )
    : [];
  const pareto =
    whole && rows >= MANY && rows <= MOST
      ? display("pareto", ["bigCube", "fat"], weighed)
      : [];
  // Names that are whole sentences leave no room for bars at any size. A table
  // has bars of its own, and goes on where more of them do not fit.
  if (longest > SHORT_LABEL * 4 || (!ordered && rows > HIGH))
    return [...table, ...bars, ...pareto];
  return rows <= 2
    ? [...strips, ...bars, ...rings, ...table]
    : [...rings, ...bars, ...strips, ...pareto, ...table];
}
