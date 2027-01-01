/**
 * From one event and what was said about it to a whole analysis. The same
 * input always gives the same analysis, nothing is read on the way, and what
 * is previewed is what is saved.
 */
import type { DashboardConfigV2 } from "@/lib/custom-dashboards/contract/config-v2";
import type { CardSize } from "@/lib/custom-dashboards/contract/sizes";
import {
  type AnalysisCard,
  assembleAnalysis,
} from "@/lib/custom-dashboards/presets/analyses";
import type { GuidedField } from "@/lib/custom-dashboards/presets/guided";
import {
  type CompiledMetric,
  compileMetric,
  type Metric,
  type MetricLabels,
  type MetricProblem,
} from "@/lib/custom-dashboards/presets/metrics";

import {
  type Candidate,
  collectCandidates,
  type Direction,
  DIRECTIONS,
  furtherNumbers,
  type Wishes,
} from "./candidates";
import { arrangeCards } from "./layout";
import { type EventRead, profileEvent } from "./profile";
import { chooseFigures, type Omission } from "./select";
import { type Answers, answerTo, type Question } from "./semantics";
import { type Display, displaysOf } from "./visuals";

/** A figure that the reader wrote out. */
export interface OwnFigure {
  readonly id: string;
  readonly metric: Metric;
  /** Fields that were typed in, and those of other events. */
  readonly typed?: readonly GuidedField[];
  readonly others?: Readonly<Record<string, readonly GuidedField[]>>;
}

export interface PlanWishes extends Wishes {
  /** Figures that come first and are never left out. */
  readonly core?: readonly string[];
  readonly removed?: readonly string[];
  readonly own?: readonly OwnFigure[];
  /** How single figures are drawn, by their key. */
  readonly drawn?: Readonly<
    Record<string, { readonly display?: string; readonly size?: CardSize }>
  >;
  readonly budget?: number;
}

export interface PlanText {
  readonly labels: (metric: Metric) => MetricLabels;
  /** The figure without its groups and conditions, for an axis. */
  readonly figure: (metric: Metric) => string;
}

export interface PlannedCard {
  readonly key: string;
  readonly candidate: Candidate;
  readonly metric: Metric;
  readonly title: string;
  readonly size: CardSize;
  readonly display: Display;
  readonly displays: readonly Display[];
  /** There are more groups than the card reads. */
  readonly cut?: number;
}

export interface AnalysisPlan {
  /** In the order they are laid out. */
  readonly cards: readonly PlannedCard[];
  /** The same cards as they are saved, or null while there are none. */
  readonly config: DashboardConfigV2 | null;
  /** What can be asked now, what most depends on it first. */
  readonly questions: readonly Question[];
  /** Questions that were answered and still matter. */
  readonly answered: readonly Question[];
  readonly candidates: readonly (Candidate & {
    readonly problem?: MetricProblem;
  })[];
  readonly omitted: readonly Omission[];
  /** What the event has something for. */
  readonly directions: readonly Direction[];
  /** Numbers that were not looked at, and could be picked. */
  readonly further: readonly string[];
}

/** The field whose units split a figure that somebody wrote out, because
 * it names a currency and no single one. */
const splitOf = ({ unit, groups, conditions }: Metric) =>
  unit.kind === "currency" &&
  unit.path !== undefined &&
  groups.some(({ kind }) => kind !== "time") &&
  !conditions.some(
    ({ path, operator, values }) =>
      path === unit.path && operator === "is" && values.length === 1,
  )
    ? unit.path
    : undefined;

const SECTIONS = { figure: 0, trend: 1, breakdown: 2 } as const;

export function planAnalysis({
  siteId,
  read,
  answers,
  wishes = {},
  text,
}: {
  readonly siteId: string;
  readonly read: EventRead;
  readonly answers: Answers;
  readonly wishes?: PlanWishes;
  readonly text: PlanText;
}): AnalysisPlan {
  const { core = [], removed = [], own = [], drawn = {}, budget } = wishes;
  const profile = profileEvent(read, wishes.fields);
  const all = collectCandidates(profile, answers, {
    fields: wishes.fields,
  });
  const source = { type: "site" as const, siteId };
  const compiled = [
    ...all.filter(
      ({ direction }) => wishes.directions?.includes(direction) ?? true,
    ),
    ...own.map(({ id, metric }): Candidate => ({
      key: `own:${id}`,
      direction: "numbers",
      subject: `own:${id}`,
      part: !metric.groups.length
        ? "figure"
        : metric.groups.some(({ kind }) => kind === "time")
          ? "trend"
          : "breakdown",
      worth: 100,
      state: "ready",
      metric,
      questions: [],
      basis: {},
    })),
  ].map((candidate) => {
    if (candidate.state !== "ready" || !candidate.metric) return { candidate };
    const written = own.find(({ id }) => candidate.key === `own:${id}`);
    const made = compileMetric({
      siteId,
      eventKey: read.eventKey,
      fields: [...read.fields, ...(written?.typed ?? [])],
      metric: candidate.metric,
      labels: text.labels(candidate.metric),
      others: written?.others,
    });
    return made.ok
      ? { candidate, made }
      : {
          candidate: {
            ...candidate,
            state: "unsupported" as const,
            problem: made.problem,
          },
        };
  });
  const figures = compiled.flatMap(({ candidate, made }) =>
    made && !removed.includes(candidate.key)
      ? {
          candidate,
          metric: candidate.metric!,
          made,
          reads: made.card.recipe.queries.length,
        }
      : [],
  );
  const { chosen, omitted } = chooseFigures(figures, {
    // What somebody wrote out is there because they want it.
    core: [...core, ...own.map(({ id }) => `own:${id}`)],
    budget,
  });
  const buildable = (card: CompiledMetric, display: Display, size: CardSize) =>
    assembleAnalysis(
      source,
      [{ ...card, ...display, id: card.id, size }],
      undefined,
    ).ok;
  const ready = chosen.flatMap(({ candidate, metric, made }) => {
    const wish = drawn[candidate.key];
    const displays = displaysOf(made.card, metric, profile, {
      split:
        candidate.split ??
        (candidate.key.startsWith("own:") ? splitOf(metric) : undefined),
      name: text.figure(metric),
    });
    const order = [
      ...displays.filter(({ id }) => id === wish?.display),
      ...displays.filter(({ id }) => id !== wish?.display),
    ];
    // A chart that the saved form refuses is never offered in its place.
    const display = order.find((entry) =>
      buildable(made.card, entry, entry.size),
    );
    if (!display) return [];
    const size =
      wish?.size && display.sizes.includes(wish.size) ? wish.size : undefined;
    return [{ candidate, metric, made, displays, display, size }];
  });
  const arranged = arrangeCards(
    ready.map(({ candidate, display, size }) => ({
      key: candidate.key,
      // What was called central is read before the rest of its kind.
      section:
        SECTIONS[candidate.part] * 2 + (core.includes(candidate.key) ? 0 : 1),
      group: candidate.subject,
      sizes: size
        ? [size]
        : // A card of one row says all it has to, so a gap never widens it.
          display.size === "cube" || display.size === "fat"
          ? [display.size]
          : display.sizes.filter((entry) => entry !== "fat"),
    })),
  );
  const cards = arranged.map(({ key, size }): PlannedCard => {
    const { candidate, metric, made, display, displays } = ready.find(
      (entry) => entry.candidate.key === key,
    )!;
    return {
      key,
      candidate,
      metric,
      title: made.card.title,
      size,
      display,
      displays,
      ...(made.cut ? { cut: made.cut } : {}),
    };
  });
  const built = assembleAnalysis(
    source,
    cards.map(({ title, size, display }): AnalysisCard => ({
      id: "metric",
      title,
      size,
      recipe: display.recipe,
    })),
    undefined,
  );
  const candidates = compiled.map(({ candidate }) => candidate);
  const asked = new Map<string, Question>();
  for (const candidate of [...candidates].sort((a, b) => b.worth - a.worth))
    if (!candidate.reason && !removed.includes(candidate.key))
      for (const question of candidate.questions)
        if (!asked.has(question.id)) asked.set(question.id, question);
  const isOpen = (question: Question) =>
    answerTo(question, answers).state === "open";
  return {
    cards,
    config: cards.length && built.ok ? built.config : null,
    questions: [...asked.values()].filter(isOpen),
    answered: [...asked.values()].filter((question) => !isOpen(question)),
    candidates,
    omitted,
    directions: DIRECTIONS.filter((direction) =>
      all.some((entry) => entry.direction === direction && !entry.reason),
    ),
    further: furtherNumbers(profile, wishes),
  };
}
