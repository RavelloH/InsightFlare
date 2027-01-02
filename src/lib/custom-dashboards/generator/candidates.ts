/** Every figure an event could answer, with what has to be known first. A
 * figure is only worked out once all of that was said. */
import {
  isCode,
  isHeld,
  isObject,
  named,
} from "@/lib/custom-dashboards/presets/field-hints";
import { daily } from "@/lib/custom-dashboards/presets/metric-groups";
import {
  isShaped,
  type Metric,
  type MetricCondition,
  type MetricGroup,
  type MetricUnit,
} from "@/lib/custom-dashboards/presets/metrics";
import { MAX_SPREAD } from "@/lib/custom-dashboards/presets/shaped-metrics";

import { byCodePoint, type EventProfile, type FieldProfile } from "./profile";
import {
  addableQuestion,
  type Answers,
  answerTo,
  baseQuestion,
  carrierQuestion,
  goalQuestion,
  minorQuestion,
  NO_OBJECT,
  objectQuestion,
  type Question,
  reachedQuestion,
  relatedQuestion,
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
export type Part = "figure" | "stage" | "trend" | "breakdown" | "detail";

export interface Candidate {
  /** Says what it is, so it stays the same when other things change. */
  readonly key: string;
  readonly direction: Direction;
  /** The field it is about, or "records". */
  readonly subject: string;
  readonly part: Part;
  readonly worth: number;
  /** Declined is what the answers rule out; they can still be changed. */
  readonly state: "ready" | "pending" | "skipped" | "declined" | "unsupported";
  /** Two fields that are not put together, because their units differ. */
  readonly unlike?: readonly [path: string, other: string];
  readonly metric?: Metric;
  /** Its second field only says more about the first, as an address does. */
  readonly detailed?: true;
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

const NUMBERS = 3;
const DIMENSIONS = 5;
const MAIN_DIMENSIONS = 3;
/** Texts longer than this say more than a name does. */
const LONG = 20;
const OUTCOMES = 2;
const UNITS = 2;
/** Fewer different values than these are no spread. */
const SPREAD = 8;
/** The most groups that two fields are crossed by, and the fewest points. */
const CROSSED = 12;
const POINTS = 5;
const MOST_POINTS = 100;
/** Of these, each has its steps beside it. */
const MOST_GROUPS = 20;
/** More lines than these cannot be told apart. */
const LINES = 5;

const by = (path: string): MetricGroup => ({ kind: "field", path });
const inOrder = (path: string): MetricGroup => ({
  kind: "field",
  path,
  ordered: true,
});
const isPresent = (path: string): MetricCondition => ({
  path,
  operator: "present",
  values: [],
});
/** How many different things there are, each of them once. */
const countOf = (carrier: string): Pick<Metric, "operation" | "path"> =>
  carrier === "session"
    ? { operation: "sessions" }
    : carrier === "visitor"
      ? { operation: "visitors" }
      : { operation: "distinct", path: carrier };

/** Written as a host or a path is. Words that two texts share say nothing. */
const ADDRESS = /^[^\s./\\]*[./\\]\S*$/;
/** Whether one of two fields is the address of what the other one names: most
 * of what they could come to together never does. */
function madeFrom(first: FieldProfile, second: FieldProfile) {
  const textsOf = ({ field }: FieldProfile) =>
    field.valueType === "string"
      ? field.values.flatMap(({ value }) =>
          value ? [String(value).toLowerCase()] : [],
        )
      : [];
  const [one, other] = [textsOf(first), textsOf(second)];
  const within = (names: readonly string[], texts: readonly string[]) => {
    const made = texts.filter((text) => {
      const parts = text.split(/[^\p{L}\p{N}_-]+/u);
      return (
        ADDRESS.test(text) &&
        names.some((name) => name !== text && parts.includes(name))
      );
    });
    return made.length > 1 && made.length * 2 >= texts.length;
  };
  return within(one, other) || within(other, one);
}

type Ask = (question: Question) => readonly string[] | undefined;
type Made = {
  readonly metric: Metric;
  readonly split?: string;
} | null;
type Unlike = Required<Pick<Candidate, "unlike">>;

/** The fields of a list that were picked, or the first few of it. */
const picked = (
  list: readonly FieldProfile[],
  fields: readonly string[],
  limit: number,
) => {
  const wanted = list.filter(({ path }) => fields.includes(path));
  return wanted.length ? wanted : list.slice(0, limit);
};

/** For each field the one that goes along with it and says more, such as where
 * a link leads to. Both are one list, and not two with the same figures. */
function detailsOf(profile: EventProfile, fields: readonly string[]) {
  const wanted = profile.dimensions.some(({ path }) => fields.includes(path));
  const details = new Map<string, FieldProfile>();
  for (const entry of profile.dimensions) {
    const kept = profile.repeats.get(entry.path);
    if (
      kept !== undefined &&
      !details.has(kept) &&
      (wanted
        ? fields.includes(entry.path) && fields.includes(kept)
        : entry.field.valueType === "string" && entry.longest > LONG)
    )
      details.set(kept, entry);
  }
  return details;
}

/** More of them only where no other card tells what they say: how many reached
 * a result is a figure of its own. */
function splitsOf(
  profile: EventProfile,
  list: readonly FieldProfile[],
  fields: readonly string[],
) {
  const details = [...detailsOf(profile, fields).values()];
  return picked(
    list.filter(
      (entry) =>
        !details.includes(entry) &&
        (fields.includes(entry.path) || !profile.repeats.has(entry.path)),
    ),
    fields,
    DIMENSIONS,
  ).filter(
    (entry, index) =>
      index < MAIN_DIMENSIONS ||
      fields.includes(entry.path) ||
      !profile.outcomes.includes(entry),
  );
}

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
  /** The one unit that a field names for every record with this number. */
  const soleUnit = (split: string | undefined, number: string) => {
    const field = read.fields.find(({ path }) => path === split);
    const [only, ...more] = field?.values ?? [];
    const events = read.fields.find(({ path }) => path === number)?.events;
    return only?.value && !more.length && only.events >= (events ?? Infinity)
      ? String(only.value)
      : undefined;
  };
  const coded = (unit: MetricUnit, number: string): MetricUnit => {
    const code =
      unit.kind === "currency" ? soleUnit(unit.path, number) : undefined;
    return unit.kind === "currency" && code
      ? { kind: "currency", code, minor: unit.minor }
      : unit;
  };
  /** An axis says which currency it is in, not which field says so. */
  const withCodes = (metric: Metric): Metric =>
    isShaped(metric)
      ? {
          ...metric,
          unit: coded(metric.unit, metric.path!),
          ...(metric.otherUnit
            ? { otherUnit: coded(metric.otherUnit, metric.other!) }
            : {}),
        }
      : metric;
  const suggest = (
    about: Pick<
      Candidate,
      "key" | "direction" | "subject" | "part" | "worth" | "reason"
    >,
    build: (ask: Ask) => Made | Unlike,
  ) => {
    if (!directions.includes(about.direction)) return;
    const questions: Question[] = [];
    const basis: Record<string, readonly string[]> = {};
    let skipped = false;
    let open = false;
    const result = build((question) => {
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
    const made = result && "metric" in result ? result : null;
    // Nothing is missing, and it still is no figure: the answers rule it out.
    if (!made && !open && !skipped) {
      if (questions.length)
        list.push({
          ...about,
          ...(result && "unlike" in result ? { unlike: result.unlike } : {}),
          questions,
          basis,
          state: about.reason ? "unsupported" : "declined",
        });
      return;
    }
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
      ...(made && !open && !skipped && !about.reason
        ? { ...made, metric: withCodes(made.metric) }
        : {}),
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
  ].filter(({ path }) => fields.includes(path) || !profile.repeats.has(path));
  /** Fields that only say what an amount is in tell little by themselves. */
  const units = new Set(
    numbers.flatMap((entry) => {
      const said = known(unitQuestion(entry, profile));
      const split = said && unitAnswer(said[0]!, profile).split;
      return split && !fields.includes(split) ? [split] : [];
    }),
  );
  const shown = splitsOf(profile, dimensions, fields);
  const details = detailsOf(profile, fields);
  /** The days are split by the first of them that leaves lines to be seen. */
  const lines = shown.find(({ counted, kinds }) => counted && kinds <= LINES);
  for (const [index, entry] of shown.entries()) {
    const metric = make({ operation: "count", groups: [by(entry.path)] });
    const about = { direction: "categories", subject: entry.path } as const;
    suggest(
      {
        ...about,
        key: `count:by:${entry.path}`,
        part: "breakdown",
        worth:
          66 -
          index * 4 -
          (units.has(entry.path) ? 20 : 0) -
          // Of two results, the share of one says it all.
          (entry.kinds <= 2 && profile.outcomes.includes(entry) ? 15 : 0),
      },
      () => {
        const detail = details.get(entry.path);
        return detail
          ? {
              metric: {
                ...metric,
                groups: [...metric.groups, by(detail.path)],
              },
              detailed: true,
            }
          : { metric };
      },
    );
    if (entry === lines)
      suggest(
        {
          ...about,
          key: `count:by:${entry.path}:day`,
          part: "trend",
          worth: 52,
        },
        () => ({ metric: daily(metric) }),
      );
    if (!index && entry.kinds > LINES + 1)
      suggest(
        { ...about, key: `distinct:${entry.path}`, part: "figure", worth: 45 },
        () => ({ metric: make({ operation: "distinct", path: entry.path }) }),
      );
    if (!index && read.context.visitors === "all")
      suggest(
        {
          ...about,
          key: `visitors:by:${entry.path}`,
          part: "breakdown",
          worth: 47,
        },
        () => ({
          metric: make({ operation: "visitors", groups: [by(entry.path)] }),
        }),
      );
  }
  // What only says more about a field is no second one to cross it with.
  const further = [...details.values()];
  const [across, ...others] = picked(
    dimensions.filter(
      (entry) =>
        entry.counted &&
        entry.kinds <= MOST_GROUPS &&
        !units.has(entry.path) &&
        !further.includes(entry),
    ),
    fields,
    Infinity,
  );
  const down = others.find(
    (entry) => entry.kinds <= CROSSED && !madeFrom(across!, entry),
  );
  if (across && down)
    suggest(
      {
        direction: "categories",
        subject: `${across.path} ${down.path}`,
        key: `count:by:${across.path}:${down.path}`,
        part: "breakdown",
        // Each field by itself comes before two of them at once.
        worth: 49,
      },
      () => ({
        metric: make({
          operation: "count",
          groups: [by(across.path), by(down.path)],
        }),
      }),
    );

  const textOutcomes = profile.outcomes.filter(
    ({ field }) => field.valueType === "string",
  );
  const [ending] = textOutcomes;
  const keptOf = (path: string) => profile.repeats.get(path) ?? path;
  /** What the `nth` number is split by, never what it is already about. Each
   * number takes another field, so that no single one fills the page. */
  const splitFor = (
    nth: number,
    taken: readonly (string | undefined)[],
    most = Infinity,
  ) => {
    const free = dimensions.filter(
      ({ path, kinds }) =>
        !taken.some((other) => other && keptOf(other) === keptOf(path)) &&
        kinds <= most &&
        !profile.outcomes.some((entry) => entry.path === path),
    );
    return free[nth % free.length];
  };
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
          const split = splitFor(index, [path, only[0]?.path, ways]);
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
          const split = splitFor(index, [path, only[0]?.path]);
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

    /** How its values spread, which no middle and no total tells. */
    const spread = eachUnit(entry)[0]!;
    if (entry.kinds >= SPREAD) {
      suggest(
        {
          ...about,
          key: `spread:${path}${spread.suffix}`,
          part: "breakdown",
          worth: 80 - less,
        },
        (ask) => {
          const made = reading(ask, "avg", spread.only);
          return made && { metric: { ...made.metric, operation: "histogram" } };
        },
      );
      suggest(
        {
          ...about,
          key: `spread:${path}:by${spread.suffix}`,
          part: "breakdown",
          worth: 70 - less,
        },
        (ask) => {
          const made = reading(ask, "avg", spread.only);
          // Not by what the average is split by already, if there is more.
          const split = splitFor(
            index + 1,
            [path, spread.only[0]?.path],
            CROSSED,
          );
          return (
            made &&
            (split
              ? {
                  metric: {
                    ...made.metric,
                    operation: "quartiles",
                    groups: [by(split.path)],
                  },
                }
              : null)
          );
        },
      );
      if (!ways)
        suggest(
          {
            ...about,
            key: `size:${path}${spread.suffix}`,
            part: "breakdown",
            worth: 62 - less,
          },
          (ask) => {
            const made = total(ask, spread.only);
            return (
              made && { metric: { ...made.metric, operation: "histogram" } }
            );
          },
        );
    }

    const carriers = carrierQuestion(profile);
    /** What was counted up for each thing, which its highest record says. */
    const grown = (ask: Ask, operation: Metric["operation"]) => {
      if (!isRole(ask, "grows")) return null;
      const unit = unitOf(entry, ask);
      const carrier = carriers && ask(carriers);
      const sure = askTests(ask);
      if (!unit || !carrier || carrier[0] === NO_OBJECT || !sure) return null;
      return make({
        operation,
        path,
        unit: unit.unit,
        each: { by: carrier[0]!, keep: "max" },
        conditions: spread.only,
      });
    };
    // A middle takes every value one by one.
    const middle = entry.field.events <= MAX_SPREAD ? "median" : "avg";
    if (carriers)
      for (const [key, operation, worth, part] of [
        [`grown:${path}`, middle, 91, "figure"],
        [`grown:${path}:total`, "sum", 83, "figure"],
        [`grown:${path}:spread`, "histogram", 81, "breakdown"],
      ] as const)
        suggest({ ...about, key, part, worth: worth - less }, (ask) => {
          const metric = grown(ask, operation);
          return metric && { metric };
        });
    if (carriers)
      suggest(
        {
          ...about,
          key: `grown:${path}:by`,
          part: "breakdown",
          worth: 74 - less,
        },
        (ask) => {
          const metric = grown(ask, middle);
          const split = splitFor(index, [
            path,
            metric?.each?.by,
            spread.only[0]?.path,
          ]);
          return metric && split
            ? { metric: { ...metric, groups: [by(split.path)] } }
            : null;
        },
      );

    /** Steps on a way, in the order of their numbers. */
    if (entry.steps) {
      const last = String(entry.steps.at(-1));
      const staged = (ask: Ask) => {
        const stage = isRole(ask, "stage");
        const sure = askTests(ask);
        return stage && sure;
      };
      const carried = (ask: Ask) => {
        if (!staged(ask)) return undefined;
        const carrier = carriers && ask(carriers)?.[0];
        return carrier === NO_OBJECT || carrier === path ? undefined : carrier;
      };
      suggest(
        {
          ...about,
          key: `stage:${path}`,
          part: "breakdown",
          worth: 79 - less,
        },
        (ask) =>
          staged(ask)
            ? { metric: make({ operation: "count", groups: [inOrder(path)] }) }
            : null,
      );
      if (carriers) {
        suggest(
          { ...about, key: `reach:${path}`, part: "stage", worth: 97 - less },
          (ask) => {
            const carrier = carried(ask);
            return carrier === undefined
              ? null
              : {
                  metric: make({
                    operation: "reach",
                    path,
                    each: { by: carrier, keep: "max" },
                    groups: [inOrder(path)],
                  }),
                };
          },
        );
        suggest(
          {
            ...about,
            key: `reach:${path}:last`,
            part: "figure",
            worth: 89 - less,
          },
          (ask) => {
            const carrier = carried(ask);
            return carrier === undefined
              ? null
              : {
                  metric: make({
                    ...countOf(carrier),
                    conditions: [{ path, operator: "is", values: [last] }],
                  }),
                };
          },
        );
        suggest(
          {
            ...about,
            key: `reach:${path}:by`,
            part: "breakdown",
            worth: 86 - less,
          },
          (ask) => {
            const carrier = carried(ask);
            const split = splitFor(index, [path, carrier], MOST_GROUPS);
            return carrier !== undefined && split
              ? {
                  metric: make({
                    ...countOf(carrier),
                    conditions: [isPresent(path)],
                    groups: [by(split.path), inOrder(path)],
                  }),
                }
              : null;
          },
        );
      }
    }

    /** How far a number came towards what it should be. */
    const goal = goalQuestion(entry, profile);
    const attained = (ask: Ask): Made | Unlike => {
      if (!isRole(ask, "goal")) return null;
      const actual = goal && ask(goal)?.[0];
      const again = repeatQuestion(profile);
      const repeat = again ? ask(again) : ["every"];
      const sure = askTests(ask);
      // What was reported twice cannot be taken once in two totals.
      if (!actual || actual === NO_OBJECT || !sure || repeat?.[0] !== "every")
        return null;
      const has = unitOf(profile.at(actual)!, ask);
      const wants = unitOf(entry, ask);
      if (!has || !wants) return null;
      // Two fields may name the same one.
      const unitText = ({ unit, split }: typeof has, number: string) => {
        const only = soleUnit(split, number);
        return JSON.stringify([coded(unit, number), only ? [only] : split]);
      };
      // Seconds against milliseconds would be a share of nothing.
      if (unitText(has, actual) !== unitText(wants, path))
        return { unlike: [actual, path] };
      const split = splitOver(wants.split);
      return {
        split,
        metric: make({
          operation: "ratio",
          unit: { kind: "percent", recorded: "percent" },
          parts: [
            { operation: "sum", path: actual },
            { operation: "sum", path },
          ],
          conditions: [isPresent(actual), isPresent(path)],
          groups: split ? [by(split)] : [],
        }),
      };
    };
    if (goal)
      for (const [suffix, part, worth] of [
        ["", "figure", 94],
        [":by", "breakdown", 73],
        [":day", "trend", 64],
      ] as const)
        suggest(
          { ...about, key: `goal:${path}${suffix}`, part, worth: worth - less },
          (ask) => {
            const made = attained(ask);
            if (!made || "unlike" in made) return suffix ? null : made;
            if (!suffix) return made;
            // One line or bar for all units would add them up.
            if (made.split) return null;
            const { metric } = made;
            if (suffix === ":day") return { metric: daily(metric) };
            const split = splitFor(index, [path, metric.parts![0].path]);
            return split
              ? { metric: { ...metric, groups: [by(split.path)] } }
              : null;
          },
        );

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
        part: "detail",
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
          const split =
            made && splitFor(index, [path, made.object, made.split]);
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

  // Two numbers of the same records, a point for each group of them.
  const [first, second] = numbers.filter((entry) => {
    const said = answerTo(roleQuestion(entry), answers);
    return said.state === "known"
      ? said.values[0] === "measures"
      : said.state === "open";
  });
  const points =
    first &&
    second &&
    dimensions.find(
      ({ kinds, counted }) =>
        counted && kinds >= POINTS && kinds <= MOST_POINTS,
    );
  if (points)
    suggest(
      {
        direction: "relations",
        subject: `${first.path} ${second.path}`,
        key: `pair:${first.path}:${second.path}`,
        part: "breakdown",
        worth: 76,
      },
      (ask) => {
        const both = [first, second].every(
          (entry) => ask(roleQuestion(entry))?.[0] === "measures",
        );
        if (!both) return null;
        const wanted = ask(relatedQuestion(first, second))?.[0] === "show";
        const sure = askTests(ask);
        if (!wanted || !sure) return null;
        const units = [unitOf(first, ask), unitOf(second, ask)] as const;
        if (!units[0] || !units[1]) return null;
        // No point stands for the average of two units.
        if (units.some((unit) => splitOver(unit!.split)))
          return { unlike: [first.path, second.path] };
        return {
          metric: make({
            operation: "pair",
            path: first.path,
            other: second.path,
            unit: units[0].unit,
            otherUnit: units[1].unit,
            groups: [by(points.path)],
          }),
        };
      },
    );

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
        const split = splitFor(index, [entry.path]);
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

/** What is worth looking at before anybody said so. What takes more than the
 * records show by themselves is offered, and waits to be picked. */
export function likelyDirections(
  profile: EventProfile,
  answers: Answers,
): readonly Direction[] {
  const roles = profile.numbers.map(
    (entry) => answers[roleQuestion(entry).id]?.[0],
  );
  const held =
    roles.includes("stands") ||
    (profile.objects.some(({ path }) => isObject(path)) &&
      (profile.outcomes.some(({ field }) => field.valueType === "string") ||
        profile.numbers.some(({ path }) => isHeld(path))));
  return DIRECTIONS.filter((direction) =>
    direction === "states"
      ? held
      : direction === "relations"
        ? profile.outcomes.length > 0 ||
          roles.filter((role) => role === "measures").length > 1
        : true,
  );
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
  const choices = (
    list: readonly FieldProfile[],
    shown: readonly FieldProfile[],
  ) =>
    list
      .map((entry) => ({ path: entry.path, chosen: shown.includes(entry) }))
      .sort((a, b) => byCodePoint(a.path, b.path));
  const numbers = profile.numbers.filter(
    ({ path }) => fields.includes(path) || !isCode(path),
  );
  const shownSplits = splitsOf(profile, profile.dimensions, fields);
  return {
    numbers: choices(numbers, picked(numbers, fields, NUMBERS)),
    splits: choices(profile.dimensions, [
      ...shownSplits,
      ...[...detailsOf(profile, fields)].flatMap(([kept, detail]) =>
        shownSplits.some(({ path }) => path === kept) ? [detail] : [],
      ),
    ]),
  };
}
