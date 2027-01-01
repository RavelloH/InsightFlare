import { describe, expect, it } from "vitest";

import {
  demoCardTables,
  demoPrinter,
} from "@/lib/ai/conversation-client/demo-steps";
import type { AnswerCard } from "@/lib/ai/conversations";

const DAY = 86_400_000;
const cell = (value: string | number) => ({ kind: "value", value });
const card = (datasets: unknown[], reference: unknown[] = []) =>
  ({
    datasets,
    reference,
    window: { timeZone: "UTC" },
  }) as unknown as AnswerCard;
const days = (id: string, values: number[]) => ({
  id,
  columns: [
    { id: "time", type: "instant", role: "dimension" },
    { id: "value", type: "number", role: "measure" },
  ],
  rows: values.map((value, index) => ({
    values: { time: cell(DAY * (index + 1)), value: cell(value) },
  })),
});

describe("results of preset steps", () => {
  it("puts the period before beside a day", () => {
    const item = card([days("q", [5, 1 / 3])], [days("q", [4])]);
    expect(demoCardTables(item, ["day", "views"])).toEqual([
      {
        columns: ["day", "views", "views_before"],
        rows: [
          ["1970-01-02", 5, 4],
          ["1970-01-03", 0.3333, "-"],
        ],
      },
    ]);
    const hours = { ...item, window: { ...item.window, interval: "hour" } };
    expect(demoCardTables(hours as AnswerCard)[0]!.rows[0]![0]).toMatch(
      /^1970-01-02 (?:00|24):00$/,
    );
    expect(demoCardTables(item)[0]!.columns).toEqual([
      "time",
      "value",
      "value_before",
    ]);
  });

  it("names the columns of a command once", () => {
    const column = (id: string, more = {}) => ({
      id,
      type: "number",
      role: "measure",
      ...more,
    });
    const item = card([
      {
        id: "q",
        columns: [
          column("category", { type: "string", role: "dimension" }),
          column("label", { semanticType: "display-label" }),
          column("value"),
          column("views"),
          column("sessions"),
        ],
        rows: [
          { values: { category: cell(""), value: cell(9), sessions: cell(9) } },
        ],
      },
    ]);
    expect(demoCardTables(item, ["channel", "sessions"])).toEqual([
      { columns: ["channel", "views", "sessions"], rows: [['""', "-", 9]] },
    ]);
  });

  it("numbers the results and says when there are more rows", () => {
    const print = demoPrinter("Shop | no filter");
    expect(print("traffic", { columns: ["views"], rows: [[1]] })).toBe(
      "[r1] traffic\nShop | no filter\nviews\n1",
    );
    const rows = Array.from({ length: 13 }, (_, index) => [index]);
    expect(print("traffic --by day", { columns: ["day"], rows })).toMatch(
      /^\[r2\][^]*\n11\nRows 1-12 of 13\. More: show r2 --from 13$/,
    );
  });
});
