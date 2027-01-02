/** What was confirmed about an event and is kept for the next analysis of it.
 * It says what fields mean, never what was read: that changes with the time. */
import { personalText } from "@/lib/custom-dashboards/presets/examples";
import type { GuidedField } from "@/lib/custom-dashboards/presets/guided";

import { hashOf } from "./profile";
import {
  type Answers,
  answerTo,
  type Question,
  type QuestionKind,
} from "./semantics";

/** The base of a share and what is worth looking at together depend on the
 * records that are read and on the one analysis, so they are asked again. */
export const KEPT_KINDS = [
  "role",
  "unit",
  "minor",
  "repeat",
  "object",
  "carrier",
  "goalOf",
  "addable",
  "reached",
  "tests",
] as const satisfies readonly QuestionKind[];
export const MEANING_LIMITS = {
  answers: 64,
  values: 32,
  text: 512,
  seen: 128,
} as const;

export interface KeptAnswer {
  readonly values: readonly string[];
  /** The fields it speaks of, each with the type that it had. */
  readonly types: readonly (readonly [path: string, type: string])[];
  /** Marks of all values that there were to choose from. The values that
   * were not chosen are not kept themselves. */
  readonly seen: readonly string[];
}
/** By the id of the question. */
export type Meaning = Readonly<Record<string, KeptAnswer>>;
/** What to keep anew, and null for what to forget. */
export type MeaningChange = Readonly<Record<string, KeptAnswer | null>>;

const isKept = ({ kind }: Question) =>
  (KEPT_KINDS as readonly string[]).includes(kind);
const typeOf = (field: GuidedField) =>
  field.mixed ? "mixed" : String(field.valueType);
const markOf = (value: string) => hashOf(value).toString(36);
/** The field that an option names, as "/plan" or "by:/currency". */
const namedBy = (value: string) =>
  value.startsWith("/")
    ? [value]
    : value.startsWith("by:/")
      ? [value.slice(3)]
      : [];
const REACHED = "reached:";

/** The kept answers that still hold for the fields as they are now. One that
 * does not is no answer, so that its question is asked again. */
export function recall(
  meaning: Meaning | undefined,
  fields: readonly GuidedField[],
): Answers {
  const at = new Map(fields.map((field) => [field.path, field]));
  return Object.fromEntries(
    Object.entries(meaning ?? {}).flatMap(([id, { values, types, seen }]) => {
      const same = types.every(([path, type]) => {
        const field = at.get(path);
        return field !== undefined && typeOf(field) === type;
      });
      // A value that nobody has looked at may be a result as well.
      const known =
        !id.startsWith(REACHED) ||
        (at.get(id.slice(REACHED.length))?.values ?? []).every(
          ({ value }) =>
            typeof value === "boolean" ||
            value === null ||
            value === "" ||
            seen.includes(markOf(String(value))),
        );
      return same && known ? [[id, values] as const] : [];
    }),
  );
}

/** One that is too long or personal is left out, not cut, and the others are
 * kept without it. */
const fits = (id: string, { values, types }: KeptAnswer) =>
  values.length <= MEANING_LIMITS.values &&
  values.every((value) => !personalText(value)) &&
  [id, ...values, ...types.map(([path]) => path)].every(
    ({ length }) => length <= MEANING_LIMITS.text,
  );

const alike = (first: readonly string[], second: readonly string[]) =>
  first.length === second.length &&
  first.every((value) => second.includes(value));

/** How what was answered differs from what is kept. */
export function meaningChange(
  asked: readonly Question[],
  answers: Answers,
  meaning: Meaning | undefined,
  fields: readonly GuidedField[],
): MeaningChange {
  const kept = recall(meaning, fields);
  const at = new Map(fields.map((field) => [field.path, field]));
  return Object.fromEntries(
    asked.filter(isKept).flatMap((question): [string, KeptAnswer | null][] => {
      const { id, kind, path } = question;
      const answer = answerTo(question, answers);
      if (answer.state !== "known")
        // What was taken back is not to come up again. One that no longer
        // fits the records of this time may fit those of another.
        return kept[id] && !alike(kept[id], answers[id] ?? [])
          ? [[id, null]]
          : [];
      const { values } = answer;
      if (kept[id] && alike(kept[id], values)) return [];
      const paths = new Set([
        ...(path ? [path] : []),
        // A result may look like a field, as "/paid" does.
        ...(kind === "reached" ? [] : values.flatMap(namedBy)),
      ]);
      const next: KeptAnswer = {
        values,
        types: [...paths].flatMap((entry) => {
          const field = at.get(entry);
          return field ? [[entry, typeOf(field)] as const] : [];
        }),
        seen:
          kind === "reached"
            ? [
                ...new Set([
                  ...question.options.map(({ value }) => markOf(value)),
                  // Other times have had other values.
                  ...(meaning?.[id]?.seen ?? []),
                ]),
              ].slice(0, MEANING_LIMITS.seen)
            : [],
      };
      if (fits(id, next)) return [[id, next]];
      return kept[id] ? [[id, null]] : [];
    }),
  );
}
