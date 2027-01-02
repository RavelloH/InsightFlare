/**
 * From one event and what was said about it to a whole analysis. The same
 * input always gives the same analysis, nothing is read on the way, and what
 * is previewed is what is saved.
 */
import { DASHBOARD_LIMITS } from "@/lib/custom-dashboards/contract/config";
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
  type Choice,
  collectCandidates,
  type Direction,
  DIRECTIONS,
  fieldChoices,
  likelyDirections,
  type Wishes,
} from "./candidates";
import { historyOf, withHistory } from "./history";
import { arrangeCards } from "./layout";
import { type EventRead, hashOf, profileEvent, widthOf } from "./profile";
import {
  CARD_BUDGET,
  chooseFigures,
  type Omission,
  READ_BUDGET,
} from "./select";
import {
  type Answers,
  answerTo,
  type Question,
  type Restart,
  restartOf,
} from "./semantics";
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
  /** Figures that are never left out, and come no earlier for it. */
  readonly kept?: readonly string[];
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
  /** What was confirmed for a figure, or nothing. */
  readonly basis: (candidate: Candidate) => string;
}

export interface PlannedCard {
  readonly key: string;
  /** Its card in the configuration, the same for the same key. */
  readonly id: string;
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
  /** Everything that matters now, answered or not, in one order. */
  readonly asked: readonly Question[];
  /** What can be asked now, what most depends on it first. */
  readonly questions: readonly Question[];
  /** Questions that were answered and still matter. */
  readonly answered: readonly Question[];
  readonly candidates: readonly (Candidate & {
    readonly problem?: MetricProblem;
  })[];
  readonly omitted: readonly Omission[];
  /** A total that may be too low for what it was said to belong to. */
  readonly restart?: Restart;
  /** What the event has something for. */
  readonly directions: readonly Direction[];
  /** Those that are looked at until somebody picks others. */
  readonly suggested: readonly Direction[];
  readonly fields: {
    readonly numbers: readonly Choice[];
    readonly splits: readonly Choice[];
  };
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

/** An id that holds while other cards come and go, so that a card keeps
 * what was read for it. */
function cardIds(keys: readonly string[]) {
  const ids = new Map<string, string>();
  const taken = new Set<string>();
  for (const key of [...keys].sort()) {
    let hash = hashOf(key);
    while (taken.has(hash.toString(36))) hash = (hash + 1) >>> 0;
    taken.add(hash.toString(36));
    ids.set(key, `metric-${hash.toString(36)}`);
  }
  return ids;
}

const SECTIONS = {
  figure: 0,
  stage: 1,
  trend: 2,
  breakdown: 3,
  detail: 4,
} as const;
/** The width of a title that one column holds, and what two of them do. */
const TITLE = [18, 44] as const;
const roomFor = (title: string) =>
  Math.min(1, Math.max(0, (widthOf(title) - TITLE[0]) / (TITLE[1] - TITLE[0])));

export function planAnalysis({
  siteId,
  read,
  answers,
  wishes = {},
  text,
  days,
}: {
  readonly siteId: string;
  readonly read: EventRead;
  readonly answers: Answers;
  readonly wishes?: PlanWishes;
  readonly text: PlanText;
  /** The length of the time that the event was read for. */
  readonly days?: number;
}): AnalysisPlan {
  const { core = [], kept = [], removed = [], own = [], drawn = {} } = wishes;
  const forced = [...kept, ...own.map(({ id }) => `own:${id}`)];
  // What somebody asked for comes on top and pushes nothing out.
  const budget = Math.min(
    DASHBOARD_LIMITS.cards,
    wishes.budget ?? CARD_BUDGET + forced.length,
  );
  const profile = profileEvent(read, wishes.fields);
  const all = collectCandidates(profile, answers, {
    fields: wishes.fields,
  });
  // An answer rules figures out, and the choice stays what it was.
  const possible = collectCandidates(profile, {}, { fields: wishes.fields });
  const suggested = likelyDirections(profile, answers);
  const directions = wishes.directions ?? suggested;
  const source = { type: "site" as const, siteId };
  const compiled = [
    ...all.filter(({ direction }) => directions.includes(direction)),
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
      labels: text.labels(
        // What only says more about a name needs no naming itself.
        candidate.detailed
          ? { ...candidate.metric, groups: candidate.metric.groups.slice(0, 1) }
          : candidate.metric,
      ),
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
    core: [...core, ...forced],
    budget,
  });
  /** What is left of the reads goes to the days behind single numbers. */
  let spare =
    READ_BUDGET - chosen.reduce((total, { reads }) => total + reads, 0);
  const shownMetrics = chosen.map(({ metric }) => metric);
  const histories = new Map(
    chosen.flatMap(({ candidate, metric, made }) => {
      const wanted =
        spare > 0 && made.card.recipe.chart === "metric"
          ? historyOf(metric, shownMetrics, profile, days)
          : null;
      if (!wanted) return [];
      const written = own.find(({ id }) => candidate.key === `own:${id}`);
      const history = compileMetric({
        siteId,
        eventKey: read.eventKey,
        fields: [...read.fields, ...(written?.typed ?? [])],
        metric: wanted,
        labels: text.labels(wanted),
        others: written?.others,
      });
      if (!history.ok || history.card.recipe.queries.length > 1) return [];
      spare--;
      return [[candidate.key, history.card.recipe] as const];
    }),
  );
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
      detailed: candidate.detailed,
      name: text.figure(metric),
      days,
    }).map((entry) => {
      const history = histories.get(candidate.key);
      if (!history || entry.id !== "metric") return entry;
      const both = { ...entry, recipe: withHistory(entry.recipe, history) };
      // The number is worth more than its days.
      return buildable(made.card, both, both.size) ? both : entry;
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
    ready.map(({ candidate, made, display, size }) => {
      // What needs two rows loses what it shows in one.
      const low = display.size === "cube" || display.size === "fat";
      const fit = (sizes: readonly CardSize[]) =>
        low ? sizes : sizes.filter((entry) => entry !== "fat");
      return {
        key: candidate.key,
        // What was called central is read before the rest of its kind.
        section:
          SECTIONS[candidate.part] * 2 + (core.includes(candidate.key) ? 0 : 1),
        group: candidate.subject,
        roomy: roomFor(made.card.title),
        sizes: size ? [size] : fit(display.fills),
        spare: size ? [] : fit(display.sizes),
      };
    }),
  );
  const ids = cardIds(arranged.cards.map(({ key }) => key));
  const cards = arranged.cards.map(({ key, size }): PlannedCard => {
    const { candidate, metric, made, display, displays } = ready.find(
      (entry) => entry.candidate.key === key,
    )!;
    return {
      key,
      id: ids.get(key)!,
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
  const config: DashboardConfigV2 | null =
    cards.length && built.ok
      ? {
          ...built.config,
          cards: built.config.cards.map((card, index) => ({
            ...card,
            id: cards[index]!.id,
            description: text.basis(cards[index]!.candidate),
          })),
          layout: {
            ...built.config.layout,
            items: built.config.layout.items.map((item, index) => ({
              ...item,
              cardId: cards[index]!.id,
            })),
            overrides: Object.fromEntries(
              Object.entries(arranged.overrides).map(
                ([columns, { order, sizes }]) => [
                  columns,
                  {
                    order: order.map((key) => ids.get(key)!),
                    sizes: Object.fromEntries(
                      Object.entries(sizes).map(([key, size]) => [
                        ids.get(key)!,
                        size,
                      ]),
                    ),
                  },
                ],
              ),
            ),
          },
        }
      : null;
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
    config,
    asked: [...asked.values()],
    questions: [...asked.values()].filter(isOpen),
    answered: [...asked.values()].filter((question) => !isOpen(question)),
    candidates,
    omitted,
    restart: restartOf(profile, answers),
    directions: DIRECTIONS.filter((direction) =>
      possible.some((entry) => entry.direction === direction && !entry.reason),
    ),
    suggested,
    fields: fieldChoices(profile, wishes),
  };
}
