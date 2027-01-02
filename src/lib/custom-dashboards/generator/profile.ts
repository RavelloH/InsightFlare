/** What the records of one event show by themselves, without any meaning. */
import {
  isAmountOf,
  isCode,
  isDuration,
  isEarlier,
  isGoal,
  isGrade,
  isHeld,
  isMoney,
  isName,
  isObject,
  isPrice,
  isRunning,
  isStatus,
  isStep,
  isTest,
  named,
  WAYS,
} from "@/lib/custom-dashboards/presets/field-hints";
import {
  answerable,
  choicesOf,
  environmentField,
  type GuidedField,
  type GuidedFields,
  namesCurrency,
  privateField,
  redundantFields,
  repeatedFields,
  yesValues,
} from "@/lib/custom-dashboards/presets/guided";
import { fieldProblem } from "@/lib/custom-dashboards/presets/metrics";

export interface EventRead extends GuidedFields {
  readonly eventKey: string;
}

export interface FieldProfile {
  readonly path: string;
  readonly field: GuidedField;
  /** The part of the records that have it, 0 to 1. */
  readonly coverage: number;
  /** How many different values it has, as far as that is known. */
  readonly kinds: number;
  /** Whether that is all of them. */
  readonly counted: boolean;
  /** The length of its longest value that was read. */
  readonly longest: number;
  /** The few numbers it is ever one of, from the lowest, where that is so. */
  readonly steps?: readonly number[];
}

export interface EventProfile {
  readonly read: EventRead;
  readonly records: number;
  /** Texts, yes or no, and codes that records can be told apart by. */
  readonly dimensions: readonly FieldProfile[];
  /** Numbers that might be worked with, once it is known what they are. */
  readonly numbers: readonly FieldProfile[];
  /** Fields whose values may say how a record ended. */
  readonly outcomes: readonly FieldProfile[];
  /** Says which way each amount goes, where the event tells it. */
  readonly ways?: FieldProfile;
  /** Fields that may name what a record is about. */
  readonly objects: readonly FieldProfile[];
  /** Splits the records exactly as another field does, mapped to that one. */
  readonly repeats: ReadonlyMap<string, string>;
  readonly at: (path: string) => FieldProfile | undefined;
}

/** How wide a text is, in letters: a Chinese one takes the room of two. */
export const widthOf = (text: string) =>
  [...text].reduce(
    (width, letter) => width + (letter.codePointAt(0)! > 0x2e7f ? 2 : 1),
    0,
  );

/** The same number for the same text, to tell texts apart by. */
export function hashOf(text: string) {
  let hash = 0x811c9dc5;
  for (const char of text)
    hash = Math.imul(hash ^ char.codePointAt(0)!, 0x01000193) >>> 0;
  return hash;
}

export const byCodePoint = (a: string, b: string) =>
  a < b ? -1 : a > b ? 1 : 0;

/** More groups than these are only worth a list when somebody asks for it. */
const MANY = 30;
const FEW_CODES = 10;
/** Numbers that come back this often were chosen and not measured. */
const MOST_STEPS = 12;
const TIMES_EACH = 4;
const OUTCOME_WORDS =
  /^(ok|success|succeeded|successful|completed?|done|paid|fail(ed|ure)?|errors?|cancell?ed|rejected|timeout|expired|成功|失败|失敗|已完成|已取消)$/i;

const isStatusCode = (field: GuidedField) =>
  field.valueType === "number" &&
  choicesOf(field).length > 1 &&
  choicesOf(field).every((value) => /^[1-5]\d\d$/.test(value));
/** Moments between 2001 and 2100, as seconds or as milliseconds. */
const isMoment = ({ path, values }: GuidedField) =>
  named(path, ["at", "time", "ts", "on"], /时间|時間|日時/) &&
  values.length > 0 &&
  values.every(({ value }) =>
    [1, 1000].some(
      (by) =>
        Number(value) >= 978_307_200 * by && Number(value) < 4_102_444_800 * by,
    ),
  );
function stepsOf(field: GuidedField) {
  const values = [...new Set(choicesOf(field))].map(Number);
  return field.valueType === "number" &&
    !field.mixed &&
    !field.moreValues &&
    values.length > 1 &&
    values.length <= MOST_STEPS &&
    field.events >= values.length * TIMES_EACH
    ? values.sort((a, b) => a - b)
    : undefined;
}
/** Written as 0 and 1, yes and no or the like. */
const isFlag = (field: GuidedField) =>
  yesValues(field) !== null &&
  // A number that was never anything but 1 is more likely a count.
  (field.valueType !== "number" || choicesOf(field).length === 2);

/** The focus is what the reader picked: nothing of it is left out for its
 * name or its number of values, only for what it holds. */
export function profileEvent(
  read: EventRead,
  focus: readonly string[] = [],
): EventProfile {
  const { eventKey, context } = read;
  const records = context.records;
  const open = read.fields.filter(
    (field) =>
      field.events > 0 &&
      !privateField(eventKey, field) &&
      (focus.includes(field.path) || !environmentField(field.path)),
  );
  const plain = open.filter(answerable);
  const renamed = redundantFields(
    plain,
    context.twins.filter(
      ([first, second]) =>
        plain.find(({ path }) => path === first)?.valueType ===
        plain.find(({ path }) => path === second)?.valueType,
    ),
  );
  const described = new Map(
    open
      .map((field): FieldProfile => {
        const values = choicesOf(field);
        return {
          path: field.path,
          field,
          coverage: records ? Math.min(1, field.events / records) : 0,
          kinds: field.distinct ?? values.length,
          counted: field.distinct !== undefined || !field.moreValues,
          longest: Math.max(0, ...values.map(widthOf)),
          steps: stepsOf(field),
        };
      })
      // The order that the fields were recorded in says nothing.
      .sort((a, b) => byCodePoint(a.path, b.path))
      .map((entry) => [entry.path, entry]),
  );
  const asked = (path: string) => focus.includes(path);
  const fields = [...described.values()].filter(
    ({ path }) => asked(path) || !renamed.has(path),
  );
  const answering = fields.filter(({ field }) => answerable(field));
  const flags = answering.filter(({ field }) => isFlag(field));
  /** Marks records of a test, which are a question and no finding. */
  const marksTests = (entry: FieldProfile) =>
    !asked(entry.path) && isTest(entry.path) && flags.includes(entry);
  const fewCodes = ({ field, kinds, counted }: FieldProfile) =>
    counted &&
    kinds <= FEW_CODES &&
    (isCode(field.path) || isStatusCode(field)) &&
    choicesOf(field).every((value) => /^-?\d+$/.test(value));
  const fit = (entry: FieldProfile) =>
    (asked(entry.path) ? 10 : 0) +
    entry.coverage * 4 +
    (entry.kinds <= MANY ? 2 : 0) +
    (isName(entry.path) ? 0.5 : 0) -
    (isGrade(entry.path) || isEarlier(entry.path) ? 1 : 0) -
    // A unit splits amounts, and a yes or no tells less than a name.
    (namesCurrency(entry.field) || named(entry.path, ["unit", "uom"]) ? 1 : 0) -
    (flags.includes(entry) ? 0.75 : 0) -
    // What is deep inside a record is seldom what it is about.
    (entry.path.split("/").length - 2) * 0.25;
  const dimensions = answering
    .filter(
      (entry) =>
        entry.kinds > 1 &&
        !marksTests(entry) &&
        (asked(entry.path)
          ? entry.field.valueType !== "number" || entry.kinds <= MANY
          : entry.field.valueType === "number"
            ? flags.includes(entry) || fewCodes(entry)
            : !isObject(entry.path) &&
              // One value for nearly each record names it.
              (entry.kinds <= MANY || entry.kinds * 4 <= entry.field.events)),
    )
    // What holds more different values tells more, as long as it can be read.
    .sort(
      (a, b) =>
        fit(b) - fit(a) || b.kinds - a.kinds || byCodePoint(a.path, b.path),
    );
  const repeats = repeatedFields(
    dimensions.map(({ field }) => field),
    context.twins,
  );
  const outcomes = answering
    .filter((entry) => asked(entry.path) || !isEarlier(entry.path))
    .filter(
      (entry) =>
        (flags.includes(entry) && !marksTests(entry)) ||
        (!flags.includes(entry) &&
          entry.counted &&
          entry.kinds > 1 &&
          entry.kinds <= FEW_CODES * 2 &&
          (isStatusCode(entry.field) ||
            (entry.field.valueType === "string" &&
              (isStatus(entry.path) ||
                choicesOf(entry.field).some((value) =>
                  OUTCOME_WORDS.test(value),
                ))))),
    )
    .sort(
      (a, b) =>
        Number(asked(b.path)) - Number(asked(a.path)) ||
        Number(isStatus(b.path)) - Number(isStatus(a.path)) ||
        b.coverage - a.coverage ||
        byCodePoint(a.path, b.path),
    );
  /** The same amount once more, in its smallest unit. */
  const inCents = ({ path }: FieldProfile) =>
    named(path, ["cents", "cent"]) &&
    fields.some(
      (other) =>
        other.path !== path &&
        other.field.valueType === "number" &&
        other.path.toLowerCase() ===
          path.toLowerCase().replace(/_?cents?$/, ""),
    );
  /** Its name says that it is looked at for its own sake. */
  const telling = ({ path, steps }: FieldProfile) =>
    (steps !== undefined && isStep(path)) ||
    [isGoal, isRunning, isMoney, isPrice, isDuration, isAmountOf, isHeld].some(
      (says) => says(path),
    );
  const numbers = fields
    .filter(
      (entry) =>
        fieldProblem(read.fields, entry.path, "number") === null &&
        // Text among mostly numbers is left out of the figure.
        (!entry.field.mixed ||
          (entry.field.numbers ?? 0) > (entry.field.others ?? 0)) &&
        (asked(entry.path) ||
          (!flags.includes(entry) &&
            !inCents(entry) &&
            !isCode(entry.path) &&
            !isObject(entry.path) &&
            !isStatusCode(entry.field) &&
            !isMoment(entry.field) &&
            // The same target every time is one all the same.
            (entry.field.mixed || entry.kinds > 1 || isGoal(entry.path)))),
    )
    .sort(
      (a, b) =>
        Number(asked(b.path)) - Number(asked(a.path)) ||
        b.coverage - a.coverage ||
        Number(telling(b)) - Number(telling(a)) ||
        b.kinds - a.kinds ||
        byCodePoint(a.path, b.path),
    );
  const objects = answering
    .filter(
      (entry) =>
        entry.field.valueType !== "boolean" &&
        !flags.includes(entry) &&
        entry.kinds > 1 &&
        entry.kinds < entry.field.events &&
        (asked(entry.path) ||
          isObject(entry.path) ||
          entry.field.valueType === "string"),
    )
    .sort(
      (a, b) =>
        Number(isObject(b.path)) - Number(isObject(a.path)) ||
        b.coverage - a.coverage ||
        b.kinds - a.kinds ||
        byCodePoint(a.path, b.path),
    );
  return {
    read,
    records,
    dimensions,
    numbers,
    outcomes,
    ways: dimensions.find(({ field }) =>
      choicesOf(field).every((value) => WAYS.test(value)),
    ),
    objects,
    repeats,
    at: (path) => described.get(path),
  };
}
