// @vitest-environment node
import { expect, it } from "vitest";

import { dashboardConfigV2Schema } from "@/lib/custom-dashboards/contract/config-v2";
import { getCanvasPreset } from "@/lib/custom-dashboards/contract/visualization-v2";
import { DIRECTIONS } from "@/lib/custom-dashboards/generator/candidates";
import type { AnalysisPlan } from "@/lib/custom-dashboards/generator/plan";
import type { EventRead } from "@/lib/custom-dashboards/generator/profile";
import {
  CARD_BUDGET,
  READ_BUDGET,
  sameFigure,
} from "@/lib/custom-dashboards/generator/select";
import {
  type Answers,
  answerTo,
  type Question,
  SKIP,
} from "@/lib/custom-dashboards/generator/semantics";
import {
  effectiveLayoutItems,
  solveLayout,
} from "@/lib/custom-dashboards/layout/solver";
import type {
  GuidedContext,
  GuidedField,
} from "@/lib/custom-dashboards/presets/guided";

import { emptyCellsOf, planOf } from "./support";

const CASES = 1000;

/** The same numbers on every run. */
function randomOf(seed: number) {
  let state = seed * 2_654_435_761 + 1;
  const next = () => {
    state = (Math.imul(state ^ (state >>> 15), 2_246_822_519) + 1) >>> 0;
    state = Math.imul(state ^ (state >>> 13), 3_266_489_917) >>> 0;
    return ((state ^ (state >>> 16)) >>> 0) / 4_294_967_296;
  };
  const below = (limit: number) => Math.floor(next() * limit);
  return {
    next,
    below,
    of: <T>(list: readonly T[]) => list[below(list.length)]!,
  };
}
type Random = ReturnType<typeof randomOf>;

const NAMES = [
  "a",
  "b",
  "x1",
  "amount",
  "total",
  "currency",
  "status",
  "order_id",
  "accountId",
  "duration_ms",
  "latency",
  "balance",
  "remaining",
  "code",
  "isTest",
  "passed",
  "route",
  "kind",
  "unit",
  "price",
  "amountCents",
  "使用量",
  "课程名称",
  "a~1b",
  "meta/region",
  "meta/depth/level",
  "🚀",
  "score",
  "email",
  "stage",
  "milestone",
  "target",
  "cumulative",
  "createdAt",
] as const;

function fieldOf(random: Random, name: string, records: number): GuidedField {
  const events = random.next() < 0.7 ? records : 1 + random.below(records);
  const path = `/${name}`;
  const type = random.of(["text", "text", "number", "number", "flag", "bit"]);
  if (random.next() < 0.05)
    return {
      path,
      valueType: "number",
      events,
      values: [],
      moreValues: false,
      mixed: true,
      numbers: random.below(events + 1),
      others: random.below(events + 1),
    };
  if (random.next() < 0.03)
    return { path, valueType: "array", events, values: [], moreValues: false };
  const kinds =
    type === "flag" || type === "bit"
      ? Math.min(2, events)
      : 1 + random.below(random.of([1, 4, 12, 60, events]) || 1);
  const distinct = Math.min(events, kinds);
  const decimals = random.next() < 0.5;
  const values = Array.from({ length: Math.min(20, distinct) }, (_, index) => ({
    value:
      type === "text"
        ? random.next() < 0.1
          ? `a rather long name of value ${index}`
          : `v${index}`
        : type === "flag"
          ? index === 0
          : type === "bit"
            ? index
            : decimals
              ? index * 7 + 0.5
              : index * 7,
    events: Math.max(1, Math.floor(events / distinct)),
  }));
  return {
    path,
    valueType:
      type === "text" ? "string" : type === "flag" ? "boolean" : "number",
    events,
    values,
    moreValues: distinct > 20,
    ...(random.next() < 0.95 ? { distinct } : {}),
  };
}

function eventOf(random: Random): EventRead {
  const records = random.of([1, 2, 30, 400, 6000]);
  const names = [...NAMES].sort(() => random.next() - 0.5);
  const coverage = ["all", "some", "none"] as const;
  return {
    eventKey: "custom:business",
    open: false,
    fields: names
      .slice(0, random.below(10))
      .map((name) => fieldOf(random, name, records)),
    context: {
      visitors: random.of(coverage),
      sessions: random.of(coverage),
      pages: false,
      twins: [] as GuidedContext["twins"],
      records,
    },
  };
}

/** Everything that an event has something for. */
const EVERYTHING = { directions: DIRECTIONS };
const SINGLE = ["count", "visitors", "sessions", "distinct"];

const answer = (random: Random, { options, multiple }: Question) =>
  random.next() < 0.12
    ? [SKIP]
    : multiple
      ? [
          ...new Set([
            random.of(options).value,
            ...(random.next() < 0.3 ? [random.of(options).value] : []),
          ]),
        ]
      : [random.of(options).value];

function check(read: EventRead, answers: Answers, plan: AnalysisPlan) {
  const said = (id: string) => answers[id]?.[0];
  // What is shown is what is saved, and it holds to the saved form.
  expect(plan.config).not.toBeNull();
  expect(dashboardConfigV2Schema.safeParse(plan.config).success).toBe(true);
  expect(plan.config!.cards.map(({ title }) => title)).toEqual(
    plan.cards.map(({ title }) => title),
  );
  expect(plan.config!.layout.items.map(({ size }) => size)).toEqual(
    plan.cards.map(({ size }) => size),
  );
  expect(plan.cards.length).toBeLessThanOrEqual(CARD_BUDGET);
  const figures = plan.cards.map(({ metric }) => sameFigure(metric));
  expect(new Set(figures).size).toBe(figures.length);
  for (const columns of [6, 4, 2] as const) {
    const { placements } = solveLayout(
      effectiveLayoutItems(plan.config!.layout, columns),
      columns,
    );
    expect(placements).toHaveLength(plan.cards.length);
    const cells = placements.flatMap((card) =>
      Array.from(
        { length: card.columns * card.rows },
        (_, at) =>
          `${card.x + (at % card.columns)}:${card.y + Math.floor(at / card.columns)}`,
      ),
    );
    expect(new Set(cells).size).toBe(cells.length);
  }

  // Numbers stay small, but for those that fill what the rest leaves.
  expect(
    plan.cards.filter(
      ({ display, size }) =>
        display.recipe.chart === "metric" && size !== "cube",
    ).length,
  ).toBeLessThanOrEqual(3);
  expect(
    plan.cards.reduce(
      (reads, { display }) => reads + display.recipe.queries.length,
      0,
    ),
  ).toBeLessThanOrEqual(READ_BUDGET);
  for (const { metric, display, size, candidate } of plan.cards) {
    expect(getCanvasPreset(display.recipe.chart)?.allowedSizes).toContain(size);
    const { operation, path, each } = metric;
    const role = path && said(`role:${path}`);
    // Every figure of a number rests on what was said about that number.
    const carrier = said("carrier");
    if (operation === "ratio") {
      const [actual, goal] = metric.parts!.map((part) => part.path!);
      expect(said(`role:${goal}`)).toBe("goal");
      expect(said(`goalOf:${goal}`)).toBe(actual);
      expect(said(`unit:${goal}`)).toBe(said(`unit:${actual}`));
    } else if (role === "grows") {
      // What was counted up so far is never added up record by record.
      expect(["median", "avg", "sum", "histogram"]).toContain(operation);
      expect(each).toEqual({ by: carrier, keep: "max" });
    } else if (operation === "reach") {
      expect(role).toBe("stage");
      expect(each?.by).toBe(carrier);
    } else if (operation === "distinct")
      expect(path === carrier || candidate.key === `distinct:${path}`).toBe(
        true,
      );
    else if (operation === "pair") {
      expect(role).toBe("measures");
      expect(said(`role:${metric.other}`)).toBe("measures");
      expect(said(`related:${path}:${metric.other}`)).toBe("show");
      expect(said(`unit:${path}`)).toBeDefined();
      expect(said(`unit:${metric.other}`)).toBeDefined();
    } else if (operation === "quartiles") expect(role).toBe("measures");
    else if (operation === "histogram")
      expect(["measures", "adds"]).toContain(role);
    else if (operation === "sum") {
      if (candidate.direction === "states") {
        expect(role).toBe("stands");
        expect(said(`addable:${path}`)).toBe("yes");
        expect(each?.by).toBe(said("object"));
      } else expect(role).toBe("adds");
    } else if (operation === "avg" || operation === "p95")
      expect(role).toBe("measures");
    else if (operation === "latest") expect(role).toBe("stands");
    else
      expect(["count", "visitors", "sessions", "share"]).toContain(operation);
    if (path && !["reach", "distinct", "pair"].includes(operation)) {
      const unit = said(`unit:${path}`)!;
      expect(unit).toBeDefined();
      // Two units never meet in one figure.
      const split = unit.startsWith("by:") ? unit.slice(3) : undefined;
      const units = read.fields.find((field) => field.path === split);
      if (units && (units.distinct ?? 2) > 1 && units.values.length > 1)
        expect(
          metric.groups.some(
            (group) => group.kind === "field" && group.path === split,
          ) ||
            metric.conditions.some(
              (condition) =>
                condition.path === split && condition.values.length === 1,
            ),
        ).toBe(true);
    }
    if (operation === "share")
      expect(metric.share!.conditions).toEqual([
        expect.objectContaining({
          operator: "is",
          values: answers[`reached:${metric.share!.conditions[0]!.path}`],
        }),
      ]);
    for (const question of candidate.questions)
      expect(answerTo(question, answers).state).toBe("known");
  }
  const settled = new Set(plan.answered.map(({ id }) => id));
  for (const { id, kind, requires, path, options } of plan.questions) {
    // A question comes after those that lead to it.
    for (const before of requires) expect(settled, id).toContain(before);
    // Amounts without a field for their currency can only be said to share one.
    expect(options.length).toBeGreaterThan(kind === "unit" ? 0 : 1);
    expect(path).not.toBe("/email");
  }
  for (const { state, reason, problem } of plan.candidates as readonly {
    state: string;
    reason?: string;
    problem?: unknown;
  }[])
    if (state === "unsupported") expect(reason ?? problem).toBeDefined();
}

it(`holds for ${CASES} events of any names, types and answers`, () => {
  let guided = 0;
  let plans = 0;
  let gaps = 0;
  const isFull = ({ cards, config }: AnalysisPlan) =>
    // Two cards cannot fill a row of six.
    cards.length < 3 || emptyCellsOf(config!.layout).every((empty) => !empty);
  for (let seed = 1; seed <= CASES; seed++) {
    const random = randomOf(seed);
    const read = eventOf(random);
    const quick = planOf(read, {}, EVERYTHING);
    try {
      check(read, {}, quick);
      for (const { metric } of quick.cards)
        expect(SINGLE).toContain(metric.operation);
      // What is looked at by itself is a part of that.
      const own = planOf(read);
      check(read, {}, own);
      for (const direction of own.suggested)
        expect(DIRECTIONS).toContain(direction);
      let answers: Answers = {};
      let plan = quick;
      for (let turn = 0; plan.questions.length; turn++) {
        expect(turn).toBeLessThan(8);
        const given: Answers = Object.fromEntries(
          plan.questions.map((entry) => [entry.id, answer(random, entry)]),
        );
        answers = { ...answers, ...given };
        plan = planOf(read, answers, EVERYTHING);
        check(read, answers, plan);
      }
      if (plan.cards.some(({ metric }) => metric.path)) guided++;
      plans++;
      if (!isFull(plan)) gaps++;

      // The order of the fields says nothing.
      const turned = planOf(
        { ...read, fields: [...read.fields].reverse() },
        answers,
        EVERYTHING,
      );
      expect(turned.config).toEqual(plan.config);

      // An answer changes only what rests on it.
      const again = plan.answered.filter(
        ({ kind }) => kind !== "role" && kind !== "tests",
      );
      if (again.length) {
        const changed = random.of(again);
        const other = planOf(
          read,
          { ...answers, [changed.id]: [SKIP] },
          EVERYTHING,
        );
        const metrics = (from: AnalysisPlan) =>
          from.candidates
            .filter(
              ({ questions }) =>
                !questions.some(
                  ({ id, requires }) =>
                    id === changed.id || requires.includes(changed.id),
                ),
            )
            .map(({ key, metric, state }) => ({ key, metric, state }));
        const kept = new Map(metrics(other).map((entry) => [entry.key, entry]));
        for (const entry of metrics(plan))
          // One card for each unit gives way to one for all of them.
          if (!entry.key.includes("="))
            expect(kept.get(entry.key) ?? entry).toEqual(entry);
      }

      // A field that tells nothing changes nothing.
      const more = planOf(
        {
          ...read,
          fields: [
            ...read.fields,
            {
              path: "/always",
              valueType: "string",
              events: read.context.records,
              values: [{ value: "same", events: read.context.records }],
              moreValues: false,
              distinct: 1,
            },
          ],
        },
        answers,
        EVERYTHING,
      );
      expect(more.config).toEqual(plan.config);
    } catch (error) {
      throw new Error(`Event ${seed}`, {
        cause: error,
      });
    }
  }
  // The answers lead to figures of numbers often enough to mean something.
  expect(guided).toBeGreaterThan(CASES / 5);
  // Only a few cards of one kind leave a cell empty, at any width.
  expect(gaps / plans).toBeLessThan(0.01);
}, 240_000);
