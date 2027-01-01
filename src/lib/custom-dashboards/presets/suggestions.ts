/** The figures an event most likely answers, and what only its owner can tell
 * before they are right. Nothing that would change a figure is guessed. */
import {
  answerable,
  choicesOf,
  environmentField,
  type GuidedContext,
  type GuidedField,
  namesCurrency,
  privateField,
  redundantFields,
  unitHints,
  yesValues,
} from "./guided";
import {
  fieldProblem,
  MAX_GROUPS,
  MAX_ROWS,
  type Metric,
  type MetricCondition,
  type MetricGroup,
  type MetricUnit,
  readsLevel,
  suggestedUnit,
} from "./metrics";

const MIN_SUGGESTIONS = 3;
export const MAX_SUGGESTIONS = 6;
/** The cards made of one event's suggestions at the most. */
export const MAX_SUGGESTED_CARDS = 12;
/** More ways than these would leave no room for other figures. */
const MAX_WAYS = 3;
/** More bars than these say less than the figure as a whole. */
const MAX_BARS = 30;

/** Something that changes figures and that the records do not say. */
export type Question = { readonly id: string; readonly path: string } & (
  | {
      /** Records of a test, and how many there are. */
      readonly kind: "tests";
      readonly value: string;
      readonly count: number;
    }
  | {
      /** The values that count as reached, with their records. */
      readonly kind: "success";
      readonly values: readonly {
        readonly value: string;
        readonly events: number;
      }[];
    }
  | {
      /** Records of something that is handed in once, more than there are. */
      readonly kind: "repeat";
      readonly count: number;
      readonly distinct: number;
    }
  /** Whether a whole number is in cents. */
  | { readonly kind: "minor"; readonly example: number }
  | { readonly kind: "duration"; readonly example: number }
  /** Which field says the unit of a number, if any does. */
  | { readonly kind: "unit"; readonly fields: readonly string[] }
  | {
      /** Records that have a value, out of all of them. */
      readonly kind: "base";
      readonly count: number;
      readonly total: number;
    }
);

/** The answer that all numbers are in one unit. */
export const ONE_UNIT = "one";
/** The chosen options of each question, by its id. */
export type Answers = Readonly<Record<string, readonly string[]>>;

export interface Suggestion {
  readonly id: string;
  /** What each of its cards shows. */
  readonly metrics: readonly Metric[];
  /** What it depends on, answered or not. */
  readonly questions: readonly Question[];
}

const words = (path: string) =>
  path
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/);
const named = (path: string, names: readonly string[], text?: RegExp) =>
  words(path).some((word) => names.includes(word)) || Boolean(text?.test(path));

const isTest = (path: string) =>
  named(
    path,
    ["test", "istest", "sandbox", "debug", "dummy"],
    /测试|測試|テスト/,
  );
const isStatus = (path: string) =>
  named(
    path,
    ["status", "outcome", "result", "state"],
    /状态|狀態|结果|結果|状況/,
  );
const isDuration = (path: string) =>
  named(
    path,
    ["duration", "latency", "elapsed", "ms", "seconds"],
    /耗时|耗時|时长|時長|所要時間/,
  );
const isMoney = (path: string) =>
  named(
    path,
    ["amount", "revenue", "total", "fee", "cost", "cents", "tax", "discount"],
    /金额|金額|费|費|収益/,
  );
const isAmountOf = (path: string) =>
  named(
    path,
    ["quantity", "qty", "weight", "tokens", "bytes", "points", "usage"],
    /数量|數量|重量|个数|個數/,
  );
const isObject = (path: string) =>
  named(path, ["id", "no", "number", "uuid"], /编号|編號|单号|單號|番号/) &&
  !named(path, ["request", "trace", "event", "session", "span"]);

/** How much of something an object has, which its last record says. */
const isHeld = (path: string) =>
  named(
    path,
    ["balance", "remaining", "stock", "inventory", "left"],
    /余额|餘額|剩余|剩餘|库存|庫存|残高|在庫/,
  );
/** Something that is handed in once, so that two records of it are a repeat. */
const isOnce = (path: string) =>
  isObject(path) &&
  named(
    path,
    ["order", "transaction", "txn", "trade", "invoice", "payment", "receipt"],
    /订单|訂單|交易|单号|單號|注文/,
  );
/** Numbers that only name something. */
const isCode = (path: string) =>
  named(path, [
    "code",
    "status",
    "version",
    "year",
    "month",
    "port",
    "index",
    "timestamp",
    "date",
    "epoch",
  ]);
/** What one of something costs, which the number sold would have to weigh. */
const isPrice = (path: string) => named(path, ["price"], /单价|單價/);
/** What a record was marked as at its end, not what it is about. */
const isGrade = (path: string) =>
  named(path, ["grade", "level", "tier", "rank"], /等级|等級/);
/** Two ways that money or goods go, which a total would mix. */
const WAYS =
  /^(in|out|credit|debit|income|expense|deposit|withdrawal|inbound|outbound|收入|支出|入账|出账|转入|转出|入|出)$/i;

/** What was answered. A field that the records of another time do not have is no
 * answer to them. */
export const answerOf = (
  question: Question,
  answers: Answers,
): readonly string[] =>
  (answers[question.id] ?? []).filter(
    (value) =>
      question.kind !== "unit" ||
      value === ONE_UNIT ||
      question.fields.includes(value),
  );

/** Whether an answer was given, even one of no values. */
export const isAnswered = (question: Question, answers: Answers) =>
  answerOf(question, answers).length > 0;

/** The questions of these suggestions, each once. */
export function questionsOf(suggestions: readonly Suggestion[]) {
  const found = new Map<string, Question>();
  for (const { questions } of suggestions)
    for (const question of questions) found.set(question.id, question);
  return [...found.values()];
}

/** The same figure, a day at a time. */
export const daily = (metric: Metric): Metric => ({
  ...metric,
  groups: [{ kind: "time", interval: "day" }, ...metric.groups.slice(0, 1)],
});

export function suggestMetrics({
  eventKey,
  fields,
  context,
  answers,
}: {
  readonly eventKey: string;
  readonly fields: readonly GuidedField[];
  readonly context: GuidedContext;
  readonly answers: Answers;
}): Suggestion[] {
  const usable = fields.filter(
    (field) =>
      answerable(field) &&
      field.events > 0 &&
      !privateField(eventKey, field) &&
      !environmentField(field.path),
  );
  const fieldAt = (path: string) =>
    fields.find((field) => field.path === path)!;
  // A field that only renames another one says nothing new. One that cannot
  // take its place, as a number of a product and its name, is kept.
  const kindOf = (path: string) =>
    `${fieldAt(path)?.valueType} ${isObject(path)}`;
  const renamed = redundantFields(
    usable,
    context.twins.filter(([first, second]) => kindOf(first) === kindOf(second)),
  );
  const answer = (question: Question) => answerOf(question, answers);
  const none: MetricUnit = { kind: "none" };

  const tests = usable.flatMap((field): Question[] => {
    const yes = isTest(field.path) ? yesValues(field) : null;
    const count = field.values
      .filter(({ value }) => yes?.includes(String(value)))
      .reduce((sum, { events }) => sum + events, 0);
    return yes && count
      ? [
          {
            id: `tests:${field.path}`,
            kind: "tests",
            path: field.path,
            value: yes[0]!,
            count,
          },
        ]
      : [];
  });
  const real = tests.flatMap((question): MetricCondition[] =>
    answer(question)[0] === "exclude"
      ? [
          {
            path: question.path,
            operator: "isNot",
            values: yesValues(fieldAt(question.path))!,
          },
        ]
      : [],
  );
  const make = (
    metric: Partial<Metric> & Pick<Metric, "operation">,
  ): Metric => ({
    groups: [],
    unit: none,
    ...metric,
    conditions: [...(metric.conditions ?? []), ...real],
  });

  const flags = usable.filter((field) => {
    const values = choicesOf(field);
    return (
      !isTest(field.path) &&
      yesValues(field) !== null &&
      // A number that was never anything but 1 is more likely a count.
      (field.valueType !== "number" || values.length === 2)
    );
  });
  const outcomes = usable.filter(
    (field) =>
      isStatus(field.path) &&
      field.valueType === "string" &&
      !flags.includes(field) &&
      !field.moreValues &&
      choicesOf(field).length > 1,
  );
  const httpCode = usable.find(
    (field) =>
      field.valueType === "number" &&
      named(field.path, ["status", "code", "statuscode"], /状态码|狀態碼/) &&
      choicesOf(field).every((value) => /^[1-5]\d\d$/.test(value)),
  );
  const units = new Set(
    fields.flatMap(({ path, valueType }) =>
      valueType === "number" ? (unitHints(path, fields).unitField ?? []) : [],
    ),
  );
  const isUnit = ({ path }: GuidedField) =>
    units.has(path) ||
    named(path, ["unit", "uom", "currency"], /单位|單位|币种|幣種/);
  const categories = usable
    .filter(
      (field) =>
        field.valueType === "string" &&
        !outcomes.includes(field) &&
        !flags.includes(field) &&
        !isObject(field.path) &&
        !isUnit(field) &&
        !renamed.has(field.path) &&
        (field.distinct ?? choicesOf(field).length) > 1 &&
        (field.distinct ?? choicesOf(field).length) <= MAX_BARS,
    )
    // One that every record has, before one that some of them left out.
    .sort(
      (a, b) =>
        b.events - a.events ||
        Number(isGrade(a.path)) - Number(isGrade(b.path)),
    );
  const main = categories[0];
  const byMain: readonly MetricGroup[] = main
    ? [{ kind: "field", path: main.path }]
    : [];

  const texts = usable.filter(
    ({ path, valueType }) => valueType === "string" && !isObject(path),
  );
  const example = (field: GuidedField) =>
    Number(field.values.find(({ value }) => Number(value) !== 0)?.value ?? 0);
  /** Whether amounts are in cents: never where one has decimals. */
  const minorOf = (field: GuidedField): Question | undefined =>
    field.values.every(({ value }) => Number.isInteger(Number(value)))
      ? {
          id: `minor:${field.path}`,
          kind: "minor",
          path: field.path,
          example: example(field),
        }
      : undefined;
  /** How a number is written and split, so that no two units are added up. */
  const unitOf = (field: GuidedField, groups: readonly MetricGroup[] = []) => {
    const hints = unitHints(field.path, fields);
    const candidates = texts.filter(
      (text) => isUnit(text) && !units.has(text.path),
    );
    const unclear =
      !hints.unitField &&
      !hints.unit &&
      (isMoney(field.path) ||
        isPrice(field.path) ||
        named(field.path, ["balance"], /余额|餘額/) ||
        candidates.length > 0);
    const question: Question | undefined = unclear
      ? {
          id: `unit:${field.path}`,
          kind: "unit",
          path: field.path,
          fields: (candidates.length ? candidates : texts)
            .filter(({ distinct = 0 }) => distinct <= MAX_BARS)
            .slice(0, 6)
            .map(({ path }) => path),
        }
      : undefined;
    const said = question && answer(question)[0];
    const chosen = said === ONE_UNIT ? undefined : said;
    const unit: MetricUnit =
      chosen && namesCurrency(fieldAt(chosen))
        ? {
            kind: "currency",
            path: chosen,
            ...(hints.cents ? { minor: true } : {}),
          }
        : suggestedUnit(field.path, fields);
    // A currency splits the figure by itself.
    const by =
      unit.kind === "currency" ? undefined : (chosen ?? hints.unitField);
    const minor =
      unit.kind === "currency" && unit.minor === undefined
        ? minorOf(field)
        : undefined;
    const cents = minor && answer(minor)[0];
    return {
      unit:
        unit.kind === "currency" && unit.minor === undefined
          ? {
              ...unit,
              minor: minor ? (cents ? cents === "minor" : undefined) : false,
            }
          : unit,
      groups: by
        ? [
            { kind: "field" as const, path: by },
            ...groups.filter(
              (group) => group.kind !== "field" || group.path !== by,
            ),
          ].slice(0, 2)
        : groups,
      questions: [...(question ? [question] : []), ...(minor ? [minor] : [])],
    };
  };

  const list: Suggestion[] = [];
  const suggest = (
    id: string,
    metrics: readonly Metric[],
    questions: readonly Question[] = [],
  ) =>
    list.push({
      id,
      metrics,
      questions: [...tests, ...questions],
    });

  const count = make({ operation: "count" });
  suggest("activity", [
    count,
    ...(["visitors", "sessions"] as const).flatMap((operation) =>
      context[operation] === "all" ? make({ operation }) : [],
    ),
    daily(count),
  ]);

  const share = (
    field: GuidedField,
    condition: MetricCondition,
    asked: readonly Question[],
  ) => {
    const base: Question | undefined =
      field.events < context.records
        ? {
            id: `base:${field.path}`,
            kind: "base",
            path: field.path,
            count: field.events,
            total: context.records,
          }
        : undefined;
    const metric = make({
      operation: "share",
      share: {
        conditions: [condition],
        base: base && answer(base)[0] === "answered" ? "answered" : "all",
      },
    });
    suggest(
      `share:${field.path}`,
      main ? [metric, { ...metric, groups: byMain }] : [metric, daily(metric)],
      [...asked, ...(base ? [base] : [])],
    );
  };
  const successOf = (field: GuidedField): Question => ({
    id: `success:${field.path}`,
    kind: "success",
    path: field.path,
    values: field.values.flatMap(({ value, events }) =>
      value === null || value === "" ? [] : [{ value: String(value), events }],
    ),
  });
  const reached = (question: Question): MetricCondition => ({
    path: question.path,
    operator: "is",
    values: answer(question),
  });
  const outcome = outcomes[0] && successOf(outcomes[0]);
  if (outcome) share(outcomes[0]!, reached(outcome), [outcome]);
  for (const flag of flags.slice(0, outcome ? 1 : 2))
    share(
      flag,
      { path: flag.path, operator: "is", values: yesValues(flag)! },
      [],
    );
  if (httpCode)
    share(
      httpCode,
      { path: httpCode.path, operator: "gte", values: ["500"] },
      [],
    );

  const object = usable.find(
    (field) =>
      isOnce(field.path) &&
      field.distinct !== undefined &&
      field.distinct < field.events,
  );
  const repeat: Question | undefined = object && {
    id: `repeat:${object.path}`,
    kind: "repeat",
    path: object.path,
    count: object.events,
    distinct: object.distinct!,
  };
  const repeats = repeat ? [repeat] : [];
  const once: Pick<Metric, "each"> =
    repeat && answer(repeat)[0] === "once"
      ? { each: { by: repeat.path, keep: "latest" } }
      : {};
  // Where a record is one step of something, its last step is how it stands.
  const state =
    outcomes[0] ??
    categories.find(({ path }) =>
      named(path, ["state", "stage", "phase", "to"], /状态|狀態|阶段|階段/),
    );
  if (object && state)
    suggest(`state:${state.path}`, [
      make({
        operation: "count",
        each: {
          by: object.path,
          keep: "latest",
          reach: { path: state.path, operator: "present", value: "" },
        },
        groups: [{ kind: "field", path: state.path }],
      }),
    ]);
  const readable = fields.filter(
    (field) =>
      usable.includes(field) ||
      // Text among mostly numbers is left out of the figure.
      (field.mixed &&
        (field.numbers ?? 0) > (field.others ?? 0) &&
        fieldProblem(fields, field.path, "number") === null &&
        !privateField(eventKey, field) &&
        !environmentField(field.path)),
  );
  const ways = categories.find((field) =>
    choicesOf(field).every((value) => WAYS.test(value)),
  );
  const byWay: readonly MetricGroup[] = ways
    ? [{ kind: "field", path: ways.path }]
    : [];
  /** A total a day at a time. Beside the days there is room for one split, so
   * one of units and of ways makes a card for each way, unless they are many. */
  const overTime = (total: Metric): Metric[] => {
    const units = total.groups.filter(
      (group) => group.kind === "field" && group.path !== ways?.path,
    );
    const currency =
      total.unit.kind === "currency" &&
      total.unit.path &&
      fieldAt(total.unit.path);
    if (
      units.length === total.groups.length ||
      (!units.length && !(currency && choicesOf(currency).length > 1))
    )
      return [daily(total)];
    const each = choicesOf(ways!);
    if (each.length > MAX_WAYS) return [];
    return each.map((value) =>
      daily({
        ...total,
        groups: units,
        conditions: [
          { path: ways!.path, operator: "is", values: [value] },
          ...total.conditions,
        ],
      }),
    );
  };
  const numbers = readable.filter(
    (field) =>
      (field.valueType === "number" || field.mixed) &&
      !flags.includes(field) &&
      field !== httpCode &&
      !isCode(field.path) &&
      !isObject(field.path) &&
      !renamed.has(field.path),
  );

  const money = numbers.filter(
    ({ path }) =>
      isMoney(path) && !isPrice(path) && !readsLevel(path) && !isDuration(path),
  );
  // One amount, not the same one again in cents.
  const amount =
    money.find(({ path }) => !named(path, ["cents", "cent", "fee"])) ??
    money[0];
  if (amount) {
    const { questions, ...written } = unitOf(amount, byWay);
    const total = make({
      operation: "sum",
      path: amount.path,
      ...once,
      conditions: outcome ? [reached(outcome)] : [],
      ...written,
    });
    suggest(
      `sum:${amount.path}`,
      [total, ...overTime(total)],
      [...(outcome ? [outcome] : []), ...repeats, ...questions],
    );
  }

  const duration = numbers.find(({ path }) => isDuration(path));
  if (duration) {
    const { unit, groups, questions } = unitOf(duration);
    // What each record's own field says needs no answer for all of them.
    const asked: Question | undefined =
      unit.kind === "none" &&
      !groups.length &&
      questions.every((question) => answer(question).length)
        ? {
            id: `duration:${duration.path}`,
            kind: "duration",
            path: duration.path,
            example: example(duration),
          }
        : undefined;
    const recorded = asked && answer(asked)[0];
    const p95 = make({
      operation: "p95",
      path: duration.path,
      groups,
      unit: recorded
        ? { kind: "duration", recorded: recorded as "ms" | "s" | "min" }
        : unit,
    });
    suggest(
      `p95:${duration.path}`,
      [
        p95,
        main ? { ...p95, groups: unitOf(duration, byMain).groups } : daily(p95),
      ],
      [...questions, ...(asked ? [asked] : [])],
    );
  }

  const left = numbers.filter(
    (field) => !money.includes(field) && field !== duration,
  );
  const added = left.find(({ path }) => isAmountOf(path) && !readsLevel(path));
  if (added) {
    const { questions, ...written } = unitOf(added, byWay);
    const total = make({
      operation: "sum",
      path: added.path,
      ...once,
      ...written,
    });
    suggest(
      `sum:${added.path}`,
      [total, ...overTime(total)],
      [...repeats, ...questions],
    );
  }
  // Nothing says that another number adds up, and its average always holds.
  const levels = left
    .filter((field) => field !== added)
    .sort(
      (a, b) =>
        Number(readsLevel(b.path)) - Number(readsLevel(a.path)) ||
        (b.distinct ?? 0) - (a.distinct ?? 0),
    );
  // What holds something and is heard of again, not what happened once.
  const holder = usable.find(
    (field) =>
      isObject(field.path) &&
      !isOnce(field.path) &&
      field.distinct !== undefined &&
      field.distinct > 1 &&
      field.distinct < field.events &&
      field.distinct <= MAX_GROUPS,
  );
  /** Whether one card can hold every group of a figure. */
  const fits = ({ unit, groups, questions }: ReturnType<typeof unitOf>) => {
    const paths = new Set([
      ...groups.flatMap((group) => (group.kind === "field" ? group.path : [])),
      ...(unit.kind === "currency" && unit.path ? [unit.path] : []),
    ]);
    const groupsOf = ({ distinct, values }: GuidedField) =>
      Math.max(1, distinct ?? values.length);
    // What is divided after it was read is read at once.
    const scaled =
      unit.kind === "currency" &&
      (unit.minor || questions.some(({ kind }) => kind === "minor"));
    return (
      [...paths].reduce((rows, path) => rows * groupsOf(fieldAt(path)), 1) <=
      (scaled ? MAX_ROWS : MAX_GROUPS)
    );
  };
  const level = (field: GuidedField) => {
    const held =
      holder &&
      isHeld(field.path) &&
      unitOf(field, [{ kind: "field", path: holder.path }]);
    if (held && fits(held)) {
      const { questions, ...written } = held;
      suggest(
        `latest:${field.path}`,
        [
          make({
            operation: "sum",
            path: field.path,
            each: { by: holder.path, keep: "latest" },
            unit: written.unit,
            groups: written.groups.filter(
              (group) => group.kind !== "field" || group.path !== holder.path,
            ),
          }),
          make({ operation: "latest", path: field.path, ...written }),
        ],
        questions,
      );
      return;
    }
    const { questions, ...written } = unitOf(field, byMain);
    const average = make({ operation: "avg", path: field.path, ...written });
    suggest(
      `avg:${field.path}`,
      [average, { ...average, operation: "median" }],
      questions,
    );
  };
  if (levels[0]) level(levels[0]);

  for (const field of categories.slice(0, 2))
    suggest(`by:${field.path}`, [
      { ...count, groups: [{ kind: "field", path: field.path }] },
    ]);
  for (const field of levels.slice(1))
    if (list.length < MIN_SUGGESTIONS) level(field);
  const kept = list.slice(0, MAX_SUGGESTIONS);
  while (kept.flatMap(({ metrics }) => metrics).length > MAX_SUGGESTED_CARDS)
    kept.pop();
  return kept;
}
