/** Every figure an event could answer, with what has to be known first. A
 * figure is only worked out once all of that was said. */
import { isCode, named } from "@/lib/custom-dashboards/presets/field-hints";
import { daily } from "@/lib/custom-dashboards/presets/metric-groups";
import type {
  Metric,
  MetricCondition,
  MetricGroup,
  MetricUnit,
} from "@/lib/custom-dashboards/presets/metrics";

import { byCodePoint, type EventProfile, type FieldProfile } from "./profile";
import {
  addableQuestion,
  type Answers,
  answerTo,
  baseQuestion,
  minorQuestion,
  NO_OBJECT,
  objectQuestion,
  type Question,
  reachedQuestion,
  repeatQuestion,
  roleQuestion,
  testQuestions,
  unitAnswer,
  unitQuestion,
  withoutTests,
} from "./semantics";

export const DIRECTIONS = [
  "activity",
  "categories",
  "numbers",
  "states",
  "relations",
] as const;
/** What a reader can care about, whatever the event is. */
export type Direction = (typeof DIRECTIONS)[number];
/** What a card is there for. */
export type Part = "figure" | "trend" | "breakdown";

export interface Candidate {
  /** Says what it is, so it stays the same when other things change. */
  readonly key: string;
  readonly direction: Direction;
  /** The field it is about, or "records". */
  readonly subject: string;
  readonly part: Part;
  readonly worth: number;
  readonly state: "ready" | "pending" | "skipped" | "unsupported";
  readonly metric?: Metric;
  /** The field whose values are units that one axis cannot hold. */
  readonly split?: string;
  /** The questions it depends on, as far as they can be asked yet. */
  readonly questions: readonly Question[];
  /** The answers that it rests on, by question. */
  readonly basis: Answers;
  /** Why it cannot be worked out: how things stood earlier is not recorded. */
  readonly reason?: "asOf" | "noObject";
}

export interface Wishes {
  /** All of them when nothing was picked. */
  readonly directions?: readonly Direction[];
  /** The fields to look at, before those that are found. */
  readonly fields?: readonly string[];
}

const NUMBERS = 2;
const DIMENSIONS = 3;
const OUTCOMES = 2;
const UNITS = 2;
/** More lines than these cannot be told apart. */
const LINES = 5;

const by = (path: string): MetricGroup => ({ kind: "field", path });

type Ask = (question: Question) => readonly string[] | undefined;
type Made = {
  readonly metric: Metric;
  readonly split?: string;
} | null;

/** The fields of a list that were picked, or the first few of it. */
const picked = (
  list: readonly FieldProfile[],
  fields: readonly string[],
  limit: number,
) => {
  const wanted = list.filter(({ path }) => fields.includes(path));
  return wanted.length ? wanted : list.slice(0, limit);
};

export function collectCandidates(
  profile: EventProfile,
  answers: Answers,
  { directions = DIRECTIONS, fields = [] }: Wishes = {},
): Candidate[] {
  const { read, records } = profile;
  const list: Candidate[] = [];
  const tests = testQuestions(profile);
  const real = tests.flatMap((question): MetricCondition[] => {
    const said = answerTo(question, answers);
    return said.state === "known" && said.values[0] === "exclude"
      ? [withoutTests(question, profile)]
      : [];
  });
  const known = (question: Question | undefined) => {
    const said = question && answerTo(question, answers);
    return said?.state === "known" ? said.values : undefined;
  };
  const make = (
    metric: Partial<Metric> & Pick<Metric, "operation">,
  ): Metric => ({
    groups: [],
    unit: { kind: "none" },
    ...metric,
    conditions: [...(metric.conditions ?? []), ...real],
  });
  const suggest = (
    about: Pick<
      Candidate,
      "key" | "direction" | "subject" | "part" | "worth" | "reason"
    >,
    build: (ask: Ask) => Made,
  ) => {
    if (!directions.includes(about.direction)) return;
    const questions: Question[] = [];
    const basis: Record<string, readonly string[]> = {};
    let skipped = false;
    let open = false;
    const made = build((question) => {
      if (!questions.some(({ id }) => id === question.id))
        questions.push(question);
      const said = answerTo(question, answers);
      if (said.state === "known") {
        basis[question.id] = said.values;
        return said.values;
      }
      if (said.state === "skipped") skipped = true;
      else open = true;
      return undefined;
    });
    // Nothing is missing, and it still is no figure: the answers rule it out.
    if (!made && !open && !skipped) return;
    list.push({
      ...about,
      questions,
      basis,
      state: about.reason
        ? "unsupported"
        : skipped
          ? "skipped"
          : open
            ? "pending"
            : "ready",
      ...(made && !open && !skipped && !about.reason ? made : {}),
    });
  };
  /** A figure about the business has to know which records are real. */
  const askTests = (ask: Ask) =>
    tests.map(ask).every((said) => said !== undefined);

  // How many records there are is true whatever they mean.
  const activity = { direction: "activity", subject: "records" } as const;
  const count = make({ operation: "count" });
  suggest({ ...activity, key: "count", part: "figure", worth: 100 }, () => ({
    metric: count,
  }));
  suggest({ ...activity, key: "count:day", part: "trend", worth: 95 }, () => ({
    metric: daily(count),
  }));
  for (const [operation, worth] of [
    ["visitors", 70],
    ["sessions", 58],
  ] as const)
    if (read.context[operation] === "all")
      suggest({ ...activity, key: operation, part: "figure", worth }, () => ({
        metric: make({ operation }),
      }));

  const numbers = picked(profile.numbers, fields, NUMBERS);
  const codes = profile.numbers.filter(
    (entry) => known(roleQuestion(entry))?.[0] === "names" && entry.kinds <= 30,
  );
  const dimensions = [
    ...profile.dimensions,
    ...codes.filter((entry) => !profile.dimensions.includes(entry)),
  ];
  /** Fields that only say what an amount is in tell little by themselves. */
  const units = new Set(
    numbers.flatMap((entry) => {
      const said = known(unitQuestion(entry, profile));
      const split = said && unitAnswer(said[0]!, profile).split;
      return split && !fields.includes(split) ? [split] : [];
    }),
  );
  for (const [index, entry] of picked(
    dimensions,
    fields,
    DIMENSIONS,
  ).entries()) {
    const metric = make({ operation: "count", groups: [by(entry.path)] });
    const about = { direction: "categories", subject: entry.path } as const;
    suggest(
      {
        ...about,
        key: `count:by:${entry.path}`,
        part: "breakdown",
        worth: 66 - index * 5 - (units.has(entry.path) ? 20 : 0),
      },
      () => ({ metric }),
    );
    if (!index && entry.counted && entry.kinds <= LINES)
      suggest(
        {
          ...about,
          key: `count:by:${entry.path}:day`,
          part: "trend",
          worth: 52,
        },
        () => ({ metric: daily(metric) }),
      );
  }

  const textOutcomes = profile.outcomes.filter(
    ({ field }) => field.valueType === "string",
  );
  const [ending] = textOutcomes;
  /** What figures are split by, never what they are already about. */
  const splitFor = (...taken: readonly (string | undefined)[]) =>
    dimensions.find(
      ({ path }) =>
        !taken.includes(path) &&
        !profile.outcomes.some((entry) => entry.path === path),
    );
  const unitOf = (entry: FieldProfile, ask: Ask) => {
    const said = ask(unitQuestion(entry, profile));
    if (!said) return null;
    const { unit, split } = unitAnswer(said[0]!, profile);
    if (unit.kind !== "currency") return { unit, split };
    const question = minorQuestion(entry, profile);
    const minor = question ? ask(question) : ["major"];
    return minor
      ? {
          unit: { ...unit, minor: minor[0] === "minor" } as MetricUnit,
          split,
        }
      : null;
  };
  /** One stretch of a figure for each of its most frequent units, because no
   * axis holds two of them. */
  const eachUnit = (entry: FieldProfile) => {
    const said = known(unitQuestion(entry, profile));
    const split = said && unitAnswer(said[0]!, profile).split;
    const values = split
      ? [...read.fields.find(({ path }) => path === split)!.values]
          .filter(({ value }) => value !== null && value !== "")
          .sort(
            (a, b) =>
              b.events - a.events ||
              byCodePoint(String(a.value), String(b.value)),
          )
      : [];
    return values.length > 1
      ? values.slice(0, UNITS).map(({ value }, index) => ({
          suffix: `=${String(value)}`,
          index,
          only: [
            { path: split!, operator: "is", values: [String(value)] },
          ] as MetricCondition[],
        }))
      : [{ suffix: "", index: 0, only: [] as MetricCondition[] }];
  };
  const splitOver = (split: string | undefined) =>
    split && (profile.at(split)?.kinds ?? 1) > 1 ? split : undefined;
  const objects = objectQuestion(profile);
  /** What came in and what went out are two totals, never one. */
  const ways = profile.ways?.path;

  for (const [index, entry] of numbers.entries()) {
    const { path } = entry;
    const less = index * 9 + (1 - entry.coverage) * 20;
    const about = { direction: "numbers", subject: path } as const;
    const isRole = (ask: Ask, role: string) =>
      ask(roleQuestion(entry))?.[0] === role;

    /** A total: one unit at a time, and each thing as often as was said. */
    const total = (ask: Ask, only: readonly MetricCondition[] = []) => {
      if (!isRole(ask, "adds")) return null;
      const unit = unitOf(entry, ask);
      const again = repeatQuestion(profile);
      const repeat = again ? ask(again) : ["every"];
      const reached = ending ? ask(reachedQuestion(ending)) : [];
      const sure = askTests(ask);
      if (!unit || !repeat || !reached || !sure) return null;
      const split = only.length ? undefined : splitOver(unit.split);
      const apart = [split, ways].filter((by) => by !== undefined);
      const all =
        !ending || reached.length === reachedQuestion(ending).options.length;
      return {
        split,
        metric: make({
          operation: "sum",
          path,
          unit: unit.unit,
          groups: apart.map(by),
          ...(again && repeat[0] === "once"
            ? { each: { by: again.path!, keep: "latest" as const } }
            : {}),
          conditions: [
            ...only,
            ...(all
              ? []
              : [
                  {
                    path: ending.path,
                    operator: "is" as const,
                    values: reached,
                  },
                ]),
          ],
        }),
      };
    };
    suggest(
      { ...about, key: `total:${path}`, part: "figure", worth: 92 - less },
      total,
    );
    for (const { suffix, index: nth, only } of eachUnit(entry)) {
      suggest(
        {
          ...about,
          key: `total:${path}:day${suffix}`,
          part: "trend",
          worth: 84 - less - nth * 12,
        },
        (ask) => {
          const made = total(ask, only);
          return made && { metric: daily(made.metric) };
        },
      );
      if (nth) continue;
      suggest(
        {
          ...about,
          key: `total:${path}:by${suffix}`,
          part: "breakdown",
          worth: 74 - less,
        },
        (ask) => {
          const made = total(ask, only);
          const split = splitFor(path, only[0]?.path, ways);
          return (
            made &&
            (split
              ? {
                  metric: {
                    ...made.metric,
                    groups: [by(split.path), ...made.metric.groups],
                  },
                }
              : null)
          );
        },
      );
    }

    /** A reading of each record, which has a middle and no total. */
    const reading = (
      ask: Ask,
      operation: "avg" | "p95",
      only: readonly MetricCondition[] = [],
    ) => {
      if (!isRole(ask, "measures")) return null;
      const unit = unitOf(entry, ask);
      const sure = askTests(ask);
      if (!unit || !sure) return null;
      if (operation === "p95" && unit.unit.kind !== "duration") return null;
      const split = only.length ? undefined : splitOver(unit.split);
      return {
        split,
        metric: make({
          operation,
          path,
          unit: unit.unit,
          groups: split ? [by(split)] : [],
          conditions: only,
        }),
      };
    };
    suggest(
      { ...about, key: `average:${path}`, part: "figure", worth: 86 - less },
      (ask) => reading(ask, "avg"),
    );
    suggest(
      { ...about, key: `p95:${path}`, part: "figure", worth: 82 - less },
      (ask) => reading(ask, "p95"),
    );
    for (const { suffix, index: nth, only } of eachUnit(entry)) {
      if (nth) continue;
      // How long something takes is judged by its slowest part.
      const shown = (ask: Ask) =>
        reading(ask, "p95", only) ?? reading(ask, "avg", only);
      suggest(
        {
          ...about,
          key: `reading:${path}:by${suffix}`,
          part: "breakdown",
          worth: 76 - less,
        },
        (ask) => {
          const made = shown(ask);
          const split = splitFor(path, only[0]?.path);
          return (
            made &&
            (split
              ? { metric: { ...made.metric, groups: [by(split.path)] } }
              : null)
          );
        },
      );
      suggest(
        {
          ...about,
          key: `reading:${path}:day${suffix}`,
          part: "trend",
          worth: 68 - less,
        },
        (ask) => {
          const made = shown(ask);
          return made && { metric: daily(made.metric) };
        },
      );
    }

    /** How something stands: the last record of each thing says it. */
    const standing = (ask: Ask) => {
      if (!isRole(ask, "stands")) return null;
      const unit = unitOf(entry, ask);
      const object = objects && ask(objects);
      const sure = askTests(ask);
      if (!unit || !object || object[0] === NO_OBJECT || !sure) return null;
      return { ...unit, object: object[0]! };
    };
    const held = { direction: "states", subject: path } as const;
    const only = eachUnit(entry)[0]!.only;
    suggest(
      {
        ...held,
        key: `latest:${path}`,
        part: "breakdown",
        worth: 83 - less,
        ...(objects ? {} : { reason: "noObject" as const }),
      },
      (ask) => {
        const made = standing(ask);
        return (
          made && {
            metric: make({
              operation: "latest",
              path,
              unit: made.unit,
              groups: [by(made.object)],
              conditions: only,
            }),
          }
        );
      },
    );
    /** Added up over the things, if that means anything. */
    const heldTotal = (ask: Ask) => {
      const made = standing(ask);
      if (!made || ask(addableQuestion(entry))?.[0] !== "yes") return null;
      return {
        object: made.object,
        split: splitOver(made.split),
        metric: make({
          operation: "sum",
          path,
          unit: made.unit,
          each: { by: made.object, keep: "latest" },
          groups: splitOver(made.split) ? [by(made.split!)] : [],
        }),
      };
    };
    if (objects) {
      suggest(
        { ...held, key: `standing:${path}`, part: "figure", worth: 85 - less },
        (ask) => {
          const made = heldTotal(ask);
          return made && { metric: made.metric, split: made.split };
        },
      );
      suggest(
        {
          ...held,
          key: `standing:${path}:by`,
          part: "breakdown",
          worth: 64 - less,
        },
        (ask) => {
          const made = heldTotal(ask);
          const split = made && splitFor(path, made.object, made.split);
          return split
            ? {
                metric: {
                  ...made.metric,
                  groups: [by(split.path)],
                  conditions: [...only, ...made.metric.conditions],
                },
              }
            : null;
        },
      );
      // What things held on an earlier day cannot be read.
      if (known(roleQuestion(entry))?.[0] === "stands")
        suggest(
          {
            ...held,
            key: `standing:${path}:day`,
            part: "trend",
            worth: 0,
            reason: "asOf",
          },
          () => ({ metric: count }),
        );
    }
  }

  // Where records are steps of something, its last one is how it stands.
  const state =
    ending ??
    dimensions.find(
      ({ path, field }) =>
        field.valueType === "string" &&
        named(path, ["state", "stage", "phase", "to"], /状态|狀態|阶段|階段/),
    );
  if (objects && state)
    suggest(
      {
        direction: "states",
        subject: state.path,
        key: `state:${state.path}`,
        part: "breakdown",
        worth: 78,
      },
      (ask) => {
        const object = ask(objects);
        const sure = askTests(ask);
        if (!object || !sure) return null;
        if (object[0] === NO_OBJECT || object[0] === state.path) return null;
        return {
          metric: make({
            operation: "count",
            each: {
              by: object[0]!,
              keep: "latest",
              reach: { path: state.path, operator: "present", value: "" },
            },
            groups: [by(state.path)],
          }),
        };
      },
    );

  for (const [index, entry] of picked(
    profile.outcomes,
    fields,
    OUTCOMES,
  ).entries()) {
    const about = { direction: "relations", subject: entry.path } as const;
    const less = index * 12;
    const share = (ask: Ask) => {
      const question = reachedQuestion(entry);
      const reached = ask(question);
      if (!reached) return null;
      const partial = baseQuestion(entry, records);
      const base = partial ? ask(partial) : ["all"];
      const sure = askTests(ask);
      // All of them are no part of anything.
      if (!base || !sure || reached.length === question.options.length)
        return null;
      return make({
        operation: "share",
        share: {
          conditions: [{ path: entry.path, operator: "is", values: reached }],
          base: base[0] === "answered" ? "answered" : "all",
        },
      });
    };
    suggest(
      {
        ...about,
        key: `share:${entry.path}`,
        part: "figure",
        worth: 90 - less,
      },
      (ask) => {
        const metric = share(ask);
        return metric && { metric };
      },
    );
    suggest(
      {
        ...about,
        key: `share:${entry.path}:by`,
        part: "breakdown",
        worth: 72 - less,
      },
      (ask) => {
        const metric = share(ask);
        const split = splitFor(entry.path);
        return metric && split
          ? { metric: { ...metric, groups: [by(split.path)] } }
          : null;
      },
    );
    suggest(
      {
        ...about,
        key: `share:${entry.path}:day`,
        part: "trend",
        worth: 62 - less,
      },
      (ask) => {
        const metric = share(ask);
        return metric && { metric: daily(metric) };
      },
    );
  }
  return list;
}

export interface Choice {
  readonly path: string;
  readonly chosen: boolean;
}
/** The fields that can be looked at, and those that are. */
export function fieldChoices(
  profile: EventProfile,
  { fields = [] }: Wishes = {},
): { readonly numbers: readonly Choice[]; readonly splits: readonly Choice[] } {
  const choices = (list: readonly FieldProfile[], limit: number) => {
    const shown = picked(list, fields, limit);
    return list
      .map((entry) => ({ path: entry.path, chosen: shown.includes(entry) }))
      .sort((a, b) => byCodePoint(a.path, b.path));
  };
  return {
    numbers: choices(
      profile.numbers.filter(
        ({ path }) => fields.includes(path) || !isCode(path),
      ),
      NUMBERS,
    ),
    splits: choices(profile.dimensions, DIMENSIONS),
  };
}
