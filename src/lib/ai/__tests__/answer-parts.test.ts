import { describe, expect, it } from "vitest";

import { answerParts, answerText, cardSketches } from "@/lib/ai/answer-parts";
import type { AnswerCard, AnswerStep } from "@/lib/ai/conversations";

describe("the parts of an answer", () => {
  it("puts cards between the text, and keeps those in a row together", () => {
    expect(
      answerParts("Up.\n\n[[card:a]]\n[[card:b]] [[card:a]]\n\nDown.\n"),
    ).toEqual([{ text: "Up." }, { cards: ["a", "b"] }, { text: "Down." }]);
    expect(answerParts("Only text")).toEqual([{ text: "Only text" }]);
    expect(answerParts("")).toEqual([]);
  });

  it("takes cards out of lists", () => {
    expect(answerParts("Two:\n- [[card:a]]\n2. [[card:b]]")).toEqual([
      { text: "Two:" },
      { cards: ["a", "b"] },
    ]);
  });

  it("does not show a mark or a note that is still being written", () => {
    const mark = "[[card:trend-1]]";
    for (let end = 1; end < mark.length; end++)
      expect(answerParts(`Up.\n${mark.slice(0, end)}`)).toEqual([
        { text: "Up." },
      ]);
    expect(answerParts("See [the docs]")).toEqual([{ text: "See [the docs]" }]);
    expect(answerParts("[[card:a]]\n<!-- sources -->\n[[card:b]]")).toEqual([
      { cards: ["a", "b"] },
    ]);
    expect(answerParts("Up.\n<!-- sour")).toEqual([{ text: "Up." }]);
  });

  it("copies the titles of cards in their place", () => {
    const cards = [{ id: "a", card: { title: "Trend" } }];
    expect(
      answerText(
        "Up.\n[[card:a]]\n[[card:gone]]<!-- x -->",
        cards as unknown as AnswerCard[],
      ),
    ).toBe("Up.\n[Trend]\n");
  });
});

describe("cards that are still on their way", () => {
  const step = (tool: string, input: unknown): AnswerStep =>
    ({
      id: "s",
      why: "",
      state: "running",
      tool,
      input: typeof input === "string" ? input : JSON.stringify(input),
    }) as AnswerStep;

  it("are known by their title and size", () => {
    expect([
      ...cardSketches([
        step("cli", "traffic"),
        step("cards", "not json"),
        step("cards", { id: "x" }),
        step("cards", [
          null,
          { title: "No id" },
          { id: "a", title: "Trend", size: "cube" },
          { id: "b", size: "huge" },
        ]),
        step("cards", [{ id: "a", title: "Again", size: "tall" }]),
      ]),
    ]).toEqual([
      ["a", { title: "Again", size: "tall" }],
      ["b", { title: "", size: "fat" }],
    ]);
  });
});
