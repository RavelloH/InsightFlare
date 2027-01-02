/** What is known of one event's fields: which can be used for what, what holds
 * personal data, and what a number's unit may be. */
import { currencyExponent } from "@insightflare/sdk-core/currencies";

import type { Meaning } from "@/lib/custom-dashboards/generator/meaning";
import { parseEventKey } from "@/lib/edge/analytics/contract/event-identity";

import { classifiedField, payload } from "./analyses";
import { type EventExample, personalNumber, personalText } from "./examples";
import { isName, isObject } from "./field-hints";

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
  /** Some value of it is about a person, whatever the field is called. */
  readonly personal?: true;
}

const ENVIRONMENT = ["device", "screen", "viewport", "context", "page"];
const words = (path: string) =>
  path
    // A key may hold what stands between two of them, and is written out then.
    .replaceAll("~1", "/")
    .replaceAll("~0", "~")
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

/** A number that only says how long or how many, as "queryLength" does. Of a
 * secret even that is not told. */
const isExtent = (name: readonly string[]) =>
  ["length", "len", "count", "size"].includes(name.at(-1)!) &&
  !has(name, "password", "secret", "token", "pin");

export function sensitiveField(
  eventKey: string,
  path: string,
  /** Every value of it is a number. */
  numeric = false,
) {
  const name = words(path);
  if (
    numeric &&
    isExtent(name) &&
    !PERSONAL_TEXT.test(path) &&
    !parseEventKey(eventKey)?.system
  )
    return false;
  return (
    classifiedField(eventKey, path).sensitive ||
    PERSONAL_TEXT.test(path) ||
    has(name, ...PERSONAL_WORDS) ||
    (name.includes("card") && has(name, "number", "no")) ||
    (name.at(-1) === "name" &&
      has(name, "full", "first", "last", "real", ...PERSON))
  );
}

const isNumeric = ({ valueType, mixed }: GuidedField) =>
  valueType === "number" && !mixed;

/** A field as it may leave the server: without its values where its name or
 * any one of them is personal, because few of many are as personal as all. */
export function withheldField(
  eventKey: string,
  field: GuidedField,
  /** A record was seen to hold something personal there. */
  found = false,
): GuidedField {
  const personal =
    found ||
    field.values.some(({ value }) =>
      typeof value === "string"
        ? personalText(value)
        : typeof value === "number" && personalNumber(value),
    );
  return personal || sensitiveField(eventKey, field.path, isNumeric(field))
    ? {
        ...field,
        values: [],
        moreValues: false,
        ...(personal ? { personal } : {}),
      }
    : field;
}

/** Personal by its name or by what it holds. */
export function privateField(eventKey: string, field: GuidedField) {
  return (
    field.personal === true ||
    sensitiveField(eventKey, field.path, isNumeric(field)) ||
    (field.values.length > 0 &&
      field.values.every(({ value }) => PERSONAL_VALUE.test(String(value))))
  );
}

/** What a browser adds about itself is an object of several fields. A single
 * value, as in "device: mobile", was sent to be looked at. */
export function environmentField(path: string) {
  const [root = "", ...inner] = path.slice(1).toLowerCase().split("/");
  return (
    (ENVIRONMENT.includes(root) && inner.length > 0) ||
    has(words(path), "width", "height")
  );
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

/** What a number's own name and the fields beside it say about its unit. */
export function unitHints(path: string, fields: readonly GuidedField[]) {
  const name = words(path);
  const cents = has(name, "cents", "cent");
  const money =
    cents ||
    has(name, "amount", "revenue", "total", "price", "cost", "fee") ||
    has(name, "balance") ||
    /金额|价|费|余额/.test(path);
  return {
    /** The field that names its unit or currency, when one is plain. */
    unitField: nearest(
      path,
      fields,
      money
        ? namesCurrency
        : (entry) => namesUnit(entry) && describes(entry, path, fields),
    ),
    /** A unit that the name states itself. */
    unit: SUFFIX_UNITS[name.at(-1)!],
    cents,
  };
}

/** The values a field can be filtered by. */
export function choicesOf(field: GuidedField) {
  return field.valueType === "boolean"
    ? ["true", "false"]
    : field.values.flatMap(({ value }) =>
        value === null || value === "" ? [] : [String(value)],
      );
}

export type Coverage = "all" | "some" | "none";

/** What the event's records carry besides their properties. */
export interface GuidedContext {
  readonly visitors: Coverage;
  readonly sessions: Coverage;
  readonly pages: boolean;
  /** How many records of the event were read. */
  readonly records: number;
  /** How many different ones there are, when that was counted. */
  readonly distinct?: {
    readonly visitors: number;
    readonly sessions: number;
  };
  /** Field pairs whose values were read and map one-to-one. */
  readonly twins: readonly (readonly [string, string])[];
}

/** One event as the generator asks about it. */
export interface GuidedFields {
  readonly fields: readonly GuidedField[];
  readonly context: GuidedContext;
  /** A few of its latest records, without what is personal in them. */
  readonly examples?: readonly EventExample[];
  /** What was confirmed about its fields before. */
  readonly meaning?: Meaning;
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

/** Fields that only rename another one, mapped to the field kept. */
export function redundantFields(
  fields: readonly GuidedField[],
  twins: GuidedContext["twins"],
) {
  const fieldAt = (path: string) => fields.find((field) => field.path === path);
  const length = (path: string) =>
    fieldAt(path)!.values.reduce(
      (sum, { value }) => sum + String(value).length,
      0,
    );
  const dropped = new Map<string, string>();
  for (const pair of twins) {
    if (pair.some((path) => !fieldAt(path))) continue;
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

/** Two values may come together by chance, and three hardly do. */
const LEAST_PAIRED = 3;

/** Fields that split the records exactly as another one does, whatever they are
 * called: the same figures once more. They can still be chosen. */
export function repeatedFields(
  fields: readonly GuidedField[],
  twins: GuidedContext["twins"],
): ReadonlyMap<string, string> {
  const fieldAt = (path: string) => fields.find((field) => field.path === path);
  /** What reads worse as the name of a group is the one left out. */
  const worse = (path: string) => {
    const { valueType, values } = fieldAt(path)!;
    return [
      valueType === "number" ? 1 : 0,
      isObject(path) ? 1 : 0,
      isName(path) ? 0 : 1,
      values.reduce((sum, { value }) => sum + String(value).length, 0),
    ];
  };
  const order = (a: string, b: string) => {
    const [first, second] = [worse(a), worse(b)];
    const at = first.findIndex((rank, index) => rank !== second[index]);
    return at < 0 ? (a < b ? -1 : 1) : first[at]! - second[at]!;
  };
  // Each goes to a better one, so that this comes to an end.
  const repeated = new Map<string, string>();
  const keptOf = (path: string): string =>
    repeated.has(path) ? keptOf(repeated.get(path)!) : path;
  for (const pair of twins) {
    if (pair.some((path) => (fieldAt(path)?.values.length ?? 0) < LEAST_PAIRED))
      continue;
    // All that go together are one group, whichever pairs of them were read.
    const [kept, other] = pair.map(keptOf).sort(order);
    if (kept !== other) repeated.set(other!, kept!);
  }
  return new Map([...repeated.keys()].map((path) => [path, keptOf(path)]));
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

export const matching = (field: GuidedField, values: readonly string[]) =>
  field.valueType === "string"
    ? `(${payload(field.path)} in ${JSON.stringify(values)})`
    : `(${values.map((value) => `${payload(field.path)} eq ${value}`).join(" OR ")})`;
