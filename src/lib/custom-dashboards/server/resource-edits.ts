import { z } from "zod";

import { AgentValidationError } from "@/lib/agent/validation/issues";
import { dashboardDefaultsSchema } from "@/lib/custom-dashboards/contract/config";
import {
  DASHBOARD_CONFIG_VERSION_V2,
  dashboardCardInputSchema,
  type DashboardConfigV2,
  dashboardConfigV2Schema,
  migrateDashboardCardV1,
} from "@/lib/custom-dashboards/contract/config-v2";
import {
  BASE_LAYOUT_COLUMNS,
  CARD_SIZES,
  type LayoutColumnCount,
} from "@/lib/custom-dashboards/contract/sizes";
import {
  canvasCardSizes,
  moveCanvasCard,
  putCanvasCard,
  removeCanvasCard,
  resetCanvasLayout,
  resizeCanvasCard,
} from "@/lib/custom-dashboards/editor/canvas-draft";
import { effectiveLayoutItems } from "@/lib/custom-dashboards/layout/solver";
import {
  buildPresetCard,
  freeCardId,
  presetAnswers,
  type SourceName,
} from "@/lib/custom-dashboards/server/resource-presets";

const cardId = z.string().min(1).max(64);
const size = z.enum(CARD_SIZES);
const position = z
  .union([
    z.enum(["start", "end"]),
    z.strictObject({ before: cardId }),
    z.strictObject({ after: cardId }),
  ])
  .describe("Place in reading order: start, end, or next to another card.");
const columns = z
  .union([z.literal(2), z.literal(4), z.literal(BASE_LAYOUT_COLUMNS)])
  .default(BASE_LAYOUT_COLUMNS)
  .describe(
    "Layout to change. 6 is the base; 2 and 4 follow it until customized.",
  );

const cardEdit = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("add_preset"),
    preset: z.string().max(64),
    answers: presetAnswers,
    cardId: z
      .string()
      .regex(/^[A-Za-z0-9_-]{1,64}$/)
      .optional()
      .describe("ID of the new card. Defaults to the preset ID."),
    title: z.string().max(120).optional(),
    size: size.optional(),
    position: position.optional(),
  }),
  z.strictObject({
    action: z.literal("upsert"),
    card: dashboardCardInputSchema,
    size: size.optional(),
    position: position.optional(),
  }),
  z.strictObject({ action: z.literal("remove"), cardId }),
  z.strictObject({ action: z.literal("move"), cardId, position, columns }),
  z.strictObject({ action: z.literal("resize"), cardId, size, columns }),
  z.strictObject({
    action: z.literal("reset_layout"),
    columns: z.union([z.literal(2), z.literal(4)]),
  }),
]);
export const cardEdits = z.array(cardEdit).min(1).max(50);
export type CardEdits = z.infer<typeof cardEdits>;

const { shape } = dashboardDefaultsSchema;
/** Without the defaults of the schema: a missing field keeps what is saved. */
export const defaultsEdit = z
  .strictObject({
    range: shape.range.unwrap().optional(),
    filterDsl: shape.filterDsl.unwrap().optional(),
    scopePreference: shape.scopePreference.unwrap().optional(),
    comparison: shape.comparison.unwrap().optional(),
  })
  .refine((value) => Object.keys(value).length > 0);

function refuse(
  index: number,
  field: string,
  reason: string,
  suggestion?: string,
): never {
  throw new AgentValidationError(
    [
      {
        path: ["data", "cardEdits", index, field],
        reason,
        ...(suggestion ? { suggestion } : {}),
      },
    ],
    { topic: "dashboard", item: "editing" },
  );
}

/** The cards an edit list names, for showing where they ended up. */
export const editedCardIds = (edits: CardEdits) =>
  edits.flatMap((edit) =>
    edit.action === "upsert"
      ? [edit.card.id]
      : edit.action === "reset_layout" || edit.cardId === undefined
        ? []
        : [edit.cardId],
  );

function placeCard(
  config: DashboardConfigV2,
  index: number,
  id: string,
  to: z.infer<typeof position>,
  at: LayoutColumnCount,
) {
  const order = effectiveLayoutItems(config.layout, at).flatMap((item) =>
    item.cardId === id ? [] : [item.cardId],
  );
  if (typeof to === "string")
    return moveCanvasCard(config, id, to === "start" ? 0 : order.length, at);
  const before = "before" in to;
  const found = order.indexOf(before ? to.before : to.after);
  if (found < 0) refuse(index, "position", "unknown-card");
  return moveCanvasCard(config, id, before ? found : found + 1, at);
}

/** Applies the edits in order, each to the result of the one before. */
export function applyCardEdits(
  config: DashboardConfigV2,
  edits: CardEdits,
  storedVersion: number,
  sourceName: SourceName = () => "",
): DashboardConfigV2 {
  let next = config;
  const written = new Set<string>();
  for (const [index, edit] of edits.entries()) {
    if (edit.action === "reset_layout") {
      next = resetCanvasLayout(next, edit.columns);
      continue;
    }
    if (edit.action === "add_preset") {
      const taken = new Set(next.cards.map((card) => card.id));
      if (edit.cardId && taken.has(edit.cardId))
        refuse(index, "cardId", "duplicate-card");
      const id = edit.cardId ?? freeCardId(edit.preset, taken);
      const built = buildPresetCard({ ...edit, cardId: id }, sourceName, [
        "data",
        "cardEdits",
        index,
      ]);
      next = putCanvasCard(next, built.card, built.size, BASE_LAYOUT_COLUMNS);
      if (edit.position)
        next = placeCard(next, index, id, edit.position, BASE_LAYOUT_COLUMNS);
      continue;
    }
    const id = edit.action === "upsert" ? edit.card.id : edit.cardId;
    const current = next.cards.find((card) => card.id === id);
    if (edit.action === "upsert" || edit.action === "remove") {
      // Writing one card twice in a request is a mistake, not a sequence.
      if (written.has(id))
        refuse(
          index,
          edit.action === "upsert" ? "card" : "cardId",
          "duplicate-card",
        );
      written.add(id);
    }
    if (edit.action === "upsert") {
      if ("slots" in edit.card && storedVersion === DASHBOARD_CONFIG_VERSION_V2)
        throw Error("conflict");
      const card =
        "slots" in edit.card ? migrateDashboardCardV1(edit.card) : edit.card;
      const cardSize =
        edit.size ??
        next.layout.items.find((item) => item.cardId === id)?.size ??
        refuse(index, "size", "required");
      const item = { cardId: id, size: cardSize };
      next = {
        ...next,
        cards: current
          ? next.cards.map((entry) => (entry.id === id ? card : entry))
          : [...next.cards, card],
        layout: {
          ...next.layout,
          items: current
            ? next.layout.items.map((entry) =>
                entry.cardId === id ? item : entry,
              )
            : [...next.layout.items, item],
        },
      };
      if (edit.position)
        next = placeCard(next, index, id, edit.position, BASE_LAYOUT_COLUMNS);
      continue;
    }
    if (!current) refuse(index, "cardId", "unknown-card");
    if (edit.action === "remove") next = removeCanvasCard(next, id);
    else if (edit.action === "move")
      next = placeCard(next, index, id, edit.position, edit.columns);
    else {
      const allowed = canvasCardSizes(current);
      if (!allowed.includes(edit.size))
        refuse(
          index,
          "size",
          "unsupported-card-size",
          "Use one of: " + allowed.join(", ") + ".",
        );
      next = resizeCanvasCard(next, id, edit.size, edit.columns);
    }
  }
  return dashboardConfigV2Schema.parse(next);
}
