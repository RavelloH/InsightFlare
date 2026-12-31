/** Cards for one event, built from what its owner says each field means. */
import { currencyExponent } from "@insightflare/sdk-core/currencies";

import { UNIT_DIMENSION } from "@/lib/analytics/dataset";
import type { LayoutItem } from "@/lib/custom-dashboards/contract/config";
import { BASE_LAYOUT_COLUMNS } from "@/lib/custom-dashboards/contract/sizes";
import { solveLayout } from "@/lib/custom-dashboards/layout/solver";

import {
  type AnalysisCard,
  type AnalysisPresetResult,
  assembleAnalysis,
  breakdown,
  classifiedField,
  currencyCard,
  distinctCard,
  eventQuery,
  numericCards,
  payload,
  propertyField,
  validSite,
  validTargets,
} from "./analyses";
import { eventHistogram } from "./official-analysis-recipes";
import { align, countOf, eventTime, formula, ratio, reduce } from "./recipes";

/** Numbers are told apart by what can be done with them, not what they are for. */
export type FieldRole =
  /** Each record holds its own share, so records add up. */
  | "additive"
  /** How much there was at that moment. */
  | "reading"
  /** A running total that keeps growing. */
  | "cumulative"
  | "category"
  | "status"
  | "flag"
  | "identifier"
  | "ignore";

export const MEASURE_ROLES: readonly FieldRole[] = [
  "additive",
  "reading",
  "cumulative",
];

/** What a recorded number can be divided by to be shown. */
export const SCALES = [1, 100, 1000, 1000000, 1048576] as const;
/** Multiplied rather than divided by, which would turn a figure into a ratio. */
const RESCALE: Readonly<Record<number, (value: string) => string>> = {
  1024: (value) => `${value} * 0.0009765625`,
  100: (value) => `${value} * 0.01`,
  1000: (value) => `${value} * 0.001`,
  10000: (value) => `${value} * 0.0001`,
  1000000: (value) => `${value} * 0.000001`,
  // 1/1024 twice: exact decimals stop at 18 places.
  1048576: (value) => `round(${value} * 0.0009765625, 8) * 0.0009765625`,
  1073741824: (value) =>
    `round(round(${value} * 0.0009765625, 8) * 0.0009765625, 8) * 0.0009765625`,
};
/** How a recorded number is written divided by this, or null for as it is. */
export const rescale = (by: number) => RESCALE[by] ?? null;

export type CountUnit = "event" | "visitor" | "session";

export type FieldGuessReason =
  "sensitive" | "context" | "name" | "values" | "unsupported" | "mixed";

export interface GuidedField {
  readonly path: string;
  readonly valueType:
    "string" | "number" | "boolean" | "object" | "array" | "null";
  readonly events: number;
  /** The most frequent values, when they were read. */
  readonly values: readonly {
    readonly value: string | number | boolean | null;
    readonly events: number;
  }[];
  readonly moreValues: boolean;
  /** How many different values there are, when that was counted. */
  readonly distinct?: number;
  /** Recorded with more than one type, so it cannot be summarised. */
  readonly mixed?: boolean;
  /** The records of a mixed field that hold a number, and that hold none. */
  readonly numbers?: number;
  readonly others?: number;
}

export interface FieldGuess {
  /** Null when only the owner can tell. */
  readonly role: FieldRole | null;
  readonly reason?: FieldGuessReason;
  /** The field that names a number's unit or currency, when one is plain. */
  readonly unitField?: string;
  /** A unit the field's own name states. */
  readonly unit?: string;
  readonly scale?: number;
  /** The name promises a smaller unit but does not say which. */
  readonly askScale?: boolean;
  /** The event names units somewhere, though not plainly for this number. */
  readonly askUnit?: boolean;
}

export interface FieldAnswer {
  readonly role: FieldRole | null;
  /** The values of a status field whose share is wanted. */
  readonly success?: readonly string[];
  /** A measure's unit field, empty for one unit; unset until known. */
  readonly unitField?: string;
  /** What the one unit is called. */
  readonly unit?: string;
  /** What a recorded number is divided by; unset until the owner says. */
  readonly scale?: number;
}

/** The answer a role starts with, keeping what was already said. */
export function answerWith(
  role: FieldRole | null,
  guess: Omit<FieldGuess, "role">,
  previous?: FieldAnswer,
): FieldAnswer {
  return {
    role,
    success: previous?.success,
    unit: previous?.unit ?? guess.unit,
    // Sums across units are wrong, so only the owner can say there is one.
    // Another role's "one unit" may be a default nobody chose.
    unitField:
      (previous?.unitField || previous?.role === "additive"
        ? previous.unitField
        : undefined) ??
      guess.unitField ??
      (role === "additive" || guess.askUnit ? undefined : ""),
    scale: previous?.scale ?? guess.scale ?? (guess.askScale ? undefined : 1),
  };
}

/** Which records add up: all of them, or those with certain values. */
export type SumScope =
  "all" | { readonly path: string; readonly values: readonly string[] };

const ENVIRONMENT = ["device", "screen", "viewport", "context", "page"];
const MAX_CATEGORIES = 12;
/** Keys that say nothing without their parent. */
const GENERIC_KEYS = ["name", "category", "type", "id", "value", "code"];

const words = (path: string) =>
  path
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/);

const has = (list: readonly string[], ...candidates: string[]) =>
  candidates.some((word) => list.includes(word));

export function answerable(field: GuidedField) {
  return (
    !field.mixed &&
    (field.valueType === "string" ||
      field.valueType === "number" ||
      field.valueType === "boolean") &&
    !field.path.includes("/*") &&
    field.path.length > 1
  );
}

/** How yes and no are written where there is no boolean, yes first. */
const YES_NO = [
  ["1", "0"],
  ["true", "false"],
  ["yes", "no"],
] as const;

/** The values that mean yes, or null when the field holds anything else. */
export function yesValues(field: GuidedField): readonly string[] | null {
  if (field.valueType === "boolean") return ["true"];
  const values = choicesOf(field);
  if (field.moreValues || !values.length) return null;
  const pair = YES_NO.find((words) =>
    values.every((value) => words.some((word) => word === value.toLowerCase())),
  );
  if (!pair || (field.valueType === "number" && pair[0] !== "1")) return null;
  // The usual spelling counts too, though only "no" was recorded so far.
  return [
    ...new Set([
      pair[0],
      ...values.filter((value) => value.toLowerCase() === pair[0]),
    ]),
  ];
}

export function rolesFor(field: GuidedField): FieldRole[] {
  const flag = yesValues(field) ? (["flag"] as const) : [];
  if (field.valueType === "number")
    return [...MEASURE_ROLES, ...flag, "category", "identifier", "ignore"];
  if (field.valueType === "boolean") return ["flag", "status", "ignore"];
  return ["category", ...flag, "status", "identifier", "ignore"];
}

const PERSONAL_WORDS = [
  "mobile",
  "mail",
  "passport",
  "ssn",
  "fullname",
  "firstname",
  "lastname",
  "realname",
  "idcard",
];
const PERSON = ["customer", "user", "buyer", "receiver", "contact", "member"];
const PERSONAL_TEXT = /手机|电话|邮箱|邮件|身份证|姓名|地址|密码|银行卡|护照/;
/** An email address, a Chinese mobile number or an identity card number. */
const PERSONAL_VALUE = /^([^\s@]+@[^\s@]+\.[^\s@]+|1[3-9]\d{9}|\d{17}[\dXx])$/;

export function sensitiveField(eventKey: string, path: string) {
  const name = words(path);
  return (
    classifiedField(eventKey, path).sensitive ||
    PERSONAL_TEXT.test(path) ||
    has(name, ...PERSONAL_WORDS) ||
    (name.includes("card") && has(name, "number", "no")) ||
    (name.at(-1) === "name" &&
      has(name, "full", "first", "last", "real", ...PERSON))
  );
}

/** Personal by its name or by what it holds. */
export function privateField(eventKey: string, field: GuidedField) {
  return (
    sensitiveField(eventKey, field.path) ||
    (field.values.length > 0 &&
      field.values.every(({ value }) => PERSONAL_VALUE.test(String(value))))
  );
}

export function environmentField(path: string) {
  const root = path.split("/")[1]?.toLowerCase() ?? "";
  return ENVIRONMENT.includes(root) || has(words(path), "width", "height");
}

const parentOf = (path: string) => path.slice(0, path.lastIndexOf("/") + 1);

export const namesCurrency = ({ path }: GuidedField) =>
  has(words(path), "currency", "currencycode", "ccy") ||
  /币种|货币/.test(path) ||
  /currency(_?code)?$/i.test(path);

const namesUnit = ({ path }: GuidedField) =>
  ["unit", "uom"].includes(words(path).at(-1)!) || /单位$/.test(path);

/** Whether a unit field is plainly about this number. */
function describes(
  unit: GuidedField,
  path: string,
  fields: readonly GuidedField[],
) {
  const own = unit.path
    .slice(parentOf(unit.path).length)
    .replace(/([_-]?(unit|uom)|单位)$/i, "");
  const name = words(path);
  // A bare "unit" speaks for a number only when it is the one beside it.
  if (!own)
    return (
      !SUFFIX_UNITS[name.at(-1)!] &&
      fields.filter(
        (field) =>
          field.valueType === "number" &&
          parentOf(field.path).startsWith(parentOf(unit.path)) &&
          !environmentField(field.path),
      ).length <= 1
    );
  const stem = words(own).filter(Boolean);
  if (!stem.length) return path.includes(own);
  return stem.every((part) =>
    name.some(
      (word) =>
        Math.min(word.length, part.length) >= 3 &&
        (word.startsWith(part) || part.startsWith(word)),
    ),
  );
}

/** The one such field beside or above a number, or the only one there is. */
function nearest(
  path: string,
  fields: readonly GuidedField[],
  names: (field: GuidedField) => boolean,
) {
  const all = fields.filter(names);
  const above = all
    .filter((field) => parentOf(path).startsWith(parentOf(field.path)))
    .sort((a, b) => parentOf(b.path).length - parentOf(a.path).length);
  const [first, second] = above.length ? above : all;
  if (!first || !answerable(first)) return undefined;
  return second && parentOf(second.path) === parentOf(first.path)
    ? undefined
    : first.path;
}

/** Units a name's last word states outright. */
const SUFFIX_UNITS: Readonly<Record<string, string>> = {
  ms: "ms",
  seconds: "s",
  sec: "s",
  bytes: "B",
  percent: "%",
  pct: "%",
};

/** Guesses only what the path and its values make plain. */
export function guessField(
  eventKey: string,
  field: GuidedField,
  fields: readonly GuidedField[],
): FieldGuess {
  if (privateField(eventKey, field))
    return { role: "ignore", reason: "sensitive" };
  if (environmentField(field.path))
    return { role: "ignore", reason: "context" };
  const name = words(field.path);
  if (classifiedField(eventKey, field.path).identifier)
    return { role: "identifier", reason: "name" };
  if (field.valueType === "number") {
    const cents = has(name, "cents", "cent");
    const money =
      cents ||
      has(name, "amount", "revenue", "total", "price", "cost", "fee") ||
      has(name, "balance") ||
      /金额|价|费|余额/.test(field.path);
    const unitField = nearest(
      field.path,
      fields,
      money
        ? namesCurrency
        : (entry) => namesUnit(entry) && describes(entry, field.path, fields),
    );
    const unit = SUFFIX_UNITS[name.at(-1)!];
    const hints = {
      ...(unitField ? { unitField } : {}),
      ...(unit ? { unit } : {}),
      ...(cents
        ? { scale: 100 }
        : money && unitField
          ? { askScale: true }
          : {}),
      ...(!unitField &&
      (money || fields.some(namesUnit) || (!unit && fields.some(namesCurrency)))
        ? { askUnit: true }
        : {}),
    };
    // A bare unit such as "ms" also ends a timestamp, so it is asked about.
    if (has(name, "duration", "latency", "elapsed"))
      return { role: "reading", reason: "name", ...hints };
    if (has(name, "quantity", "qty"))
      return {
        role: "additive",
        reason: "name",
        ...(fields.some(namesUnit) ? {} : { unitField: "" }),
        ...hints,
      };
    // A price or a count may not add up across events.
    return has(name, "amount", "revenue", "total") && (cents || unitField)
      ? { role: "additive", reason: "name", ...hints }
      : { role: null, ...hints };
  }
  if (field.valueType === "string") {
    // Which values matter is the owner's to say.
    if (
      has(name, "status", "outcome", "result", "state") ||
      /状态|结果/.test(field.path)
    )
      return { role: null };
    if (!field.moreValues && field.values.length <= MAX_CATEGORIES)
      return { role: "category", reason: "values" };
  }
  return { role: null };
}

/** What was said about a field, or nothing once new values rule it out. */
export function keptAnswer(field: GuidedField, answer: FieldAnswer) {
  return answer.role && !rolesFor(field).includes(answer.role)
    ? { ...answer, role: null }
    : answer;
}

export function resolved(answer: FieldAnswer | undefined) {
  if (!answer?.role) return false;
  if (answer.role === "status") return Boolean(answer.success?.length);
  if (MEASURE_ROLES.includes(answer.role))
    return answer.unitField !== undefined && answer.scale !== undefined;
  return true;
}

/** The values a field can be filtered by. */
export function choicesOf(field: GuidedField) {
  return field.valueType === "boolean"
    ? ["true", "false"]
    : field.values.flatMap(({ value }) =>
        value === null || value === "" ? [] : [String(value)],
      );
}

/** The fields that can decide which records are added up. */
export function scopeFields(
  fields: readonly GuidedField[],
  answers: Readonly<Record<string, FieldAnswer>>,
) {
  return fields.filter(
    (field) =>
      answerable(field) &&
      field.valueType !== "number" &&
      ["category", "status", "flag"].includes(answers[field.path]?.role ?? ""),
  );
}

/** Whether the owner has to say which records add up. */
export function needsSumScope(
  fields: readonly GuidedField[],
  answers: Readonly<Record<string, FieldAnswer>>,
) {
  return (
    scopeFields(fields, answers).length > 0 &&
    fields.some(({ path }) => answers[path]?.role === "additive")
  );
}

export function sumScopeResolved(scope: SumScope | undefined) {
  return scope === "all" || Boolean(scope?.values.length);
}

/** How many of the event's records carry an identity. */
export type Coverage = "all" | "some" | "none";

/** What the event's records carry besides their properties. */
export interface GuidedContext {
  readonly visitors: Coverage;
  readonly sessions: Coverage;
  readonly pages: boolean;
  /** Field pairs whose values were read and map one-to-one. */
  readonly twins: readonly (readonly [string, string])[];
}

/** One event as the generator asks about it. */
export interface GuidedFields {
  readonly fields: readonly GuidedField[];
  readonly context: GuidedContext;
  /** Whether the event has more fields than one read lists. */
  readonly open: boolean;
}

/** The fields shown at first, and with every further step. */
export const GUIDED_FIELDS = 40;

const numbersIn = ({ numbers, valueType, events }: GuidedField) =>
  numbers ?? (valueType === "number" ? events : 0);
const othersIn = ({ others, valueType, events }: GuidedField) =>
  others ?? (valueType === "number" ? 0 : events);

/** One entry per path: a path recorded with two types cannot be summarised. */
export function eventFields(
  read: readonly Omit<GuidedField, "mixed" | "numbers" | "others">[],
): GuidedField[] {
  const byPath = new Map<string, GuidedField>();
  for (const field of read) {
    if (field.valueType === "null") continue;
    const seen = byPath.get(field.path);
    byPath.set(
      field.path,
      seen
        ? {
            ...field,
            events: Math.max(field.events, seen.events),
            mixed: true,
            numbers: numbersIn(seen) + numbersIn(field),
            others: othersIn(seen) + othersIn(field),
          }
        : field,
    );
  }
  return [...byPath.values()];
}

/** Why cards could not be built, told apart as far as the owner can act. */
export function failureReason(
  issues: Extract<AnalysisPresetResult, { ok: false }>["issues"],
): "event" | "values" | "card" {
  const [issue] = issues;
  if (issue?.code === "invalid_event_targets") return "event";
  // Chosen values are written into a filter, which has a length.
  return issue?.code === "invalid_card" && /filter/i.test(issue.detail ?? "")
    ? "values"
    : "card";
}

/** The field that names the unit of a number, when it is plain. */
export function unitFieldOf(
  eventKey: string,
  path: string,
  fields: readonly GuidedField[],
) {
  const field = fields.find((entry) => entry.path === path);
  return field
    ? guessField(eventKey, { ...field, valueType: "number" }, fields).unitField
    : undefined;
}

const MAX_PAIRS = 8;

/** Fields that might only rename another one: their counts are the same. */
export function pairCandidates(
  eventKey: string,
  fields: readonly GuidedField[],
) {
  const groups = new Map<string, GuidedField[]>();
  for (const field of fields) {
    if (
      !answerable(field) ||
      field.moreValues ||
      field.values.length < 2 ||
      privateField(eventKey, field)
    )
      continue;
    const signature = field.values
      .map(({ events }) => events)
      .sort((a, b) => a - b)
      .join();
    groups.set(signature, [...(groups.get(signature) ?? []), field]);
  }
  return [...groups.values()]
    .flatMap((group) =>
      group.flatMap((field, index) =>
        group.slice(index + 1).map((other) => [field, other] as const),
      ),
    )
    .slice(0, MAX_PAIRS);
}

export function coverage(
  sources: readonly Partial<Record<"visitors" | "sessions", unknown>>[],
  key: "visitors" | "sessions",
): Coverage {
  const carrying = sources.filter((row) => Number(row[key]) > 0).length;
  if (!sources.length || carrying === sources.length) return "all";
  return carrying ? "some" : "none";
}

const LABEL_WORDS = ["id", "key", "code", "name", "label", "title"];

/** Whether the names or the values show that two fields say the same. */
function renames(first: GuidedField, second: GuidedField) {
  const stem = ({ path }: GuidedField) =>
    words(path)
      .filter((word) => word && !LABEL_WORDS.includes(word))
      .join(" ");
  if (stem(first) && stem(first) === stem(second)) return true;
  const texts = (field: GuidedField) =>
    choicesOf(field).map((value) => value.toLowerCase());
  const [short, long] = [texts(first), texts(second)].sort(
    (a, b) => a.join("").length - b.join("").length,
  );
  // Equal or embedded codes, as in "1" and "plan1", are not a renaming: only
  // a part of an address or a path is.
  const found = short!.map((value) =>
    long!.filter(
      (other) =>
        other !== value &&
        /[/\\]/.test(other) &&
        other.split(/[^\p{L}\p{N}]+/u).includes(value),
    ),
  );
  return (
    found.every((matches) => matches.length === 1) &&
    new Set(found.map(([match]) => match)).size === short!.length
  );
}

/** Category fields that only rename another one, mapped to the field kept. */
export function redundantFields(
  fields: readonly GuidedField[],
  answers: Readonly<Record<string, FieldAnswer>>,
  twins: GuidedContext["twins"] = [],
) {
  const fieldAt = (path: string) => fields.find((field) => field.path === path);
  const length = (path: string) =>
    fieldAt(path)!.values.reduce(
      (sum, { value }) => sum + String(value).length,
      0,
    );
  const dropped = new Map<string, string>();
  for (const pair of twins) {
    // A pair may name a field that is not shown yet.
    if (
      pair.some((path) => !fieldAt(path) || answers[path]?.role !== "category")
    )
      continue;
    // Few values can pair up by chance, and merging would hide a field.
    if (!renames(fieldAt(pair[0])!, fieldAt(pair[1])!)) continue;
    // The shorter values read better.
    const [kept, other] = [...pair]
      .map((path) => dropped.get(path) ?? path)
      .sort((a, b) => length(a) - length(b));
    if (kept === other) continue;
    dropped.set(other!, kept!);
    for (const [path, target] of dropped)
      if (target === other) dropped.set(path, kept!);
  }
  return dropped;
}

const MAX_SERIES = 8;

/** The one category that plainly tells the events apart, or none. */
export function suggestedSplit(
  fields: readonly GuidedField[],
  answers: Readonly<Record<string, FieldAnswer>>,
  twins?: GuidedContext["twins"],
) {
  const redundant = redundantFields(fields, answers, twins);
  const candidates = fields.filter(
    (field) =>
      answerable(field) &&
      answers[field.path]?.role === "category" &&
      !redundant.has(field.path) &&
      !field.moreValues &&
      field.values.length > 1 &&
      field.values.length <= MAX_SERIES,
  );
  const named = new Set(redundant.values());
  const primary =
    candidates.length > 1
      ? candidates.filter(({ path }) => named.has(path))
      : candidates;
  return primary.length === 1 ? primary[0]!.path : "";
}

export interface GuidedTitles {
  readonly activity: string;
  readonly trend: string;
  readonly page: string;
  readonly total: (field: string) => string;
  readonly dailyTotal: (field: string) => string;
  readonly statistics: (field: string) => string;
  readonly distribution: (field: string) => string;
  readonly successRate: (field: string, values: string) => string;
  readonly share: (field: string) => string;
  /** What a share, its records and the records it is taken from are called. */
  readonly shareOf: string;
  readonly matched: (values: string) => string;
  readonly base: (field: string) => string;
  readonly shareBy: (title: string, group: string) => string;
  readonly overTime: (field: string) => string;
  readonly byValue: (field: string) => string;
  readonly distinct: (field: string) => string;
  readonly averageBy: (field: string, group: string) => string;
  readonly totalBy: (field: string, group: string) => string;
  readonly dailyAverage: (field: string) => string;
  /** Marks a figure that could not be rescaled. */
  readonly rawValue: (title: string) => string;
  readonly scoped: (title: string, values: string) => string;
}

export interface GuidedInput {
  readonly siteId: string;
  readonly eventKey: string;
  readonly fields: readonly GuidedField[];
  readonly answers: Readonly<Record<string, FieldAnswer>>;
  readonly unit: CountUnit;
  /** A category field to compare by; suggested when unset, none when empty. */
  readonly splitBy?: string;
  /** Unset keeps every figure. */
  readonly context?: GuidedContext;
  readonly sumScope?: SumScope;
  readonly titles: GuidedTitles;
}

/** How many decimals a currency has, null for a code that is none. */
const digitsOf = (code: string) => currencyExponent(code.trim().toUpperCase());

/** Codes whose recorded minor units are divided alike. */
export function minorUnits(codes: readonly string[]) {
  const parts = new Map<number | null, string[]>();
  for (const code of codes)
    parts.set(digitsOf(code), [...(parts.get(digitsOf(code)) ?? []), code]);
  return [...parts].map(([digits, part]) => ({
    codes: part,
    // What cannot be told stays as it was recorded.
    factor: digits === null ? 1 : 10 ** digits,
    raw: digits === null,
  }));
}

/** The decimals that show every one of these currencies in full. */
export const decimalsOf = (codes: readonly string[]) =>
  codes.length ? Math.max(...codes.map((code) => digitsOf(code) ?? 2)) : 2;

const keysOf = (path: string) =>
  path
    .slice(1)
    .split("/")
    .map((part) => part.replaceAll("~1", "/").replaceAll("~0", "~"));

export const matching = (field: GuidedField, values: readonly string[]) =>
  field.valueType === "string"
    ? `(${payload(field.path)} in ${JSON.stringify(values)})`
    : `(${values.map((value) => `${payload(field.path)} eq ${value}`).join(" OR ")})`;

const grouped = (field: GuidedField) =>
  propertyField(field.path, field.valueType as "string" | "number");

type RecipeCard = Extract<AnalysisCard, { recipe: unknown }>;

/** Only a cube is one column wide, so widening one closes a gap. */
function fillRows(items: readonly LayoutItem[]): LayoutItem[] {
  const filled = [...items];
  for (;;) {
    const { rows, placements } = solveLayout(filled, BASE_LAYOUT_COLUMNS);
    let widen: string | undefined;
    for (let row = 0; row < rows && !widen; row++) {
      const width = placements
        .filter((card) => card.y <= row && row < card.y + card.rows)
        .reduce((sum, card) => sum + card.columns, 0);
      if (width < BASE_LAYOUT_COLUMNS)
        widen = placements
          .filter((card) => card.size === "cube" && card.y <= row)
          .pop()?.cardId;
    }
    if (!widen) return filled;
    const index = filled.findIndex(({ cardId }) => cardId === widen);
    filled[index] = { cardId: widen, size: "fat" };
  }
}

export function generateGuidedAnalysis({
  siteId,
  eventKey,
  fields,
  answers,
  unit: countBy,
  splitBy,
  context,
  sumScope,
  titles,
}: GuidedInput): AnalysisPresetResult {
  const source = { type: "site" as const, siteId };
  if (!validSite(source))
    return { ok: false, issues: [{ code: "invalid_site" }] };
  if (!validTargets([eventKey], 1, 1))
    return { ok: false, issues: [{ code: "invalid_event_targets" }] };
  const keys = [eventKey];
  const chosen = fields.filter(
    (field) => answerable(field) && resolved(answers[field.path]),
  );
  const ofRole = (...roles: FieldRole[]) =>
    chosen.filter(({ path }) => roles.includes(answers[path]!.role!));
  // Grouping by an identity some records lack would leave those records out.
  const unit =
    countBy === "event" || (context?.[`${countBy}s`] ?? "all") === "all"
      ? countBy
      : "event";
  const measures = { value: countOf(unit) };
  const redundant = redundantFields(fields, answers, context?.twins);
  const splitPath = splitBy ?? suggestedSplit(fields, answers, context?.twins);
  const split = ofRole("category").find(({ path }) => path === splitPath);
  // A figure no record carries would only show zero.
  const activity = (["event", "visitor", "session"] as const).filter(
    (id) => id === "event" || context?.[`${id}s`] !== "none",
  );
  // The last key names a field unless it is generic or shared.
  const nameOf = (path: string) => {
    const parts = keysOf(path);
    const leaf = parts.at(-1)!;
    return GENERIC_KEYS.includes(leaf.toLowerCase()) ||
      chosen.some(
        (other) => other.path !== path && keysOf(other.path).at(-1) === leaf,
      )
      ? parts.join(" / ")
      : leaf;
  };

  const custom = (
    id: string,
    title: string,
    size: RecipeCard["size"],
    recipe: RecipeCard["recipe"],
  ): AnalysisCard => ({ id, title, size, recipe });

  const overTime = (
    id: string,
    title: string,
    measure: ReturnType<typeof countOf> | ReturnType<typeof reduce>,
    series?: GuidedField,
    filterDsl?: string,
    size: RecipeCard["size"] = "bigCube",
  ) =>
    custom(id, title, size, {
      chart: "time-bar",
      queries: [
        eventQuery("trend", source, keys, {
          ...(filterDsl ? { context: { filterDsl } } : {}),
          dimensions: {
            time: eventTime,
            ...(series ? { series: grouped(series) } : {}),
          },
          measures: { value: measure },
          interval: "day",
        }),
      ],
      bind: {
        time: ["time"],
        value: ["value"],
        ...(series ? { series: ["series"] } : {}),
      },
    }) as RecipeCard;

  const byValue = (field: GuidedField): AnalysisCard => {
    const card = breakdown(
      "by-value",
      titles.byValue(nameOf(field.path)),
      source,
      keys,
      grouped(field),
      measures,
    ) as RecipeCard;
    return {
      ...card,
      size: choicesOf(field).length > 5 ? "bigCube" : card.size,
    };
  };

  const cards: AnalysisCard[] = [
    custom("activity", titles.activity, activity.length > 1 ? "fat" : "cube", {
      chart: activity.length > 1 ? "metric-list" : "metric",
      queries: [
        eventQuery("activity", source, keys, {
          measures: Object.fromEntries(
            activity.map((id) => [`${id}s`, countOf(id)]),
          ),
        }),
      ],
      bind:
        activity.length > 1
          ? { values: activity.map((id) => `${id}s`) }
          : { value: ["events"] },
    }),
    overTime("activity-over-time", titles.trend, countOf(unit), split),
  ];

  for (const entry of ofRole("status", "flag")) {
    const name = nameOf(entry.path);
    const answer = answers[entry.path]!;
    const flag = answer.role === "flag";
    const values = flag ? (yesValues(entry) ?? []) : answer.success!;
    const title = flag
      ? titles.share(name)
      : titles.successRate(name, values.join(", "));
    // Rates are per event: one visitor can both succeed and fail.
    const count = (id: string, filterDsl: string, by?: GuidedField) =>
      eventQuery(id, source, keys, {
        context: { filterDsl },
        ...(by ? { dimensions: { category: grouped(by) }, top: "value" } : {}),
        measures: { value: countOf("event") },
      });
    const reads = (by?: GuidedField) => [
      count("matched", matching(entry, values), by),
      // Values first seen later still count against the rate.
      count("known", `${payload(entry.path)} notNull`, by),
    ];
    const label = (text: string) => ({ label: text.slice(0, 120) });
    const percent = { format: "percent", decimals: 1 } as const;
    cards.push(
      // The records it is taken from stand beside the share.
      custom("success-rate", title, "fat", {
        chart: "metric-list",
        queries: reads(),
        transforms: [ratio("share", "matched", "known")],
        bind: {
          values: [
            ["share", "value"],
            ["matched", "value"],
            ["known", "value"],
          ],
        },
        styles: [
          {
            field: ["share", "value"],
            style: { ...percent, ...label(titles.shareOf) },
          },
          {
            field: ["matched", "value"],
            style: label(titles.matched(values.join(", "))),
          },
          { field: ["known", "value"], style: label(titles.base(name)) },
        ],
      }),
      overTime(
        "value-over-time",
        titles.overTime(name),
        countOf(unit),
        entry,
        undefined,
        "fat",
      ),
    );
    if (split)
      cards.push(
        custom(
          "success-rate-by",
          titles.shareBy(title, nameOf(split.path)),
          "fat",
          {
            chart: "category-bar",
            queries: reads(split),
            transforms: [
              // Refuses groups that were cut off, which would read as zero.
              {
                id: "found",
                kind: "group",
                inputs: ["matched"],
                params: {
                  keys: ["category"],
                  measures: [
                    { fieldId: "value", as: "value", operator: "sum" },
                  ],
                },
              },
              align(
                "joined",
                ["known", "found"],
                "category",
                { value: "matched" },
                "left",
              ),
              // A group without a match is at zero, not unknown.
              formula(
                "share",
                "joined",
                "share",
                "coalesce(matched, 0) / value",
                ["matched", "value"],
              ),
            ],
            bind: { category: ["category"], value: ["share"] },
            options: { orientation: "horizontal", displayLimit: 10 },
            styles: [{ field: "share", style: percent }],
          },
        ),
      );
    if (entry.valueType === "string") cards.push(byValue(entry));
  }

  const scopeField =
    sumScope && sumScope !== "all"
      ? chosen.find(({ path }) => path === sumScope.path)
      : undefined;
  const scope =
    scopeField && sumScope !== "all" && sumScope?.values.length
      ? matching(scopeField, sumScope.values)
      : undefined;

  /** Narrows every query of a shared recipe. */
  const where = (card: AnalysisCard, filterDsl: string): RecipeCard => {
    const { recipe } = card as RecipeCard;
    return {
      ...(card as RecipeCard),
      recipe: {
        ...recipe,
        queries: filterDsl
          ? recipe.queries.map((query) => ({
              ...query,
              context: { ...(query.context as object), filterDsl },
            }))
          : recipe.queries,
      },
    };
  };

  for (const { path } of ofRole(...MEASURE_ROLES)) {
    const field = propertyField(path, "number");
    const answer = answers[path]!;
    const additive = answer.role === "additive";
    // An empty unitField means one unit, and "" is also the path of the root.
    const unitBy = answer.unitField
      ? fields.find((entry) => entry.path === answer.unitField)
      : undefined;
    const codes = unitBy ? choicesOf(unitBy) : [];
    // One unit is filtered to, so a later one cannot slip into the figures.
    const only =
      unitBy && !unitBy.moreValues && codes.length === 1 ? codes[0] : undefined;
    const currency = Boolean(unitBy && namesCurrency(unitBy));
    // A yen is its own minor unit and a dinar has a thousand.
    const minor = currency && answer.scale === 100 ? minorUnits(codes) : [];
    const factor = minor.length === 1 ? minor[0]!.factor : answer.scale!;
    const decimals = currency ? decimalsOf(codes) : 2;
    const label = only ?? (unitBy ? undefined : answer.unit?.trim());
    const name = label ? `${nameOf(path)} (${label})` : nameOf(path);
    const filterDsl = [additive && scope, only && matching(unitBy!, [only])]
      .filter(Boolean)
      .join(" AND ");
    const scaled = (
      card: RecipeCard,
      input: string,
      by = factor,
      columns: readonly string[] = ["value"],
      digits = decimals,
    ): AnalysisCard => {
      const slot = columns.length > 1 ? "values" : "value";
      const rescaled = by === 1 ? columns : columns.map((id) => `${id}Major`);
      return {
        ...card,
        recipe: {
          ...card.recipe,
          ...(by === 1
            ? {}
            : {
                transforms: columns.map((id, index) =>
                  formula(
                    `scaled-${id}`,
                    index ? `scaled-${columns[index - 1]}` : input,
                    rescaled[index]!,
                    RESCALE[by]!(id),
                    [id],
                  ),
                ),
                bind: {
                  ...card.recipe.bind,
                  [slot]: [
                    ...(card.recipe.bind[slot] ?? []).filter(
                      (id) => typeof id !== "string" || !columns.includes(id),
                    ),
                    ...rescaled,
                  ],
                },
              }),
          ...(currency || by !== 1
            ? {
                styles: rescaled.map((id) => ({
                  field: id,
                  style: { format: "decimal" as const, decimals: digits },
                })),
              }
            : {}),
        },
      };
    };
    // A summed figure says which records went into it.
    const counted = (title: string) =>
      additive && scope && sumScope && sumScope !== "all"
        ? titles.scoped(title, sumScope.values.join(", "))
        : title;
    const unscaled = minor.length === 1 && minor[0]!.raw;
    const shown = (title: string, raw = unscaled) =>
      raw ? titles.rawValue(title) : title;
    const histogram = (label?: string, filter = filterDsl) => {
      const spread = eventHistogram(
        "distribution",
        keys,
        path.slice(1),
        filter || undefined,
      );
      return custom(
        "distribution",
        counted(
          factor === 1
            ? shown(titles.distribution(label ?? name))
            : titles.rawValue(titles.distribution(label ?? nameOf(path))),
        ),
        "fat",
        spread.build(
          source,
          (id) => id,
          (id) => id,
        ),
      );
    };
    const grouping = (
      id: string,
      title: string,
      by: GuidedField,
      operation: "sum" | "avg",
    ) =>
      scaled(
        where(
          breakdown(id, title, source, keys, grouped(by), {
            value: reduce(operation, field),
          }),
          filterDsl,
        ),
        "groups",
      );

    // Different units are never combined into one figure.
    if (unitBy && !only) {
      // A running total has no figure to group, only a spread for each unit.
      if (answer.role === "cumulative") {
        cards.push(
          ...codes.map((code) =>
            histogram(
              `${nameOf(path)} (${code})`,
              [filterDsl, matching(unitBy, [code])]
                .filter(Boolean)
                .join(" AND "),
            ),
          ),
        );
        continue;
      }
      // Currencies divided unlike the others get a chart of their own.
      const parts =
        minor.length > 1
          ? minor
          : [{ codes: undefined, factor, raw: unscaled }];
      for (const part of parts) {
        const label = part.codes ? `${name} (${part.codes.join(", ")})` : name;
        const narrowed = [filterDsl, part.codes && matching(unitBy, part.codes)]
          .filter(Boolean)
          .join(" AND ");
        const card = additive
          ? {
              ...(currencyCard(
                source,
                eventKey,
                field,
                unitBy.path,
                name,
              ) as RecipeCard),
              title: counted(shown(titles.total(label), part.raw)),
            }
          : (breakdown(
              "average-by-unit",
              shown(titles.averageBy(label, nameOf(unitBy.path)), part.raw),
              source,
              keys,
              grouped(unitBy),
              { value: reduce("avg", field) },
              UNIT_DIMENSION,
            ) as RecipeCard);
        cards.push(
          scaled(
            where(card, narrowed),
            additive ? "totals" : "groups",
            part.factor,
            ["value"],
            decimalsOf(part.codes ?? codes),
          ),
        );
      }
      continue;
    }
    if (additive) {
      cards.push(
        scaled(
          custom("total", counted(shown(titles.total(name))), "cube", {
            chart: "metric",
            queries: [
              eventQuery("total", source, keys, {
                ...(filterDsl ? { context: { filterDsl } } : {}),
                measures: { value: reduce("sum", field) },
              }),
            ],
            bind: { value: ["value"] },
            options: { trend: "off" },
          }) as RecipeCard,
          "total",
        ),
        scaled(
          overTime(
            "daily-total",
            counted(shown(titles.dailyTotal(name))),
            reduce("sum", field),
            undefined,
            filterDsl || undefined,
          ),
          "trend",
        ),
        histogram(),
      );
      if (split)
        cards.push(
          grouping(
            "total-by",
            counted(shown(titles.totalBy(name, nameOf(split.path)))),
            split,
            "sum",
          ),
        );
      continue;
    }
    // A running total only says how large it had grown.
    if (answer.role === "cumulative") {
      cards.push(histogram());
      continue;
    }
    const [summary] = numericCards(source, eventKey, field, name);
    cards.push(
      scaled(
        {
          ...where(summary!, filterDsl),
          title: shown(titles.statistics(name)),
        },
        "statistics",
        factor,
        ["average", "median", "p90"],
      ),
      histogram(),
      scaled(
        overTime(
          "daily-average",
          shown(titles.dailyAverage(name)),
          reduce("avg", field),
          undefined,
          filterDsl || undefined,
        ),
        "trend",
      ),
    );
    if (split)
      cards.push(
        grouping(
          "average-by",
          shown(titles.averageBy(name, nameOf(split.path))),
          split,
          "avg",
        ),
      );
  }

  for (const entry of ofRole("category"))
    // A single value has nothing to compare, and a twin only repeats.
    if (
      !redundant.has(entry.path) &&
      (entry.moreValues || entry.values.length > 1)
    )
      cards.push(byValue(entry));

  for (const { path, valueType, values, moreValues } of ofRole("identifier")) {
    // A value that never repeats only counts the events again.
    if (
      moreValues &&
      values.length &&
      values.every((item) => item.events === 1)
    )
      continue;
    const name = nameOf(path);
    const field = propertyField(path, valueType as "string" | "number");
    cards.push({
      ...distinctCard(source, eventKey, field, name),
      title: titles.distinct(name),
    });
  }

  if (context?.pages !== false)
    cards.push(
      breakdown(
        "by-page",
        titles.page,
        source,
        keys,
        { kind: "visit", field: "pathname" },
        measures,
      ),
    );
  const result = assembleAnalysis(source, cards, undefined);
  if (!result.ok) return result;
  const { layout } = result.config;
  return {
    ...result,
    config: {
      ...result.config,
      layout: { ...layout, items: fillRows(layout.items) },
    },
  };
}
