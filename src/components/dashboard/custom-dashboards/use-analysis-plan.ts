/** What was said about each event, and the analysis that follows from it. */
import { useMemo, useState } from "react";

import type { CardSize } from "@/lib/custom-dashboards/contract/sizes";
import { newEditorId } from "@/lib/custom-dashboards/editor/draft";
import type { Direction } from "@/lib/custom-dashboards/generator/candidates";
import {
  type MeaningChange,
  meaningChange,
  recall,
} from "@/lib/custom-dashboards/generator/meaning";
import {
  type AnalysisPlan,
  planAnalysis,
  type PlanWishes,
} from "@/lib/custom-dashboards/generator/plan";
import type { Answers } from "@/lib/custom-dashboards/generator/semantics";
import { planText } from "@/lib/custom-dashboards/generator/text";
import type { GuidedFields } from "@/lib/custom-dashboards/presets/guided";
import type { AppMessages } from "@/lib/i18n/messages";

import type { WrittenMetric } from "./metric-dialog";

interface Said {
  readonly answers: Answers;
  /** None while it is left to what the event holds. */
  readonly directions?: readonly Direction[];
  /** Picked fields; none of a kind leaves the choice to the planner. */
  readonly numbers: readonly string[];
  readonly splits: readonly string[];
  readonly core: readonly string[];
  readonly kept: readonly string[];
  readonly removed: readonly string[];
  readonly drawn: NonNullable<PlanWishes["drawn"]>;
  readonly own: Readonly<Record<string, WrittenMetric>>;
}
const NOTHING: Said = {
  answers: {},
  numbers: [],
  splits: [],
  core: [],
  kept: [],
  removed: [],
  drawn: {},
  own: {},
};
const OWN = "own:";

const toggled = <T>(list: readonly T[], item: T): readonly T[] =>
  list.includes(item)
    ? list.filter((entry) => entry !== item)
    : [...list, item];

export interface AnalysisDesign {
  readonly eventKey: string;
  /** Null until the event was read. */
  readonly plan: AnalysisPlan | null;
  /** What was said here, and else what was kept from before. */
  readonly answers: Answers;
  /** What was answered here and is not kept like that. */
  readonly unsaved: MeaningChange;
  /** Whether anything is kept about the event. */
  readonly remembers: boolean;
  readonly directions: readonly Direction[];
  readonly core: readonly string[];
  readonly removed: readonly string[];
  readonly ownOf: (key: string) => WrittenMetric | undefined;
  readonly answer: (id: string, values: readonly string[]) => void;
  /** Makes what was kept an answer of its own, before it is forgotten. */
  readonly keepAnswers: () => void;
  readonly toggleDirection: (direction: Direction) => void;
  /** Whether the fields to look at were picked here. */
  readonly pickedFields: (kind: "numbers" | "splits") => boolean;
  readonly toggleField: (kind: "numbers" | "splits", path: string) => void;
  readonly toggleFirst: (key: string) => void;
  readonly draw: (
    key: string,
    change: { readonly display?: string; readonly size?: CardSize },
  ) => void;
  readonly remove: (key: string) => void;
  /** Takes in a figure that was removed or left out. */
  readonly put: (key: string) => void;
  /** Adds a figure, or puts it in the place of the one with this key. */
  readonly write: (written: WrittenMetric, key?: string) => void;
}

/** Keeps what was said about each event while others are looked at. */
export function useAnalysisPlan({
  siteId,
  eventKey,
  read,
  days,
  messages,
}: {
  readonly siteId: string;
  readonly eventKey: string;
  readonly read: GuidedFields | undefined;
  /** The length of the time that is looked at. */
  readonly days?: number;
  readonly messages: AppMessages;
}): AnalysisDesign {
  const [events, setEvents] = useState<Readonly<Record<string, Said>>>({});
  const said = events[eventKey] ?? NOTHING;
  const say = (next: (said: Said) => Partial<Said>) =>
    setEvents((current) => {
      const before = current[eventKey] ?? NOTHING;
      return { ...current, [eventKey]: { ...before, ...next(before) } };
    });
  const text = useMemo(
    () => planText(messages.customAnalyses.metric),
    [messages],
  );
  const answers = useMemo(
    () => ({ ...recall(read?.meaning, read?.fields ?? []), ...said.answers }),
    [read, said.answers],
  );
  const plan = useMemo(
    () =>
      read && eventKey
        ? planAnalysis({
            siteId,
            read: { ...read, eventKey },
            answers,
            wishes: {
              directions: said.directions,
              fields: [...said.numbers, ...said.splits],
              core: said.core,
              kept: said.kept,
              removed: said.removed,
              drawn: said.drawn,
              own: Object.entries(said.own).map(([id, written]) => ({
                id,
                ...written,
              })),
            },
            text,
            days,
          })
        : null,
    [siteId, eventKey, read, days, said, answers, text],
  );
  const unsaved = useMemo(
    () =>
      read && plan
        ? meaningChange(plan.asked, answers, read.meaning, read.fields)
        : {},
    [read, plan, answers],
  );
  const directions = said.directions ?? plan?.suggested ?? [];
  return {
    eventKey,
    plan,
    answers,
    unsaved,
    remembers: Object.keys(read?.meaning ?? {}).length > 0,
    directions,
    core: said.core,
    removed: said.removed,
    ownOf: (key) =>
      key.startsWith(OWN) ? said.own[key.slice(OWN.length)] : undefined,
    answer: (id, values) =>
      say(({ answers }) => ({ answers: { ...answers, [id]: values } })),
    keepAnswers: () => say(() => ({ answers })),
    toggleDirection: (direction) =>
      say((before) => ({
        directions: toggled(
          before.directions ?? plan?.suggested ?? [],
          direction,
        ),
      })),
    pickedFields: (kind) => said[kind].length > 0,
    toggleField: (kind, path) =>
      say(() => {
        const chosen = (plan?.fields[kind] ?? [])
          .filter((field) => field.chosen)
          .map((field) => field.path);
        return { [kind]: toggled(chosen, path) };
      }),
    toggleFirst: (key) => say(({ core }) => ({ core: toggled(core, key) })),
    draw: (key, change) =>
      say(({ drawn }) => ({
        drawn: {
          ...drawn,
          // Another chart has sizes of its own.
          [key]: change.display ? change : { ...drawn[key], ...change },
        },
      })),
    remove: (key) =>
      say(({ own, removed, kept, core }) => {
        const rest = {
          kept: kept.filter((entry) => entry !== key),
          core: core.filter((entry) => entry !== key),
        };
        if (!key.startsWith(OWN))
          return { ...rest, removed: [...removed, key] };
        const { [key.slice(OWN.length)]: _gone, ...others } = own;
        return { ...rest, own: others };
      }),
    put: (key) =>
      say(({ removed, kept }) => ({
        removed: removed.filter((entry) => entry !== key),
        kept: kept.includes(key) ? kept : [...kept, key],
      })),
    write: (written, key) =>
      say(({ own, removed }) => {
        const mine = key?.startsWith(OWN);
        const id = mine ? key!.slice(OWN.length) : newEditorId("own_");
        return {
          own: { ...own, [id]: written },
          removed: key && !mine ? [...removed, key] : removed,
        };
      }),
  };
}
