import { SYSTEM_EVENTS } from "@insightflare/sdk-core/registry";
import { z } from "zod";

import type {
  DescribedCondition,
  DescribedRule,
  DescribedSettings,
  RuleCaution,
  UnsupportedTopic,
} from "@/lib/ai/rule-description";
import {
  eventKey,
  parseEventKey,
} from "@/lib/edge/analytics/contract/event-identity";
import { notificationConditionError } from "@/lib/notifications/edge/metric-filter";
import {
  MAX_METRIC_CONDITIONS,
  MAX_ROLLING_HOURS,
  type MetricWindow,
  metricWindowKey,
  NOTIFICATION_CONDITION_VERSION,
  RULE_METRICS,
  supportsSamePeriodLastWeek,
} from "@/lib/notifications/metric-condition";

import type { KnownNames, NamedSite } from "./known-names";

const MAX_MISSING = 5;
const MAX_MISSING_LENGTH = 120;

const FIELD_IDS = {
  page: "page.path",
  source: "referrer.domain",
  channel: "traffic.channel",
  country: "geo.country",
  city: "geo.city",
  device: "client.deviceType",
  browser: "client.browser",
  os: "client.os",
  language: "client.language",
  campaign: "utm.campaign",
  utm_source: "utm.source",
  utm_medium: "utm.medium",
} as const;
type Field = keyof typeof FIELD_IDS;
const FIELDS = Object.keys(FIELD_IDS) as [Field, ...Field[]];
const CHANNELS = [
  "direct",
  "organic_search",
  "ai_assistant",
  "social",
  "paid_search",
  "paid_social",
  "display",
  "email",
  "affiliate",
  "referral",
];
const DEVICES = ["desktop", "mobile", "tablet"];
const WEEK_DAYS = [
  "sunday",
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
];

const amount = z.number().finite().nullish().catch(null);
const word = z.string().trim().max(300);
const filterSchema = z.object({
  field: z.enum(FIELDS),
  op: z.enum(["is", "is_not", "contains", "starts_with"]),
  values: z.preprocess(
    (value) => (Array.isArray(value) ? value : [value]),
    z.array(word.min(1)).min(1).max(20),
  ),
});
type AnswerFilter = z.infer<typeof filterSchema>;
const conditionSchema = z.object({
  metric: z.enum(RULE_METRICS),
  event: word.nullish().catch(null),
  filters: z.array(filterSchema).max(8).nullish(),
  window: word.nullish().catch(null),
  compare: word.nullish().catch(null),
  operator: z.enum([">", ">=", "<", "<="]).catch(">="),
  value: amount,
  unit: word.nullish().catch(null),
});
type AnswerCondition = z.infer<typeof conditionSchema>;
const answerSchema = z.object({
  rule: z.enum([
    "threshold",
    "change",
    "no_data",
    "milestone",
    "report",
    "insight",
    "none",
  ]),
  site: z.number().int().nullish().catch(null),
  match: z.enum(["all", "any"]).nullish().catch(null),
  conditions: z.array(conditionSchema).max(MAX_METRIC_CONDITIONS).nullish(),
  hours: amount,
  metric: z.enum(["views", "visitors", "sessions"]).nullish().catch(null),
  step: amount,
  frequency: z
    .enum(["daily", "weekly", "monthly", "quarterly", "yearly"])
    .nullish()
    .catch(null),
  day: z.union([z.string(), z.number()]).nullish().catch(null),
  time: word.nullish().catch(null),
  important: z.boolean().nullish().catch(null),
  missing: z.array(z.string()).nullish().catch(null),
});
export type RuleAnswer = z.infer<typeof answerSchema>;

/** Null when the answer does not have the form that was asked for. */
export function parseRuleAnswer(answer: string): RuleAnswer | null {
  const json = /\{.*\}/su.exec(answer)?.[0];
  if (!json) return null;
  try {
    const { data } = answerSchema.safeParse(JSON.parse(json));
    if (!data) return null;
    const needsConditions = data.rule === "threshold" || data.rule === "change";
    return needsConditions && !data.conditions?.length ? null : data;
  } catch {
    return null;
  }
}

const TOPICS: readonly (readonly [UnsupportedTopic, RegExp])[] = [
  [
    "funnel",
    /漏斗|转化|轉化|轉換|转换率|funnel|conversion|\bconvert|ファネル|コンバージョン/iu,
  ],
  [
    "revenue",
    /收入|营收|營收|销售额|銷售額|成交额|成交額|客单价|客單價|revenue|\bincome\b|\bMRR\b|\bGMV\b|売上|売り上げ|収益/iu,
  ],
  [
    "steps",
    /先(?:看|浏览|瀏覽|访问|訪問|打开|打開|进入|進入|点|點).{0,24}(?:再|又|然后|然後|之后|之後|接着|接著)|\b(?:and|who) then (?!tell|notify|let|send|alert|warn|e-?mail|ping|message)|(?:見|訪れ|開い|閲覧し)(?:た後|てから)/iu,
  ],
];

/** Never the name of an event, even when there is one called "conversion". */
const RATE =
  /转化率|轉化率|轉換率|转换率|conversion[- ]rates?|コンバージョン率/iu;

/** Insights look at the conversion rates of goals, but not at funnels. */
const CONVERSIONS =
  /转化率?|轉化率?|轉換率?|转换率|conversions?(?:[- ]rates?)?|コンバージョン率?/giu;

/**
 * Models like to turn these into the nearest thing that a rule can do. Names
 * that the data has, such as an event called "conversion", are fine.
 */
export function unsupportedTopic(
  sentence: string,
  known: KnownNames,
): UnsupportedTopic | null {
  if (RATE.test(sentence)) return "funnel";
  const rest = [
    ...known.events.map((key) => parseEventKey(key)?.name ?? ""),
    ...known.campaign,
    ...known.page,
  ]
    .filter((name) => name.length > 2)
    .sort((a, b) => b.length - a.length)
    .reduce(
      (left, name) => left.replaceAll(name.toLowerCase(), " "),
      sentence.toLowerCase(),
    );
  return TOPICS.find(([, pattern]) => pattern.test(rest))?.[0] ?? null;
}

const CAUTIONS: readonly (readonly [RuleCaution, RegExp])[] = [
  [
    "delivery",
    /(?:发|發|推|传|傳|送|通知)(?:送|知)?(?:到|至|给|給|我的)?.{0,6}(?:微信|钉钉|釘釘|飞书|飛書|slack|telegram|discord|teams|短信|簡訊|手机|手機|webhook)|\b(?:text|sms|slack|call|dm) (?:me|us|my)\b|\b(?:to|on|via|through|in) (?:my |our |the )?(?:slack|telegram|discord|teams|whatsapp|sms|phone|webhook)\b|(?:slack|line|telegram|discord|teams|sms|電話)(?:に|へ|で)(?:送|通知|知らせ|投稿)/iu,
  ],
  [
    "visitorKind",
    /新访客|新訪客|新用户|新用戶|新使用者|老访客|老訪客|老用户|老用戶|回头客|回頭客|回访|回訪|\b(?:new|returning|first-time|repeat) (?:visitor|user)|新規(?:の)?(?:訪問者|ユーザー)|リピーター/iu,
  ],
];

/** Digits, or words that stand for a number, in the languages of the app. */
const NUMBER =
  /\p{Nd}|[零〇一二两兩三四五六七八九十百千万萬亿億半倍]|\b(?:zero|half|halve[sd]?|quarter|thirds?|doubled?|doubles|tripled?|triples|twice|once|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundreds?|thousands?|millions?|dozen)\b/iu;

/**
 * With the query, if there is one. Only ASCII, as Chinese and Japanese go on
 * after a path without a space.
 */
const PATHS = /(?<![\w.])\/[\w\-./%~]+(?:\?[\w\-.%~]+=[\w\-./%~=&+]*)?/gu;

/** A path is not the name of a site: "/docs" does not mean the site "Docs". */
function isOnlyInPath(sentence: string, site: NamedSite): boolean {
  const lower = sentence.toLowerCase();
  const paths = (lower.match(PATHS) ?? []).join(" ");
  const rest = lower.replace(PATHS, " ");
  const names = [site.name, site.domain.split(".")[0]!]
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean);
  return (
    names.some((name) => paths.includes(name)) &&
    !names.some((name) => rest.includes(name))
  );
}

function readWindow(value: string | null | undefined): MetricWindow {
  if (value === "yesterday") return { kind: "previous", unit: "day" };
  if (value === "last_week") return { kind: "previous", unit: "week" };
  if (value === "last_month") return { kind: "previous", unit: "month" };
  const span = /^(\d{1,3})([hd])$/u.exec(value ?? "");
  const hours = Number(span?.[1] ?? 24) * (span?.[2] === "d" ? 24 : 1);
  return {
    kind: "rolling",
    hours: Math.min(MAX_ROLLING_HOURS, Math.max(1, hours)),
  };
}

/** Rules are sent on the hour or at half past; earlier times are rounded down. */
function readTime(value: string | null | undefined): string | null {
  const time = /^([01]?\d|2[0-3]):([0-5]\d)$/u.exec(value ?? "");
  return time
    ? `${time[1]!.padStart(2, "0")}:${Number(time[2]) < 30 ? "00" : "30"}`
    : null;
}

const whole = (value: number | null | undefined) =>
  value && value >= 1 && Number.isSafeInteger(Math.round(value))
    ? Math.round(value)
    : null;

/** Values as they are stored; notes those that recent data does not have. */
function storedValues(
  { field, op, values }: AnswerFilter,
  known: KnownNames,
  unseen: Set<string>,
): string[] {
  if (field === "channel" || field === "device") {
    const choices = field === "channel" ? CHANNELS : DEVICES;
    return values
      .map((value) => value.toLowerCase())
      .filter((value) => choices.includes(value));
  }
  if (field === "country")
    return values
      .map((value) => value.toUpperCase())
      .filter((value) => /^[A-Z]{2}$/u.test(value));
  /** The part of a name that is meant, as the name writes it. */
  const partOf = (name: string, wanted: string): string | null => {
    if (op === "contains" || op === "starts_with") {
      const at = name.indexOf(wanted);
      return at === 0 || (at > 0 && op === "contains") ? wanted : null;
    }
    const plain = (value: string) =>
      field === "source" ? value.replace(/^www\./u, "") : value;
    return plain(name) === plain(wanted) ? name : null;
  };
  return values.flatMap((value) => {
    const same = known[field].flatMap((name) => partOf(name, value) ?? []);
    if (same.length > 0) return [...new Set(same)];
    // Most filters tell capital letters apart, so they are taken from the data.
    const folded = known[field].flatMap((name) => {
      const part = partOf(name.toLowerCase(), value.toLowerCase());
      if (part === null) return [];
      const at = name.toLowerCase().indexOf(part);
      return [name.slice(at, at + part.length)];
    });
    if (folded.length > 0) return [...new Set(folded)];
    unseen.add(value);
    return [value];
  });
}

function filterDsl(
  { field, op }: AnswerFilter,
  values: readonly string[],
): string {
  const id = FIELD_IDS[field];
  if (op === "is" || op === "is_not")
    return `${id} ${op === "is" ? "in" : "notIn"} ${JSON.stringify(values)}`;
  const operator = op === "contains" ? "contains" : "startsWith";
  return `(${values
    .map((value) => `${id} ${operator} ${JSON.stringify(value)}`)
    .join(" OR ")})`;
}

function storedEvent(
  name: string,
  known: KnownNames,
  unseen: Set<string>,
): string {
  const named = (key: string) => parseEventKey(key)?.name ?? "";
  const seen =
    known.events.find((key) => named(key) === name) ??
    known.events.find((key) => named(key).toLowerCase() === name.toLowerCase());
  if (seen) return seen;
  unseen.add(name);
  return eventKey(
    name,
    SYSTEM_EVENTS.some((event) => event.name === name),
  );
}

/** The same check as when the rule is saved. */
function isUsable(
  type: "threshold" | "change",
  condition: DescribedCondition,
  window: MetricWindow,
  source: string,
): boolean {
  const raw = {
    version: NOTIFICATION_CONDITION_VERSION,
    timezone: "UTC",
    combinator: "all",
    conditions: [
      {
        metric: condition.metric,
        filter: { filterDslVersion: 1, filterDsl: source },
        window,
        ...(type === "change"
          ? { compare: condition.compare, mode: condition.changeMode }
          : { compare: "value" }),
        operator: condition.operator,
        value: 0,
      },
    ],
  };
  return (
    notificationConditionError(type, raw, {
      kind: "interval",
      everyMinutes: 60,
    }) === null
  );
}

function readCondition(
  type: "threshold" | "change",
  answer: AnswerCondition,
  known: KnownNames,
  value: number | null,
  notes: { unseen: Set<string>; dropped: Set<string> },
): DescribedCondition {
  const window = readWindow(answer.window);
  const condition: DescribedCondition = {
    metric: answer.metric,
    eventKey:
      answer.metric === "events" && answer.event
        ? storedEvent(answer.event, known, notes.unseen)
        : "",
    filterDsl: "",
    window: metricWindowKey(window),
    compare:
      answer.compare === "week_ago" && supportsSamePeriodLastWeek(window)
        ? "same_period_last_week"
        : "previous_period",
    changeMode: answer.unit === "count" ? "absolute" : "percent",
    operator: answer.operator,
    value:
      value === null || type === "threshold"
        ? value
        : Math.abs(value) * (answer.operator.startsWith("<") ? -1 : 1),
  };
  for (const filter of answer.filters ?? []) {
    const unseen = new Set<string>();
    const values = storedValues(filter, known, unseen);
    const combined = [
      condition.filterDsl,
      values.length > 0 ? filterDsl(filter, values) : "",
    ]
      .filter(Boolean)
      .join(" AND ");
    if (values.length > 0 && isUsable(type, condition, window, combined)) {
      condition.filterDsl = combined;
      for (const name of unseen) notes.unseen.add(name);
    } else notes.dropped.add(`${filter.field}: ${filter.values.join(", ")}`);
  }
  return condition;
}

/** Models join conditions with "any" more often than people do. */
const EITHER =
  /或|任一|任意|または|もしくは|あるいは|どちらか|いずれか|\b(?:or|either|any)\b/iu;

function readReportDay({ frequency, day }: RuleAnswer) {
  const weekDay = WEEK_DAYS.indexOf(String(day ?? "").toLowerCase());
  const monthDay = Number(day ?? Number.NaN);
  const hasMonthDay =
    frequency === "monthly" &&
    Number.isInteger(monthDay) &&
    monthDay >= 1 &&
    monthDay <= 28;
  return {
    dayOfWeek: frequency === "weekly" && weekDay >= 0 ? weekDay : null,
    dayOfMonth: hasMonthDay ? monthDay : null,
  };
}

function readSettings(
  sentence: string,
  answer: RuleAnswer,
  known: KnownNames,
  notes: { unseen: Set<string>; dropped: Set<string> },
): DescribedSettings | null {
  const hasNumber = NUMBER.test(sentence.replace(PATHS, " "));
  const given = (value: number | null | undefined) =>
    hasNumber ? (value ?? null) : null;
  const { rule } = answer;
  switch (rule) {
    case "none":
      return null;
    case "no_data":
      return { type: "health", hours: whole(given(answer.hours)) };
    case "milestone":
      return {
        type: "milestone",
        metric: answer.metric ?? "visitors",
        step: whole(given(answer.step)),
      };
    case "report":
      return {
        type: "report",
        reportType: answer.frequency ?? "daily",
        time: readTime(answer.time),
        ...readReportDay(answer),
      };
    case "insight":
      return {
        type: "insight",
        time: readTime(answer.time),
        importantOnly: answer.important === true,
      };
    default:
      return {
        type: rule,
        combinator:
          answer.match === "any" && EITHER.test(sentence) ? "any" : "all",
        conditions: (answer.conditions ?? []).map((condition) =>
          readCondition(rule, condition, known, given(condition.value), notes),
        ),
      };
  }
}

/** The form keeps its own date, so it has to be looked at. */
function isReportDateOpen(settings: DescribedSettings | null, day: unknown) {
  if (settings?.type !== "report") return false;
  const { reportType, dayOfMonth } = settings;
  return (
    reportType === "quarterly" ||
    reportType === "yearly" ||
    (reportType === "monthly" && day != null && dayOfMonth === null)
  );
}

/** Turns an answer into settings, and says what to look at before saving. */
export function checkRuleAnswer(
  sentence: string,
  answer: RuleAnswer,
  sites: readonly NamedSite[],
  names: ReadonlyMap<string, KnownNames>,
  allNames: KnownNames,
): DescribedRule {
  const named = answer.site ? sites[answer.site - 1] : undefined;
  const site = named && !isOnlyInPath(sentence, named) ? named : undefined;
  const known = (site && names.get(site.id)) ?? allNames;
  const unsupported = unsupportedTopic(
    answer.rule === "insight" ? sentence.replace(CONVERSIONS, " ") : sentence,
    known,
  );
  const notes = { unseen: new Set<string>(), dropped: new Set<string>() };
  const settings = unsupported
    ? null
    : readSettings(sentence, answer, known, notes);
  return {
    settings,
    siteId: site?.id ?? null,
    unsupported,
    cautions: [
      ...CAUTIONS.filter(([, pattern]) => pattern.test(sentence)).map(
        ([caution]) => caution,
      ),
      ...(isReportDateOpen(settings, answer.day)
        ? (["reportDate"] as const)
        : []),
    ],
    missing: [
      ...new Set(
        [...notes.dropped, ...(answer.missing ?? [])]
          .map((item) => item.trim().slice(0, MAX_MISSING_LENGTH))
          .filter(Boolean),
      ),
    ].slice(0, MAX_MISSING),
    unseen: [...notes.unseen],
  };
}
