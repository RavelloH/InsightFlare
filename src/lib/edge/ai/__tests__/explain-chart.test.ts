import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  type ChartExplainInput,
  ChartExplainInputSchema,
} from "@/lib/ai/chart-explanation";
import {
  AI_MODELS,
  defaultAiConfig,
  SYSTEM_AI_CONFIG_KEY,
} from "@/lib/ai/config";
import { findUnknownNumbers, parseFindings } from "@/lib/edge/ai/chart-answer";
import { buildChartFacts } from "@/lib/edge/ai/chart-facts";
import { explainChart } from "@/lib/edge/ai/explain-chart";
import {
  askWorkersAi,
  estimateInputTokens,
  isAiUsable,
} from "@/lib/edge/ai/workers-ai";
import { readConfig } from "@/lib/edge/system-config";
import type { Env } from "@/lib/edge/types";

vi.mock("@/lib/edge/system-config", () => ({ readConfig: vi.fn() }));

const DAY = 86_400_000;
const FROM = Date.UTC(2026, 11, 17);

function table(changes: Partial<ChartExplainInput> = {}): ChartExplainInput {
  return {
    locale: "zh",
    title: "Sources",
    dimension: "Source",
    timeZone: "UTC",
    period: { from: FROM, to: FROM + 7 * DAY - 1 },
    comparison: { from: FROM - 7 * DAY, to: FROM - 1 },
    filtered: false,
    metrics: [{ label: "Views", additive: true }],
    rows: [
      { label: "Google", values: [{ value: 1834, previous: 1702 }] },
      { label: "Hacker\u0007 News", values: [{ value: 96, previous: 1544 }] },
    ],
    truncated: false,
    ...changes,
  };
}
const trend = (
  values: readonly number[],
  changes: Partial<NonNullable<ChartExplainInput["trend"]>> = {},
) =>
  table({
    metrics: [],
    rows: [],
    trend: {
      interval: "day",
      series: [{ label: "Views", additive: true }],
      points: values.map((value, index) => ({
        at: FROM + index * DAY,
        values: [value],
      })),
      ...changes,
    },
  });

describe("chart facts", () => {
  it("works out shares, changes and dates for the model", () => {
    const facts = JSON.parse(buildChartFacts(table()));
    expect(facts.period).toEqual({ from: "2026-12-17", to: "2026-12-23" });
    expect(facts.previousPeriod).toEqual({
      from: "2026-12-10",
      to: "2026-12-16",
    });
    expect(facts.rows).toEqual([
      {
        position: 1,
        name: "Google",
        Views: {
          value: 1834,
          share: "95%",
          previous: 1702,
          direction: "up",
          changeAmount: 132,
          changePercent: "7.8%",
        },
      },
      expect.objectContaining({
        name: "Hacker News",
        Views: expect.objectContaining({
          direction: "down",
          changeAmount: 1448,
          changePercent: "93.8%",
        }),
      }),
    ]);
  });

  it("points out the largest differences", () => {
    const highlights = (changes: Partial<ChartExplainInput>) =>
      JSON.parse(buildChartFacts(table(changes))).highlights;
    expect(highlights({})).toEqual([
      {
        metric: "Views",
        highest: { name: "Google", value: 1834 },
        highestComparedWithSecond: {
          second: { name: "Hacker News", value: 96 },
          timesAsMany: 19.1,
        },
        allRowsTogether: expect.objectContaining({
          value: 1930,
          previous: 3246,
          direction: "down",
          changeAmount: 1316,
        }),
        largestIncrease: expect.objectContaining({
          name: "Google",
          changeAmount: 132,
        }),
        largestDecrease: expect.objectContaining({
          name: "Hacker News",
          changeAmount: 1448,
        }),
      },
    ]);
    const partial = highlights({
      truncated: true,
      rows: [
        { label: "A", values: [{ value: 5, text: "5 s" }] },
        { label: "B", values: [{ value: 5, text: "5 s" }] },
      ],
    });
    expect(partial).toEqual([
      {
        metric: "Views",
        highest: { name: "A", value: "5 s" },
        highestComparedWithSecond: {
          second: { name: "B", value: "5 s" },
          gap: "nearly equal",
        },
      },
    ]);
    const plain = highlights({
      rows: [40, 39, 11, 6, 4].map((value, index) => ({
        label: `Row ${index + 1}`,
        values: [{ value }],
      })),
    });
    // The total is on the card already, so only the share is a highlight.
    expect(plain).toEqual([
      {
        metric: "Views",
        highest: { name: "Row 1", value: 40 },
        highestComparedWithSecond: {
          second: { name: "Row 2", value: 39 },
          gap: "nearly equal",
        },
        topRowsTogether: { names: ["Row 1", "Row 2", "Row 3"], share: "90%" },
      },
    ]);
    expect(
      highlights({ rows: [{ label: "A", values: [{ value: 5 }] }] }),
    ).toEqual([]);
  });

  it("never ranks a row without a real name", () => {
    const facts = JSON.parse(
      buildChartFacts(
        table({
          rows: [
            { label: "No referrer", kind: "direct", values: [{ value: 50 }] },
            { label: "Bing", values: [{ value: 26 }] },
            { label: "Google", values: [{ value: 20 }] },
            { label: "Other", kind: "other", values: [{ value: 4 }] },
          ],
        }),
      ),
    );
    expect(facts.highlights).toEqual([
      {
        metric: "Views",
        highest: { name: "Bing", value: 26 },
        highestComparedWithSecond: {
          second: { name: "Google", value: 20 },
          higherBy: "30%",
        },
        withoutRealName: [
          expect.objectContaining({
            name: "No referrer",
            meaning: expect.stringContaining("without a recorded source"),
            share: "50%",
          }),
          expect.objectContaining({ name: "Other", share: "4%" }),
        ],
      },
    ]);
    expect(
      facts.rows.map((row: { position?: number }) => row.position),
    ).toEqual([undefined, 1, 2, undefined]);
    // Shares still count every visit.
    expect(facts.rows[1].Views.share).toBe("26%");
  });

  it("reports movements of real names only, but totals of everything", () => {
    const [highlight] = JSON.parse(
      buildChartFacts(
        table({
          rows: [
            {
              label: "No referrer",
              kind: "direct",
              values: [{ value: 900, previous: 100 }],
            },
            { label: "Bing", values: [{ value: 30, previous: 20 }] },
          ],
        }),
      ),
    ).highlights;
    expect(highlight.largestIncrease).toMatchObject({ name: "Bing" });
    expect(highlight.allRowsTogether).toMatchObject({
      value: 930,
      previous: 120,
    });
  });

  it("names no best row when no row has a real name", () => {
    const [highlight] = JSON.parse(
      buildChartFacts(
        table({
          rows: [
            { label: "Unknown", kind: "unknown", values: [{ value: 5 }] },
            { label: "Other", kind: "other", values: [{ value: 4 }] },
          ],
        }),
      ),
    ).highlights;
    expect(highlight).not.toHaveProperty("highest");
    expect(highlight.withoutRealName).toHaveLength(2);
  });

  it("compares money without quoting its raw unit", () => {
    const facts = buildChartFacts(
      table({
        metrics: [{ label: "Revenue", additive: false }],
        rows: [
          {
            label: "A",
            values: [
              {
                value: 1250,
                text: "$12.50",
                previous: 1000,
                previousText: "$10.00",
              },
            ],
          },
          { label: "B", values: [{ value: 0, text: "—" }] },
        ],
      }),
    );
    expect(JSON.parse(facts).rows[0].Revenue).toEqual({
      value: "$12.50",
      previous: "$10.00",
      direction: "up",
      changePercent: "25%",
    });
    expect(facts).not.toContain("1250");
    expect(JSON.parse(facts).highlights).toEqual([]);
  });

  it("sees a small change of a share", () => {
    const cell = (value: number, previous: number) =>
      JSON.parse(
        buildChartFacts(
          table({
            metrics: [{ label: "Rate", additive: false }],
            rows: [
              {
                label: "A",
                values: [{ value, text: "new", previous, previousText: "old" }],
              },
            ],
          }),
        ),
      ).rows[0].Rate;
    expect(cell(0.104, 0.1)).toMatchObject({
      direction: "up",
      changePercent: "4%",
    });
    expect(cell(0.1 + 0.2, 0.3)).toMatchObject({ direction: "unchanged" });
  });

  it("gives no share when rows are missing or cannot be added up", () => {
    expect(buildChartFacts(table({ truncated: true }))).not.toContain("share");
    expect(
      buildChartFacts(
        table({ metrics: [{ label: "Users", additive: false }] }),
      ),
    ).not.toContain("share");
  });

  it("does not treat an unfinished interval as a drop", () => {
    const input = trend([10, 30, 20, 40, 2]);
    input.period.to = FROM + 4 * DAY + 3_600_000;
    const facts = JSON.parse(buildChartFacts(input));
    expect(facts.trend.unfinishedInterval).toContain("2026-12-21");
    expect(facts.trend.series[0]).toMatchObject({
      highest: { time: "2026-12-20", value: 40, higherThanAverageBy: "60%" },
      averagePerInterval: 25,
      secondHalfComparedWithFirstHalf: {
        changeAmount: 20,
        changePercent: "50%",
      },
    });
    expect(facts.trend.points[0]).toBe("2026-12-17 | 10");
  });

  it("does not call a small difference between the halves a change", () => {
    const halves = (values: number[]) =>
      JSON.parse(buildChartFacts(trend(values))).trend.series[0]
        .secondHalfComparedWithFirstHalf;
    expect(halves([50, 50, 51, 52])).toEqual({ direction: "about the same" });
    expect(halves([50, 50, 60, 60])).toMatchObject({ direction: "up" });
    expect(halves([0, 0, 1, 0])).toMatchObject({ direction: "up" });
  });

  it("leaves today and later days out when the period ends in the future", () => {
    const input = trend([10, 30, 20, 40, 2, 0]);
    input.period.to = FROM + 6 * DAY - 1;
    const facts = JSON.parse(
      buildChartFacts(input, FROM + 4 * DAY + 3_600_000),
    );
    expect(facts.period).toEqual({ from: "2026-12-17", to: "2026-12-21" });
    expect(facts.trend.unfinishedInterval).toContain("2026-12-21");
    expect(facts.trend.points).toHaveLength(5);
    expect(facts.trend.series[0]).toMatchObject({
      averagePerInterval: 25,
      secondHalfComparedWithFirstHalf: { changeAmount: 20 },
    });
  });

  it("compares trend totals and leaves unique counts unsummed", () => {
    const facts = JSON.parse(
      buildChartFacts(
        trend([10, 30], {
          series: [
            { label: "Views", additive: true },
            { label: "Visitors", additive: false },
          ],
          points: [
            { at: FROM, values: [10, 4] },
            { at: FROM + DAY, values: [30, 9] },
          ],
          previousTotals: [50, null],
        }),
      ),
    );
    expect(facts.trend.series[0].comparedWithPreviousPeriod).toMatchObject({
      value: 40,
      previous: 50,
      direction: "down",
      changePercent: "20%",
    });
    expect(facts.trend.series[1].comparedWithPreviousPeriod).toBeUndefined();
    expect(facts.trend.series[1].note).toContain("cannot be added");
  });

  it("uses the site's own time zone and rejects an unknown one", () => {
    const input = trend([1, 2], { interval: "hour" });
    input.timeZone = "Asia/Tokyo";
    expect(buildChartFacts(input)).toContain("2026-12-17 09:00");
    expect(() => buildChartFacts(table({ timeZone: "Nowhere/City" }))).toThrow(
      RangeError,
    );
  });

  it("lists only a summary for a long trend", () => {
    const input = trend(Array.from({ length: 200 }, (_, i) => i));
    input.period.to = FROM + 200 * DAY - 1;
    const facts = JSON.parse(buildChartFacts(input, input.period.to));
    expect(facts.trend.points).toBeUndefined();
    expect(facts.trend.series[0].averagePerInterval).toBe(99.5);
  });
});

describe("chart input validation", () => {
  it("accepts what the cards send and rejects mismatched data", () => {
    expect(ChartExplainInputSchema.safeParse(table()).success).toBe(true);
    expect(ChartExplainInputSchema.safeParse(trend([1])).success).toBe(true);
    for (const bad of [
      table({ rows: [] }),
      table({ rows: [{ label: "A", values: [] }] }),
      table({ period: { from: 2, to: 1 } }),
      table({ rows: [{ label: "A", values: [{ value: Infinity }] }] }),
      trend([1], { points: [{ at: 1, values: [1, 2] }] }),
      trend([1], { previousTotals: [1, 2] }),
      { ...table(), question: "What else?" },
    ])
      expect(ChartExplainInputSchema.safeParse(bad).success).toBe(false);
  });
});

describe("answer checks", () => {
  const facts = buildChartFacts(table());

  it("reads plain findings from lists and Markdown", () => {
    expect(
      parseFindings("## Title\n- **One** thing\n\n2. Two\n* 3.5% three"),
    ).toEqual(["One thing", "Two", "3.5% three"]);
  });

  it.each([
    "Google 有 1,834 次浏览，增长 7.8%（132）。",
    "Hacker News 从 1,544 降至 96，下降 93.8%。",
    "Hacker News 下降约 94%。",
    "2026-12-17 至 2026-12-23 期间，前 2 个来源占全部。",
    "12 月 17 日至 23 日，Google 排在第 1。",
    "From December 17 to Dec 23, 2026, Google led with 1834 views.",
    "On December 17, 1834 views came from Google.",
    "Google の閲覧数は１，８３４です。",
    "2026年12月17日から Google が首位です。",
    "Hacker News 变化 -93.8%（−1,448）。",
    "Google 领先——1834 次浏览，区间为 96-1834。",
    `10 December to 16 December: 1${String.fromCharCode(0x202f)}702 views.`,
  ])("accepts %s", (finding) => {
    expect(findUnknownNumbers([finding], facts, 2)).toEqual([]);
  });

  it.each([
    ["Google 有 1,835 次浏览。", "1835"],
    ["Google 有 1.8 万次浏览。", "1.8万"],
    ["Views reached 1.8k.", "1.8k"],
    ["份额提高了 2%。", "2%"],
    ["Google has 1834% of views.", "1834%"],
    ["12 月 18 日最高。", "12-18"],
    ["December 18 was the peak.", "12-18"],
    ["最高出现在 14:30。", "14:30"],
    ["Google has -1834 views.", "-1834"],
    ["Google 变化 -7.8%。", "-7.8%"],
    ["2025-12-17 was the peak.", "2025-12-17"],
    ["2025年12月17日最高。", "2025-12-17"],
    ["December 17, 2025 was the peak.", "2025-12-17"],
    ["17 Dec 2025 was the peak.", "2025-12-17"],
    ["Views reached 0.", "0"],
  ])("rejects %s", (finding, unknown) => {
    expect(findUnknownNumbers([finding], facts, 2)).toEqual([unknown]);
  });

  it("tells a count of about 2,000 from a year", () => {
    const busy = '{"time":"2026-12-17","value":2000}';
    for (const finding of [
      "On December 17, 2,000 views came from Google.",
      "On December 17, 2000 views came from Google.",
      "On 17 December 2,000 views came from Google.",
      "December 17,2026 had 2,000 views.",
      `On 17 December, 2${String.fromCharCode(0x202f)}000 views came in.`,
      "12月17日，2,000 次浏览。",
    ])
      expect(findUnknownNumbers([finding], busy)).toEqual([]);
    // Other ways to write a date leave no doubt about the year.
    for (const finding of ["2000-12-17 was the peak.", "2000年12月17日最高。"])
      expect(findUnknownNumbers([finding], busy)).toEqual(["2000-12-17"]);
    expect(findUnknownNumbers(["On December 17, 2025."], busy)).toEqual([
      "2025-12-17",
    ]);
  });

  it("keeps the sign of an amount", () => {
    const refunds = '{"value":"-$12.50"}';
    expect(findUnknownNumbers(["Revenue was -$12.50."], refunds)).toEqual([]);
    expect(findUnknownNumbers(["Revenue was $12.50."], refunds)).toEqual([
      "12.5",
    ]);
  });
});

describe("Workers AI requests", () => {
  const run = vi.fn();
  const reserve = vi.fn();
  const settle = vi.fn();
  const env = {
    AI: { run },
    AI_LEDGER_DO: {
      idFromName: (name: string) => name,
      get: () => ({ reserve, settle }),
    },
  } as unknown as Env;
  const answer = (content: unknown, usage: object = { neurons: 11 }) => ({
    choices: [{ message: { content } }],
    usage: { prompt_tokens: 700, completion_tokens: 200, ...usage },
  });
  const request = {
    userId: "alice",
    feature: "chart_explanation",
    messages: [{ role: "user" as const, content: "abc 你好" }],
    maxTokens: 100,
    timeoutMs: 1_000,
  };

  beforeEach(() => {
    vi.resetAllMocks();
    reserve.mockResolvedValue({ ok: true });
    settle.mockResolvedValue(undefined);
    vi.mocked(readConfig).mockResolvedValue(null);
  });
  afterEach(() => vi.useRealTimers());

  it("is off without bindings, when disabled or with a zero limit", async () => {
    const config = defaultAiConfig();
    expect(isAiUsable(env, config)).toBe(true);
    expect(isAiUsable({} as Env, config)).toBe(false);
    expect(isAiUsable(env, { ...config, enabled: false })).toBe(false);
    expect(isAiUsable(env, { ...config, dailyLimit: 0 })).toBe(false);
    expect(await askWorkersAi({} as Env, config, request)).toEqual({
      ok: false,
      reason: "disabled",
    });
  });

  it("reserves the worst case before asking and settles the real cost", async () => {
    run.mockResolvedValue(answer(" Fine. "));
    expect(await askWorkersAi(env, defaultAiConfig(), request)).toEqual({
      ok: true,
      text: "Fine.",
    });
    const model = AI_MODELS[0];
    const reservation = reserve.mock.calls[0]![0];
    expect(reservation.estimate).toBeCloseTo(
      (estimateInputTokens(request.messages) * model.inputRate +
        100 * model.outputRate) /
        1e6,
    );
    expect(run.mock.calls[0]![0]).toBe(model.id);
    expect(run.mock.calls[0]![1]).toMatchObject({
      max_tokens: 100,
      chat_template_kwargs: { enable_thinking: false },
    });
    expect(settle).toHaveBeenCalledWith({
      id: reservation.id,
      amount: 11,
      inputTokens: 700,
      outputTokens: 200,
    });
  });

  it("works out the cost from tokens, or keeps the estimate", async () => {
    run.mockResolvedValueOnce(answer("A", { neurons: undefined }));
    await askWorkersAi(env, defaultAiConfig(), request);
    expect(settle.mock.calls[0]![0].amount).toBeCloseTo(11.82, 2);
    run.mockResolvedValueOnce({ choices: [{ message: { content: "" } }] });
    expect(await askWorkersAi(env, defaultAiConfig(), request)).toEqual({
      ok: false,
      reason: "failed",
    });
    expect(settle.mock.calls[1]![0].amount).toBeNull();
  });

  it("never reaches the model past a limit", async () => {
    reserve.mockResolvedValue({ ok: false, reason: "user_limit" });
    expect(await askWorkersAi(env, defaultAiConfig(), request)).toEqual({
      ok: false,
      reason: "user_limit",
    });
    expect(run).not.toHaveBeenCalled();
  });

  it("stops for the day when Cloudflare's allowance is used up", async () => {
    run.mockRejectedValue(
      new Error("4006: you have used up your daily free allocation"),
    );
    expect(await askWorkersAi(env, defaultAiConfig(), request)).toEqual({
      ok: false,
      reason: "provider_exhausted",
    });
    expect(settle).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 0, providerExhausted: true }),
    );
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("moves to the next model when one is withdrawn", async () => {
    run
      .mockRejectedValueOnce(new Error("5007: No such model"))
      .mockResolvedValueOnce(answer("Done"));
    expect(await askWorkersAi(env, defaultAiConfig(), request)).toEqual({
      ok: true,
      text: "Done",
    });
    expect(run.mock.calls.map(([id]) => id)).toEqual(
      AI_MODELS.map((model) => model.id),
    );
    run.mockRejectedValue(new Error("5007: No such model"));
    expect(await askWorkersAi(env, defaultAiConfig(), request)).toEqual({
      ok: false,
      reason: "failed",
    });
  });

  it("does not retry other failures and survives a ledger error", async () => {
    run.mockRejectedValue("offline");
    settle.mockRejectedValue(new Error("ledger down"));
    expect(await askWorkersAi(env, defaultAiConfig(), request)).toEqual({
      ok: false,
      reason: "failed",
    });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("gives up on a slow model and charges the estimate", async () => {
    vi.useFakeTimers();
    run.mockReturnValue(new Promise(() => {}));
    const pending = askWorkersAi(env, defaultAiConfig(), request);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await pending).toEqual({ ok: false, reason: "timeout" });
    expect(run.mock.calls[0]![2].signal.aborted).toBe(true);
    expect(settle.mock.calls[0]![0].amount).toBeNull();
  });

  it("shows an answer that only quotes the data", async () => {
    run.mockResolvedValue(answer("- Google 有 1,834 次浏览。\n- 增长 7.8%。"));
    expect(await explainChart(env, "alice", table())).toEqual({
      status: "ok",
      findings: ["Google 有 1,834 次浏览。", "增长 7.8%。"],
    });
    expect(run.mock.calls[0]![1].messages[0].content).toContain(
      "Simplified Chinese",
    );
  });

  it("asks once more about invented numbers, then discards the answer", async () => {
    run.mockResolvedValueOnce(answer("- Google 有 9,999 次浏览。"));
    run.mockResolvedValueOnce(answer("- Google 有 1,834 次浏览。"));
    expect(await explainChart(env, "alice", table())).toMatchObject({
      status: "ok",
    });
    expect(run.mock.calls[1]![1].messages.at(-1).content).toContain("9999");

    run.mockResolvedValue(answer("- Google 有 9,999 次浏览。"));
    expect(await explainChart(env, "alice", table())).toEqual({
      status: "error",
      reason: "unreliable",
    });
    expect(run).toHaveBeenCalledTimes(4);
  });

  it("does not ask again after AI was turned off", async () => {
    // Turned off after the first attempt has read it.
    let reads = 0;
    vi.mocked(readConfig).mockImplementation(async (_env, key) =>
      key === SYSTEM_AI_CONFIG_KEY && reads++ > 0 ? { enabled: false } : null,
    );
    run.mockResolvedValue(answer("- Google 有 9,999 次浏览。"));
    expect(await explainChart(env, "alice", table())).toEqual({
      status: "error",
      reason: "disabled",
    });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("estimates digits and punctuation as full tokens", () => {
    const tokens = (content: string) =>
      estimateInputTokens([{ role: "user", content }]) - 16;
    expect(tokens("abc def")).toBe(3);
    expect(tokens('"1834",')).toBe(7);
    expect(tokens("你好")).toBe(2);
  });

  it("passes on why a request was refused", async () => {
    vi.mocked(readConfig).mockResolvedValue({ enabled: false });
    expect(await explainChart(env, "alice", table())).toEqual({
      status: "error",
      reason: "disabled",
    });
  });
});
