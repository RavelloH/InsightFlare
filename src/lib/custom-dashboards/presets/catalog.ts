import { CARD_PRESETS } from "@/lib/custom-dashboards/presets/cards";
import { DASHBOARD_PRESETS } from "@/lib/custom-dashboards/presets/dashboards";
import type { CardPresetParam } from "@/lib/custom-dashboards/presets/types";
import copy from "@/lib/i18n/generated/dashboard-presets";

const named = (names: object, id: string) =>
  (names as Readonly<Record<string, string | undefined>>)[id] ?? id;

/** English names, for a card or dashboard that is built without a page. */
export const presetTitle = (id: string) => named(copy.titles, id);
export const templateCardTitles: Readonly<Record<string, string>> =
  copy.templateCardTitles;

function describeParam(param: CardPresetParam) {
  const { id, kind } = param;
  switch (param.kind) {
    case "source":
      return { id, kind, accepts: param.accepts };
    case "choice":
      return {
        id,
        kind,
        values: param.values,
        default: param.initial,
        // Only where a kind of source answers fewer of them.
        ...Object.fromEntries(
          Object.entries(param.valuesFor ?? {})
            .filter(([, values]) => values.length < param.values.length)
            .map(([source, values]) => [source + "Values", values]),
        ),
      };
    case "number":
      return {
        id,
        kind,
        min: param.min,
        max: param.max,
        ...(param.initial === undefined
          ? { required: true }
          : { default: param.initial }),
        ...(param.percent ? { unit: "ratio, 0.05 is 5%" } : {}),
      };
    case "event":
      return { id, kind, value: "event key such as custom:<name>" };
    case "property":
      return {
        id,
        kind,
        value: "path of a " + param.valueType + " property such as /price",
      };
    default:
      return { id, kind, value: kind + " id" };
  }
}

/** What a caller has to know to choose a card preset and to fill it in. */
export const describeCardPresets = () =>
  CARD_PRESETS.map(({ id, category, chart, size, params }) => ({
    id,
    title: presetTitle(id),
    description: named(copy.descriptions, id),
    category,
    chart,
    size,
    answers: params.map(describeParam),
  }));

export const describeDashboardTemplates = () =>
  DASHBOARD_PRESETS.map(({ id, slots, range, cards }) => ({
    id,
    title: named(copy.templates, id),
    description: named(copy.templateDescriptions, id),
    sources: Object.fromEntries(slots.map((slot) => [slot.id, slot.accepts])),
    ...(range ? { range } : {}),
    cardCount: cards.length,
  }));
