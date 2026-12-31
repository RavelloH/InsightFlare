import { describe, expect, it } from "vitest";

import { getMessages } from "@/lib/i18n/messages";

import type { ChartExplainInput } from "./chart-explanation";
import { chartOf, chartQuestions } from "./chart-questions";
import { ConversationPlaceSchema } from "./conversations";

const messages = getMessages("en");
const { compare } = messages.conversations.examples;
const DAY = 86_400_000;
const table: ChartExplainInput = {
  locale: "en",
  title: "Sources",
  dimension: "Source",
  timeZone: "UTC",
  period: { from: 7 * DAY, to: 14 * DAY },
  comparison: { from: 0, to: 7 * DAY },
  filtered: false,
  metrics: [
    { label: "Views", additive: true },
    { label: "Visitors", additive: false },
  ],
  rows: [
    {
      label: "Direct",
      kind: "direct",
      values: [{ value: 900, previous: 10 }, { value: 1 }],
    },
    {
      label: "Google",
      values: [
        { value: 100, previous: 90 },
        { value: 999, previous: 1 },
      ],
    },
    {
      label: "Bing",
      values: [{ value: 5, previous: 65 }, { value: 1 }],
    },
  ],
  truncated: false,
};
const trend: ChartExplainInput = {
  ...table,
  title: "Traffic",
  dimension: undefined,
  comparison: undefined,
  metrics: [],
  rows: [],
  trend: {
    interval: "day",
    series: [{ label: "Views", additive: true }],
    points: [3, 9, 4].map((value, day) => ({ at: day * DAY, values: [value] })),
  },
};

describe("chartQuestions", () => {
  it("asks about the row that changed most in the first value", () => {
    expect(chartQuestions(table, messages, false)).toEqual([
      "Why did the Views of Bing change this much?",
    ]);
  });

  it("does not name rows that may not be shared", () => {
    expect(chartQuestions(table, messages, true)).toEqual([compare]);
  });

  it("asks about the highest day of a trend", () => {
    expect(chartQuestions(trend, messages, false)).toEqual([
      "Why was “Views” highest on Jan 2, 1970?",
      compare,
    ]);
  });
});

describe("chartOf", () => {
  it("has names and findings, but no rows", () => {
    const chart = chartOf(table, false, ["Bing fell.", "x".repeat(900)]);
    expect(chart).toEqual({
      title: "Sources",
      dimension: "Source",
      metrics: ["Views", "Visitors"],
      comparison: { from: 0, to: 7 * DAY },
      findings: ["Bing fell.", "x".repeat(600)],
      detailed: false,
    });
    expect(
      ConversationPlaceSchema.safeParse({ page: "overview", chart }).success,
    ).toBe(true);
    expect(chartOf(trend, true, undefined)).toEqual({
      title: "Traffic",
      metrics: ["Views"],
      detailed: true,
    });
  });
});
