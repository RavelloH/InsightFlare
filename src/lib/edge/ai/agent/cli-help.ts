import { NOT_SHARED, PLACES } from "./details";
import { RANGE_HELP } from "./ranges";

/** Breakdowns that the dimension query reads. */
export const DIMENSIONS: Readonly<Record<string, string>> = {
  country: "geo.country",
  continent: "geo.continent",
  os: "client.os",
  language: "client.language",
  browser: "client.browser",
  device: "client.deviceType",
};
/** Breakdowns that can be read as one filtered query for each value. */
export const FILTERED: Readonly<Record<string, string>> = {
  device: "client.deviceType",
  browser: "client.browser",
  os: "client.os",
  country: "geo.country",
  channel: "traffic.channel",
  source: "referrer.domain",
  page: "page.path",
};
/** Fields of whole sessions, which can be combined in one query. */
export const SESSION_FIELDS: Readonly<Record<string, string>> = {
  day: "startedAt",
  source: "referrerHost",
  campaign: "utmCampaign",
  utm_source: "utmSource",
  utm_medium: "utmMedium",
  entry_page: "entryPage",
  exit_page: "exitPage",
  country: "country",
  region: "region",
  city: "city",
  browser: "browser",
  os: "os",
  device: "deviceType",
};
/** Fields that events have from the visit they belong to. */
export const EVENT_FIELDS: Readonly<Record<string, string>> = {
  page: "pathname",
  country: "country",
  region: "region",
  city: "city",
  browser: "browser",
  os: "os",
  device: "deviceType",
};
/** Of these, the ones that only sessions have. */
export const ENTRY_FIELDS = [
  "campaign",
  "utm_source",
  "utm_medium",
  "entry_page",
  "exit_page",
];
const TRAFFIC_FIELDS = [
  "day",
  "hour",
  "hour_of_day",
  "weekday",
  "page",
  "source",
  "channel",
  ...Object.keys(DIMENSIONS),
  ...PLACES,
  ...ENTRY_FIELDS,
];
export const trafficBy = (details: boolean) =>
  TRAFFIC_FIELDS.filter((field) => details || !PLACES.includes(field));
export const REVENUE_BY: Readonly<Record<string, string>> = {
  day: "day",
  channel: "channel",
  source: "referrer",
  campaign: "campaign",
  country: "country",
  device: "device",
};
export const ATTRIBUTION_BY: Readonly<Record<string, string>> = {
  channel: "channel",
  source: "referrer",
  campaign: "campaign",
  landing: "landing",
  country: "country",
  device: "device",
};
/** What happened on the way to a conversion, instead of who gets the credit. */
export const JOURNEY_BY = ["path", "visits", "delay"];
export const SPEED_METRICS = ["lcp", "fcp", "ttfb", "cls", "inp"];
/** How many values a breakdown by filtered queries reads at most. */
export const MAX_FILTERED_VALUES = 6;

const filteredBy = Object.keys(FILTERED).join("|");

const commandsOf = (details: boolean) => ({
  sites:
    "sites — views, sessions, visitors, bounce rate and average time of a session, for each site.",
  traffic: `traffic [--by X] [--and Y] — views, sessions, visitors. Without --by: totals with bounce rate and average time of a session.
  X: ${trafficBy(details).join(", ")}.
  --and splits each X again, e.g. --by page --and source. With a channel, a page or a time it reads the ${MAX_FILTERED_VALUES} largest groups, or --limit if that is less: --by day --and page --limit 5.
  source is the referring domain, channel groups them (organic_search, social, email, direct, referral). campaign, utm_*, entry_page and exit_page count sessions by how they started or ended.
  Without --compare, a breakdown also has the share of sessions and the total. By country, device, browser and os it has bounce rate and average time too.
  Example: traffic --by source --compare prev`,
  events: `events [NAME] [--by day|${filteredBy}] — how often each event occurred. With NAME: only that event. @purchase is an order. Without NAME only --by day.
  Example: events add_to_cart --by day${
    details
      ? `
  An event can carry properties, such as prop.product. props lists them. --by prop.product counts each value. --metric prop.price measures a number: count, sum, average, median, quartiles; with --by day, prop.X, ${Object.keys(EVENT_FIELDS).join(", ")}.
  Example: events add_to_cart --by prop.product --limit 10`
      : ""
  }`,
  props: `props EVENT — the properties that an event carries, with their type.${details ? "" : " Only their names can be read."}`,
  goal: `goal [NAME | 'CONDITION'] [--by day|${filteredBy}] — conversion of a saved goal, of any condition, or of orders (goal @purchase). Without a name: lists the saved goals and funnels.
  Example: goal 'event.name eq "add_to_cart"' --filter 'client.deviceType eq "mobile"'`,
  funnel: `funnel NAME | 'CONDITION' 'CONDITION' ... — sessions that reached each step, in order, of a saved funnel or of any steps. For how many did one thing after another. goal lists the names. With --within 24h or 7d, steps can be in several sessions: visitors who did all within that time after they first did the first step in the range.
  Example: funnel 'event.name eq "add_to_cart"' 'event.name eq "@purchase"'`,
  revenue: `revenue [--by ${Object.keys(REVENUE_BY).join("|")}] — orders, revenue, average order, buyers and their share of visitors.`,
  attribution: `attribution purchase|EVENT|GOAL [--by ${Object.keys(ATTRIBUTION_BY).join("|")}] — which earlier source gets the credit for conversions. Takes a name and no condition (last source that is not direct, 30 days back).
  --by path: the channels of the visits before a conversion, in order (--and source|campaign|landing for those instead). --by visits: how many visits it took. --by delay: how long it took.
  Example: attribution purchase --by campaign`,
  retention:
    "retention [--by day|week] — share of new visitors of each week who came back in later weeks. Needs a range of some weeks, at most 90 days.",
  speed: `speed [--by day|${filteredBy}] [--metric ${SPEED_METRICS.join("|")}] — p50, p75, p95 and samples. ms, except cls. Without --by: all metrics. With --by: one metric (lcp).
  Good p75: lcp 2500, fcp 1800, ttfb 800, cls 0.1, inp 200.`,
  paths:
    "paths [--after PAGE | --before PAGE] — the most frequent page sequences of sessions. With --after or --before: the pages right after or before that page, by sessions.",
  notes:
    "notes — what people wrote down for the site, such as releases and campaigns, and unusual changes that were found automatically. Read it when asked why something changed.",
  show: "show rN [--from 41] — more rows of an earlier result.",
});
const COMMANDS = {
  shared: commandsOf(true),
  usual: commandsOf(false),
};
export const commandHelp = (details: boolean) =>
  details ? COMMANDS.shared : COMMANDS.usual;
export type CommandName = keyof ReturnType<typeof commandsOf>;

const comparisonFields = (details: boolean) =>
  `page.path, page.title, referrer.domain, traffic.channel, utm.source, utm.medium, utm.campaign, client.deviceType (desktop, mobile, tablet), client.browser, client.os, client.language, geo.country (CN, US), geo.continent${details ? `, geo.region, geo.city, event.payload("/product") for a property of an event` : ""}, event.name (an order is "@purchase")`;

const OPERATORS =
  'eq, neq, in ["a","b"], notIn, contains, startsWith, endsWith, gt, gte, lt, lte, isNull. Join with and, or, not, ( )';

export const filterSyntax = (details: boolean) =>
  `--filter 'CONDITION'. Operators: ${OPERATORS}.
  Fields: ${comparisonFields(details)}.
  Conditions on referrer, channel and utm keep the whole session; page.path keeps the views of that page. --filter none drops the filter of the page.`;

export const WHOLE_FILTER_HELP = `By what whole sessions or visitors did in the range: 'SESSION { ... } exists' or 'VISITOR { ... } exists', with everything they did. Inside go, joined with AND, OR, NOT:
  count(PAGE) gte 3; countDistinct(PAGE -> path) gte 5; PAGE { $.path startsWith "/docs" } exists; count(EVENT { $.name eq "signup" }) gte 2; NOT EVENT { $.name eq "@purchase" } exists; $.sessions gte 2 (VISITOR); $.views gte 3, $.durationMs gte 60000, $.entryPath eq "/", $.bounce eq true (SESSION); time(last(PAGE)) lt @now-7d (VISITOR: not seen for 7 days).
  Example, how many visitors read five pages or more: traffic --filter 'VISITOR { countDistinct(PAGE -> path) gte 5 } exists'
  They work for every command but goal. For one thing after another use funnel.`;

export const filterHelp = (details: boolean) =>
  `${filterSyntax(details)}
  ${WHOLE_FILTER_HELP}`;

/** What an error about a condition carries. */
export const filterErrorHelp = (details: boolean) =>
  `${filterSyntax(details)}
  More: get_help topic filter (item whole for conditions about sessions and visitors).`;

const usageOf = (details: boolean): Record<CommandName, string> => ({
  sites: "sites — each site side by side. --site takes one site, never all.",
  traffic: `traffic [--by X] [--and Y] — views, sessions, visitors; totals also bounce rate and average time. X: ${trafficBy(details).join(", ")}. source is the referring domain, channel groups them.`,
  events: `events [--by day] — occurrences of all events. events NAME [--by day|${filteredBy}] — of one; @purchase is an order.${details ? " --by prop.X or --metric prop.X reads a property of the event." : ""}`,
  props: "props EVENT — properties of an event.",
  goal: `goal [NAME | 'CONDITION'] [--by day|${filteredBy}] — conversion; without a name lists saved goals and funnels.`,
  funnel:
    "funnel NAME | 'CONDITION' 'CONDITION' ... [--within 7d] — sessions reaching each step in order.",
  revenue: `revenue [--by ${Object.keys(REVENUE_BY).join("|")}]`,
  attribution: `attribution purchase|EVENT|GOAL [--by ${[...Object.keys(ATTRIBUTION_BY), ...JOURNEY_BY].join("|")}] — which earlier source gets the credit.`,
  retention:
    "retention [--by day|week] — range of some weeks, at most 90 days.",
  speed: `speed [--by day|${filteredBy}] [--metric ${SPEED_METRICS.join("|")}] — Web Vitals p50, p75, p95 and samples.`,
  paths: "paths [--after PAGE | --before PAGE] — frequent page sequences.",
  notes:
    "notes — releases, campaigns and unusual changes; read it when asked why something changed.",
  show: "show rN [--from 41] — more rows of a result.",
});

/** What every request carries; get_help has the rest. */
export const cliDescription = (details: boolean) =>
  `Reads statistics. One command per line; put all the commands you need into one call, they run together. No pipes.${
    details
      ? ""
      : `
${NOT_SHARED}`
  }
${Object.values(usageOf(details)).join("\n")}
Options; without them the site, range and filter of the user's page: --site NAME, --range R, --compare prev|prev_month|prev_year|R (prev is as many days just before; compare months with prev_month), --limit N, --filter 'CONDITION'
R: ${RANGE_HELP}
CONDITION: ${OPERATORS}. Fields: ${comparisonFields(details)}. For what whole sessions or visitors did (SESSION/VISITOR {...}) read get_help topic filter item whole first.
Results are r1, r2, ... for run_js and cards. More about a command: get_help topic cli.
Example:
traffic --by source --compare prev
traffic --by page --filter 'geo.country eq "US"' --limit 5`;
