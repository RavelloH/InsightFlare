/** What the records do not say and a figure depends on. Every question is
 * about the event, not about one card, so one answer holds for all of them. */
import {
  isAmountOf,
  isDuration,
  isHeld,
  isMoney,
  isObject,
  isOnce,
  isPrice,
  isTest,
} from "@/lib/custom-dashboards/presets/field-hints";
import {
  choicesOf,
  namesCurrency,
  unitHints,
  yesValues,
} from "@/lib/custom-dashboards/presets/guided";
import {
  type MetricCondition,
  type MetricUnit,
  readsLevel,
} from "@/lib/custom-dashboards/presets/metrics";

import type { EventProfile, FieldProfile } from "./profile";

export const NUMBER_ROLES = ["adds", "measures", "stands", "names"] as const;
/** What a number is: an amount that each record adds, a reading that stands
 * for itself, how something stands at that time, or only a code. */
export type NumberRole = (typeof NUMBER_ROLES)[number];

export type QuestionKind =
  | "role"
  | "unit"
  | "minor"
  | "repeat"
  | "object"
  | "addable"
  | "reached"
  | "base"
  | "tests";

export interface QuestionOption {
  readonly value: string;
  /** The records that have it, where the option is a value of the field. */
  readonly events?: number;
}
export interface Question {
  /** Stays the same whatever else the event records. */
  readonly id: string;
  readonly kind: QuestionKind;
  /** The field it is about; none where it is about the records. */
  readonly path?: string;
  readonly options: readonly QuestionOption[];
  readonly multiple?: true;
  /** What the name suggests. It is shown, and never taken as an answer. */
  readonly hint?: string;
  /** The questions whose answers led to this one. */
  readonly requires: readonly string[];
  /** What was read, to show with the question. */
  readonly seen: {
    readonly records?: number;
    readonly total?: number;
    readonly distinct?: number;
    readonly examples?: readonly string[];
  };
}

/** The answer that leaves out whatever depends on it. */
export const SKIP = "?";
export const ONE_UNIT = "one";
export const NO_OBJECT = "none";
/** In front of the field that names each record's unit. */
const BY = "by:";

/** The chosen options of each question, by its id. */
export type Answers = Readonly<Record<string, readonly string[]>>;

export type Answer =
  | { readonly state: "open" | "skipped" }
  | { readonly state: "known"; readonly values: readonly string[] };

/** What was answered, as far as the question still offers it. */
export function answerTo(question: Question, answers: Answers): Answer {
  const given = answers[question.id] ?? [];
  if (given.includes(SKIP)) return { state: "skipped" };
  const offered = question.options.map(({ value }) => value);
  // Part of an answer is another answer, so it is asked again.
  return given.length &&
    given.every((value) => offered.includes(value)) &&
    (question.multiple || given.length === 1)
    ? { state: "known", values: given }
    : { state: "open" };
}

const options = (...values: string[]) => values.map((value) => ({ value }));
const examplesOf = ({ field }: FieldProfile) => choicesOf(field).slice(0, 3);

export const roleQuestion = (entry: FieldProfile): Question => ({
  id: `role:${entry.path}`,
  kind: "role",
  path: entry.path,
  options: options(...NUMBER_ROLES),
  hint:
    readsLevel(entry.path) || isHeld(entry.path)
      ? "stands"
      : isDuration(entry.path) || isPrice(entry.path)
        ? "measures"
        : isMoney(entry.path) || isAmountOf(entry.path)
          ? "adds"
          : undefined,
  requires: [],
  seen: { examples: examplesOf(entry), distinct: entry.kinds },
});

const MAX_UNIT_FIELDS = 3;
const MAX_UNITS = 30;

export function unitQuestion(
  entry: FieldProfile,
  { read, dimensions }: EventProfile,
): Question {
  const { path } = entry;
  const { unitField, unit } = unitHints(path, read.fields);
  const fields = dimensions
    .filter(
      ({ field, kinds, counted }) =>
        field.valueType === "string" && counted && kinds <= MAX_UNITS,
    )
    .sort(
      (a, b) =>
        Number(b.path === unitField) - Number(a.path === unitField) ||
        Number(namesCurrency(b.field)) - Number(namesCurrency(a.field)),
    );
  // A unit that never changes splits nothing, and still says what it is.
  const constant = read.fields.find((field) => field.path === unitField);
  const paths = [
    ...new Set([
      ...(constant ? [constant.path] : []),
      ...fields.map((field) => field.path),
    ]),
  ].slice(0, MAX_UNIT_FIELDS);
  const money = isMoney(path) || isPrice(path);
  return {
    id: `unit:${path}`,
    kind: "unit",
    path,
    options: options(
      ONE_UNIT,
      ...(money ? [] : ["ms", "s", "min", "percent", "bytes"]),
      ...paths.map((field) => BY + field),
    ),
    hint: unitField
      ? BY + unitField
      : unit &&
        ({ ms: "ms", s: "s", "%": "percent", B: "bytes" } as const)[unit],
    requires: [`role:${path}`],
    seen: { examples: examplesOf(entry) },
  };
}

/** What an answer about a unit says: the unit, and the field that splits the
 * figure, because two units are never added up. */
export function unitAnswer(
  value: string,
  profile: EventProfile,
): { readonly unit: MetricUnit; readonly split?: string } {
  if (value.startsWith(BY)) {
    const path = value.slice(BY.length);
    const field = profile.read.fields.find((entry) => entry.path === path)!;
    return namesCurrency(field)
      ? { unit: { kind: "currency", path }, split: path }
      : { unit: { kind: "none" }, split: path };
  }
  switch (value) {
    case "ms":
    case "s":
    case "min":
      return { unit: { kind: "duration", recorded: value } };
    case "percent":
      return { unit: { kind: "percent", recorded: "percent" } };
    case "bytes":
      return { unit: { kind: "bytes", shown: "MiB" } };
    default:
      return { unit: { kind: "none" } };
  }
}

/** Whether amounts are in cents: never where one of them has decimals. */
export const minorQuestion = (
  entry: FieldProfile,
  profile: EventProfile,
): Question | undefined =>
  entry.field.values.every(({ value }) => Number.isInteger(Number(value)))
    ? {
        id: `minor:${entry.path}`,
        kind: "minor",
        path: entry.path,
        options: options("minor", "major"),
        hint: unitHints(entry.path, profile.read.fields).cents
          ? "minor"
          : undefined,
        requires: [`role:${entry.path}`, `unit:${entry.path}`],
        seen: { examples: examplesOf(entry) },
      }
    : undefined;

/** Records that seem to be about the same thing twice, as an order that was
 * reported again. A name or a value for nearly every record raises it. */
export function repeatQuestion({
  objects,
}: EventProfile): Question | undefined {
  const entry = objects.find(
    ({ path, kinds, counted, field }) =>
      counted && (isOnce(path) || (isObject(path) && kinds * 2 > field.events)),
  );
  return (
    entry && {
      id: `repeat:${entry.path}`,
      kind: "repeat",
      path: entry.path,
      options: options("once", "every"),
      requires: [],
      seen: { records: entry.field.events, distinct: entry.kinds },
    }
  );
}

const MAX_OBJECTS = 5;
/** Which field names the thing whose state a record tells. */
export const objectQuestion = ({
  objects,
}: EventProfile): Question | undefined =>
  objects.length
    ? {
        id: "object",
        kind: "object",
        options: options(
          ...objects.slice(0, MAX_OBJECTS).map(({ path }) => path),
          NO_OBJECT,
        ),
        hint: isObject(objects[0]!.path) ? objects[0]!.path : undefined,
        requires: [],
        seen: {},
      }
    : undefined;

export const addableQuestion = (entry: FieldProfile): Question => ({
  id: `addable:${entry.path}`,
  kind: "addable",
  path: entry.path,
  options: options("yes", "no"),
  requires: [`role:${entry.path}`, "object"],
  seen: { examples: examplesOf(entry) },
});

export const reachedQuestion = (entry: FieldProfile): Question => ({
  id: `reached:${entry.path}`,
  kind: "reached",
  path: entry.path,
  options:
    entry.field.valueType === "boolean"
      ? options("true", "false")
      : entry.field.values.flatMap(({ value, events }) =>
          value === null || value === ""
            ? []
            : [{ value: String(value), events }],
        ),
  multiple: true,
  requires: [],
  seen: { records: entry.field.events },
});

export const baseQuestion = (
  entry: FieldProfile,
  records: number,
): Question | undefined =>
  entry.field.events < records
    ? {
        id: `base:${entry.path}`,
        kind: "base",
        path: entry.path,
        options: options("all", "answered"),
        requires: [`reached:${entry.path}`],
        seen: { records: entry.field.events, total: records },
      }
    : undefined;

/** Records of a test, when the event marks any. */
export function testQuestions({ read, at }: EventProfile): Question[] {
  return read.fields
    .flatMap((field): Question[] => {
      const yes = isTest(field.path) && at(field.path) && yesValues(field);
      const count = field.values
        .filter(({ value }) => yes && yes.includes(String(value)))
        .reduce((sum, { events }) => sum + events, 0);
      return yes && count
        ? [
            {
              id: `tests:${field.path}`,
              kind: "tests",
              path: field.path,
              options: options("exclude", "include"),
              requires: [],
              seen: { records: count, examples: [yes[0]!] },
            },
          ]
        : [];
    })
    .sort((a, b) => (a.id < b.id ? -1 : 1));
}

export const withoutTests = (
  question: Question,
  profile: EventProfile,
): MetricCondition => ({
  path: question.path!,
  operator: "isNot",
  values: yesValues(profile.at(question.path!)!.field)!,
});
