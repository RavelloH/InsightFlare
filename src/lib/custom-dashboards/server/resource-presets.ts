import { z } from "zod";

import {
  type AgentIssue,
  AgentValidationError,
} from "@/lib/agent/validation/issues";
import {
  type DataSource,
  dataSourceSchema,
} from "@/lib/custom-dashboards/contract/config";
import type { DashboardCardV2 } from "@/lib/custom-dashboards/contract/config-v2";
import type { CardSize } from "@/lib/custom-dashboards/contract/sizes";
import { getCardPreset } from "@/lib/custom-dashboards/presets/cards";
import {
  presetTitle,
  templateCardTitles,
} from "@/lib/custom-dashboards/presets/catalog";
import {
  DASHBOARD_PRESETS,
  instantiateDashboardPreset,
} from "@/lib/custom-dashboards/presets/dashboards";
import {
  instantiateCardPreset,
  presetChoiceValues,
} from "@/lib/custom-dashboards/presets/instantiate";
import type {
  CardPresetDefinition,
  CardPresetIssue,
  CardPresetValues,
} from "@/lib/custom-dashboards/presets/types";

type Path = (string | number)[];
/** What a site is called; empty when it is not known. */
export type SourceName = (source: DataSource) => string;

export const presetAnswers = z
  .record(
    z.string().max(64),
    z.union([dataSourceSchema, z.string().max(2_000), z.number()]),
  )
  .describe(
    "Answers by ID, always including source. See get_help topic=dashboard item=card_presets.",
  );

export const templateInput = z
  .strictObject({
    id: z.string().max(64),
    sources: z
      .strictObject({
        primary: dataSourceSchema.optional(),
        secondary: dataSourceSchema.optional(),
        team: dataSourceSchema.optional(),
      })
      .default({}),
  })
  .describe(
    "Builds the whole config from a template. See get_help topic=dashboard item=templates.",
  );

const CARD_HELP = { topic: "dashboard", item: "card_presets" };
const TEMPLATE_HELP = { topic: "dashboard", item: "templates" };

function suggestionFor(
  preset: CardPresetDefinition,
  { param: id, detail }: CardPresetIssue,
  answers: CardPresetValues,
) {
  if (detail) return detail;
  const param = preset.params.find((item) => item.id === id);
  if (param?.kind === "source")
    return "Use a source of type " + param.accepts.join(" or ") + ".";
  if (param?.kind === "choice")
    return "Use one of: " + presetChoiceValues(param, answers).join(", ") + ".";
  if (param?.kind === "number")
    return "Use a number from " + param.min + " to " + param.max + ".";
  return undefined;
}

/** Builds one card, or says which answer is in the way. */
export function buildPresetCard(
  {
    preset: id,
    answers,
    cardId,
    title,
    size,
  }: {
    preset: string;
    answers: CardPresetValues;
    cardId: string;
    title?: string;
    size?: CardSize;
  },
  sourceName: SourceName,
  path: Path,
): { card: DashboardCardV2; size: CardSize } {
  const refuse = (issues: AgentIssue[]): never => {
    throw new AgentValidationError(issues, CARD_HELP);
  };
  const preset =
    getCardPreset(id) ??
    refuse([{ path: [...path, "preset"], reason: "unknown-preset" }]);
  const unknown = Object.keys(answers).filter(
    (key) => !preset.params.some((param) => param.id === key),
  );
  if (unknown.length)
    refuse(
      unknown.map((key) => ({
        path: [...path, "answers", key],
        reason: "unknown-answer",
        suggestion:
          "Use only: " +
          preset.params.map((param) => param.id).join(", ") +
          ".",
      })),
    );
  const result = instantiateCardPreset(
    preset,
    answers,
    { title: title ?? presetTitle(id), source: sourceName, cardId },
    size,
  );
  if (!result.ok)
    return refuse(
      result.issues.map((issue) => {
        const suggestion = suggestionFor(preset, issue, answers);
        return {
          path: issue.param ? [...path, "answers", issue.param] : path,
          reason: issue.code,
          ...(suggestion ? { suggestion } : {}),
        };
      }),
    );
  // Some cards leave the title out and are named for their data. A title
  // somebody asked for is kept.
  return {
    card: title === undefined ? result.card : { ...result.card, title },
    size: result.size,
  };
}

/** The config of a template under readable IDs that are the same each time,
 * so that a preview names the cards a save will create. */
export function buildTemplate(
  { id, sources }: z.infer<typeof templateInput>,
  path: Path,
) {
  const refuse = (issues: AgentIssue[]): never => {
    throw new AgentValidationError(issues, TEMPLATE_HELP);
  };
  const template =
    DASHBOARD_PRESETS.find((item) => item.id === id) ??
    refuse([
      {
        path: [...path, "id"],
        reason: "unknown-template",
        suggestion:
          "Use one of: " +
          DASHBOARD_PRESETS.map((item) => item.id).join(", ") +
          ".",
      },
    ]);
  const unused = Object.keys(sources).filter(
    (key) => !template.slots.some((slot) => slot.id === key),
  );
  if (unused.length)
    refuse(
      unused.map((key) => ({
        path: [...path, "sources", key],
        reason: "unknown-source",
      })),
    );
  const titles = Object.fromEntries(
    template.cards.map(({ preset }) => [preset, presetTitle(preset)]),
  );
  const taken = new Set<string>();
  const result = instantiateDashboardPreset(template, sources, {
    cards: titles,
    titles: templateCardTitles,
    cardId: (preset) => freeCardId(preset, taken),
  });
  if (result.ok) return result.config;
  return refuse(
    result.issues.map(({ slot, code, detail }) => {
      const accepts = template.slots.find((item) => item.id === slot)?.accepts;
      const suggestion = accepts
        ? "Use a source of type " + accepts.join(" or ") + "."
        : detail;
      return {
        path: slot ? [...path, "sources", slot] : path,
        reason: code,
        ...(suggestion ? { suggestion } : {}),
      };
    }),
  );
}

/** The preset's own ID, numbered when a dashboard uses it again. */
export function freeCardId(preset: string, taken: Set<string>) {
  let id = preset;
  for (let count = 2; taken.has(id); count++) id = preset + "-" + count;
  taken.add(id);
  return id;
}
