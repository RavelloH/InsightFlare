import { describe, expect, it } from "vitest";

import { saveEventMeaningSchema } from "@/lib/custom-dashboards/contract/event-meaning";
import {
  type Meaning,
  type MeaningChange,
  meaningChange,
  recall,
} from "@/lib/custom-dashboards/generator/meaning";
import {
  type Answers,
  type Question,
  SKIP,
} from "@/lib/custom-dashboards/generator/semantics";
import {
  BUSINESS,
  type BusinessRow,
  fieldsOf,
} from "@/lib/custom-dashboards/presets/__tests__/business-events";

import { answerAll, planOf, readOf } from "./support";

const first = ({ hint, options }: Question) => [hint ?? options[0]!.value];
const keep = (rows: readonly BusinessRow[], answers: Answers) =>
  meaningChange(
    planOf(readOf(rows), answers).asked,
    answers,
    {},
    fieldsOf(rows),
  );
/** As the server puts a change to what is there. */
const merge = (meaning: Meaning, change: MeaningChange) =>
  Object.fromEntries(
    Object.entries({ ...meaning, ...change }).filter(([, entry]) => entry),
  ) as Meaning;
const orders = (...statuses: string[]) =>
  statuses.flatMap((status, at) =>
    [1, 2, 3].map((n) => ({ status, amount: at * 10 + n })),
  );

describe("what is kept about an event", () => {
  it("answers every question about what the fields of any event mean", () => {
    for (const [name, rows] of Object.entries(BUSINESS)) {
      const read = readOf(rows);
      const { plan, answers } = answerAll(read, first);
      const change = meaningChange(plan.asked, answers, {}, read.fields);
      if (!Object.keys(change).length) continue;
      // What is kept is what the server takes in, and nothing is left to say.
      expect(
        saveEventMeaningSchema.safeParse({ eventKey: "custom:x", change }),
        name,
      ).toMatchObject({ success: true });
      const meaning = merge({}, JSON.parse(JSON.stringify(change)));
      const kept = recall(meaning, read.fields);
      const again = planOf(read, kept);
      expect(
        again.questions.filter(
          ({ kind }) => kind !== "base" && kind !== "related",
        ),
        name,
      ).toEqual([]);
      expect(
        meaningChange(again.asked, kept, meaning, read.fields),
        name,
      ).toEqual({});
    }
  });

  it("keeps neither what was skipped nor what depends on the records read", () => {
    const rows = [
      ...orders("paid", "failed"),
      { amount: 5 },
      { amount: 6 },
    ] as BusinessRow[];
    const change = keep(rows, {
      "role:/amount": [SKIP],
      "reached:/status": ["paid"],
      "base:/status": ["all"],
    });
    expect(Object.keys(change)).toEqual(["reached:/status"]);
    // The value that was not chosen is not kept in words.
    expect(JSON.stringify(change)).not.toContain("failed");
  });

  it("takes a result for no field, and leaves out what cannot be kept", () => {
    const id = "reached:/status";
    const rows = orders("/paid", "failed").map((row) => ({ ...row, paid: 1 }));
    expect(keep(rows, { [id]: ["/paid"] })[id]!.types).toEqual([
      ["/status", "string"],
    ]);
    const long = "x".repeat(600);
    expect(
      Object.keys(
        keep(orders(long, "failed"), {
          [id]: [long],
          "role:/amount": ["measures"],
        }),
      ),
    ).toEqual(["role:/amount"]);
  });

  it("asks again when a field has another type or is gone", () => {
    const meaning = merge(
      {},
      keep(BUSINESS.payment, {
        "role:/amount": ["adds"],
        "unit:/amount": ["by:/currency"],
      }),
    );
    expect(meaning["unit:/amount"]!.types.map(([path]) => path)).toEqual([
      "/amount",
      "/currency",
    ]);
    const fields = fieldsOf(BUSINESS.payment);
    expect(Object.keys(recall(meaning, fields))).toHaveLength(2);
    const other = fields.map((field) =>
      field.path === "/currency"
        ? { ...field, valueType: "number" as const }
        : field,
    );
    expect(Object.keys(recall(meaning, other))).toEqual(["role:/amount"]);
    expect(
      recall(
        meaning,
        fields.map((field) =>
          field.path === "/amount" ? { ...field, mixed: true as const } : field,
        ),
      ),
    ).toEqual({});
    expect(
      recall(
        meaning,
        fields.filter(({ path }) => path !== "/amount"),
      ),
    ).toEqual({});
  });

  it("asks again when there is a value that nobody has looked at", () => {
    const id = "reached:/status";
    const before = orders("paid", "failed");
    const meaning = merge({}, keep(before, { [id]: ["paid"] }));
    expect(recall(meaning, fieldsOf(before))).toEqual({ [id]: ["paid"] });
    // Fewer values are no news, and a new one may be a result as well.
    expect(recall(meaning, fieldsOf(orders("paid")))).toHaveProperty([id]);
    const after = orders("failed", "settled");
    expect(recall(meaning, fieldsOf(after))).toEqual({});
    // Once confirmed anew, the values of both times are known.
    const answers = { [id]: ["settled"] };
    const change = meaningChange(
      planOf(readOf(after), answers).asked,
      answers,
      meaning,
      fieldsOf(after),
    );
    expect(
      recall(merge(meaning, change), fieldsOf(orders("paid", "settled"))),
    ).toHaveProperty([id]);
  });

  it("forgets what was taken back, and not what only does not fit", () => {
    const id = "reached:/status";
    const rows = orders("paid", "failed");
    const meaning = merge({}, keep(rows, { [id]: ["paid"] }));
    const change = (answers: Answers, of: readonly BusinessRow[]) =>
      meaningChange(
        planOf(readOf(of), answers).asked,
        answers,
        meaning,
        fieldsOf(of),
      );
    expect(change({ [id]: [SKIP] }, rows)).toEqual({ [id]: null });
    expect(change({ [id]: [] }, rows)).toEqual({ [id]: null });
    expect(change({ [id]: ["paid"] }, rows)).toEqual({});
    expect(change({ [id]: ["paid"] }, orders("failed", "open"))).toEqual({});
  });
});
