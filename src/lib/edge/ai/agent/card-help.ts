import { DATA_DEFINITIONS } from "@/lib/custom-dashboards/contract/definitions";
import {
  P3_PRESETS,
  presetOptionKeys,
} from "@/lib/custom-dashboards/contract/visualization-v2";
import { dimensionsFor } from "@/lib/custom-dashboards/query/category";

import { describeRoles, STEP_FORMS } from "./card-build";
import { type FactName, FACTS, groupsOf } from "./card-query";
import { PLACES } from "./details";
import { RANGE_HELP } from "./ranges";

export const CHAT_PRESETS = P3_PRESETS.filter(
  ({ id }) => !["text", "histogram-2d"].includes(id),
);

export const chartHelp = (preset: (typeof CHAT_PRESETS)[number]) => {
  const options = presetOptionKeys(preset).join(",");
  return `${preset.id}: ${describeRoles(preset)}${options ? ` {${options}}` : ""}`;
};

/** Charts whose roles every request carries. */
const COMMON_CHARTS = ["line", "time-bar", "category-bar", "donut", "metric"];

const factsOf = (details: boolean, names = Object.keys(FACTS) as FactName[]) =>
  names
    .map((name) => {
      const { metrics, numbers } = FACTS[name];
      return `${name} — by ${groupsOf(name, details).join(", ")}; measures ${metrics.join(", ")}${numbers.length > 0 ? `; numbers ${numbers.join(", ")}` : ""}`;
    })
    .join("\n");

const named = (prefix: string) =>
  Object.keys(DATA_DEFINITIONS).filter((id) => id.startsWith(prefix));
const traffic = named("traffic.");
const grouped = traffic.filter((id) => dimensionsFor(id).length > 0);

const reportGroups = (details: boolean) =>
  dimensionsFor("traffic.views").filter(
    (group) => details || !PLACES.some((place) => group === `geo.${place}`),
  );

const ROWS_RULES =
  'At most 3 groups and 5 measures. by hour, day, week or month gives the field "time"; other groups and plain measures keep their name, avg(durationMs) becomes avg_durationMs; "x = avg(durationMs)" names it x. Functions of a number: avg, sum, min, max, median, p75, box_summary, histogram(durationMs,12), density, cdf, with the last three also edges in ms: histogram(durationMs,[0,10000,60000]). "event":"signup" reads only that event; @purchase is an order.';

const rowsData = (details: boolean) =>
  `data — rows, grouped and measured: {"id":"q1","from":"visits","by":["day","referrerHost"],"measures":["views","avg(durationMs)"],"sort":"-views"}
${factsOf(details)}
${ROWS_RULES}${
    details
      ? ' With "event", the properties of that event can be groups and numbers: "by":["prop.product"], "measures":["avg(prop.price)"]; props of cli lists them.'
      : ""
  } Fields ending in Ms are in ms: 60000 is a minute. Rates are 0 to 1. Rows cannot be written by hand.`;

const RESULT_DATA =
  'data — a result you have: {"result":"r3"}, of cli or of run_js, with its columns as fields. For what the others cannot read, such as sessions by day and channel, or what you worked out. It has no site, filter or compare of its own and cannot be put on a dashboard, so use the others where they can do it.';

const readyData = (details: boolean) =>
  `data — ready figures, with the field "value": {"from":"traffic.sessions","by":"source.channel"}
${traffic.join(", ")} — by day; ${grouped.join(", ")} also by ${reportGroups(details).join(", ")} (gives "category") or, except visitors, by hour_of_week (gives x: 0 is Monday, y: the hour)
${named("performance.").join(", ")} — "statistic": p75, p50, p95, avg; by day
${named("goal.").join(", ")} — "goal":"NAME"; by day
funnel.steps — "funnel":"NAME", for the chart funnel; retention.cohorts — for the chart retention, by day or week
${named("event.").join(", ")} — event.count by day or event.name; realtime.active-visitors`;

const STEPS = `steps — each works on the one before it: ${STEP_FORMS}. join puts the fields of q2 beside those before, named q2_value. To calculate with an earlier time, as for what grew most, read it as a second entry of data with its own "range" and join it; "compare" only shows it. The chart is drawn from the last step. Charts of parts of a whole (donut, treemap, ...) work out the shares themselves; their parts have to add up, as views and events do, or traffic.sessions by one group.`;

const BINDING = `bind — which field takes which role of the chart, e.g. {"time":"time","value":["views"],"series":"referrerHost"}; "q2.value" names the data. Left out, the fields are matched by their type.
styles — by field: {"views":{"label":"…","format":"compact|full|percent|duration|decimal","axis":"right"}}. Give calculated fields a label in the language of the question.`;

const OPTIONS_HELP = `options: stack none|grouped|stacked|percent, orientation horizontal|vertical, displayLimit 10, target 5000, range {"min":0,"max":1} (a gauge needs one), legend auto|show|hide, labels auto|always|never, trend sparkline|off.`;

const SIZES =
  "size — cube (small, best in a row of 2 to 4 next to each other), fat (wide), tall, bigCube (large). category-bar reads best horizontal, unless it has few groups with short names.";

const EXAMPLES = [
  '{"id":"sources","title":"Sources by day","chart":"time-bar","data":[{"from":"visits","by":["day","referrerHost"],"measures":["views"]}],"steps":[{"top":5}],"options":{"stack":"stacked"}}',
  '{"id":"pages","title":"Top 5 pages by day","chart":"line","data":[{"from":"visits","by":["day","pathname"],"measures":["views"]}],"steps":[{"top":5}]}',
  '{"id":"channels","title":"Sessions by channel and day","chart":"time-bar","data":[{"result":"r3"}],"bind":{"time":"day","value":"sessions","series":"channel"},"options":{"stack":"stacked"}}',
  '{"id":"visitors","title":"Visitors","chart":"metric","data":[{"id":"all","from":"traffic.visitors"},{"id":"days","from":"traffic.visitors","by":"day"}],"bind":{"value":"all.value","trend":"days.value"},"compare":true}',
];

/** The parts of the help of cards, made from the registries that dashboards use. */
export const cardSections = {
  data: (details: boolean) =>
    `${rowsData(details)}\n${RESULT_DATA}\n${readyData(details)}`,
  steps: () => STEPS,
  bind: () => BINDING,
  options: () => `${OPTIONS_HELP}\n${SIZES}`,
  charts: () =>
    `Charts with their roles (? can be left out, [] takes several) and {options}:\n${CHAT_PRESETS.map(chartHelp).join("\n")}`,
  examples: () => `Ranges: ${RANGE_HELP}.\n${EXAMPLES.join("\n")}`,
};

/** What every request carries; get_help has the rest. */
export const cardsDescription = (
  details: boolean,
) => `Makes cards with charts for the answer. Each card is checked and read at once, and you get its numbers as a result (r1, ...); take what you write about it from there. Put [[card:ID]] on a line of its own to show a card; others are not shown. The same id again replaces a card.

A card: {"id":"trend","title":"…","chart":"line","data":[…],"steps":[…],"bind":{…},"options":{…},"styles":{…},"size":"fat"}. Only id, title, chart and data are needed. "site" (a name, a list, or "all"), "range", "filter" (as for cli) and "compare":true (adds the period before) can be set for the card or one entry of data; without them the user's page.
Each entry of data is one of these, and nothing else:
- rows of ${(Object.keys(FACTS) as FactName[]).join(", ")}, such as {"from":"visits","by":["day","referrerHost"],"measures":["views"]}${details ? "" : "; regions, cities and event properties are not shared"}
- a result of cli or run_js: {"result":"r3"}; it takes nothing but id, so name its columns in bind
- ready figures with the field "value": {"from":"traffic.views","by":"day"}; also traffic.sessions, traffic.visitors, and others for speed, goals, funnels, retention and events
${factsOf(details, ["visits", "sessions"])}
${OPTIONS_HELP}
steps: top, sort, formula, share, where, join, window, e.g. [{"top":5}].
Charts: ${CHAT_PRESETS.filter(({ id }) => COMMON_CHARTS.includes(id))
  .map(chartHelp)
  .join("; ")}; also ${CHAT_PRESETS.filter(
  ({ id }) => !COMMON_CHARTS.includes(id),
)
  .map(({ id }) => id)
  .join(", ")}.
Before fields, measures, steps or a chart whose form is not shown here, read get_help topic cards (items data, steps, bind, options, charts, or the name of a chart).
Example: ${EXAMPLES[0]}`;
