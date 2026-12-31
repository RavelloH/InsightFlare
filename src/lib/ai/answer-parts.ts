import { type AnswerStep, CARD_MARK } from "@/lib/ai/conversations";
import {
  type CardSize,
  isCardSize,
} from "@/lib/custom-dashboards/contract/sizes";

export type AnswerPart = { text: string } | { cards: string[] };

/** What comes in of a mark until it is complete. */
const MARK_BEGUN = /\[\[?(?:c(?:a(?:r(?:d(?::[\w-]{0,40}\]?)?)?)?)?)?$/;
/** Cards stand on their own, also when the model puts them in a list. */
const BARE_ITEM = /(?:^|\n)[ \t]*(?:[-*+]|\d{1,3}[.)])?[ \t]*$/;

/** Notes that a model leaves for itself, also while one is being written. */
const COMMENT = /<!--[\s\S]*?(?:-->|$)/g;

/** The text of an answer and the cards in it. Cards in a row stay together. */
export function answerParts(answer: string): AnswerPart[] {
  const parts: AnswerPart[] = [];
  answer
    .replace(COMMENT, "")
    .replace(MARK_BEGUN, "")
    .split(CARD_MARK)
    .forEach((piece, index, all) => {
      const last = parts.at(-1);
      if (index % 2 === 0) {
        const text = (
          index < all.length - 1 ? piece.replace(BARE_ITEM, "") : piece
        ).trim();
        if (text) parts.push({ text });
      } else if (last && "cards" in last) {
        if (!last.cards.includes(piece)) last.cards.push(piece);
      } else parts.push({ cards: [piece] });
    });
  return parts;
}

export interface CardSketch {
  title: string;
  size: CardSize;
}

/** What is known of cards before the answer is complete. */
export function cardSketches(
  steps: readonly AnswerStep[],
): Map<string, CardSketch> {
  const sketches = new Map<string, CardSketch>();
  for (const { tool, input } of steps) {
    if (tool !== "cards") continue;
    let cards: unknown;
    try {
      cards = JSON.parse(input);
    } catch {
      continue;
    }
    for (const card of Array.isArray(cards) ? cards : []) {
      const { id, title, size } = (card ?? {}) as Record<string, unknown>;
      if (typeof id === "string")
        sketches.set(id, {
          title: typeof title === "string" ? title : "",
          size: isCardSize(size) ? size : "fat",
        });
    }
  }
  return sketches;
}

/** An answer for the clipboard, with the names of its cards. */
export const answerText = (
  text: string,
  cards: readonly { id: string; card: { title: string } }[],
) =>
  text.replace(COMMENT, "").replace(CARD_MARK, (_mark, id: string) => {
    const title = cards.find((item) => item.id === id)?.card.title;
    return title ? `[${title}]` : "";
  });
