import { createElement } from "react";
import { describe, expect, it } from "vitest";

import { EMPTY_DASHBOARD_FILTER_DOCUMENT } from "@/lib/dashboard/filter-state";
import type { BrowserTrendData } from "@/lib/dashboard-api/client/edge";
import { getMessages } from "@/lib/i18n/messages";

import {
  type ChartExplainInput,
  ChartExplainInputSchema,
} from "./chart-explanation";
import {
  type ChartInputContext,
  placeholderRowKind,
  shareTrendInput,
  tableChartInput,
  trafficTrendInput,
} from "./chart-input";
import { demoChartFindings } from "./demo-findings";

const context: ChartInputContext = {
  locale: "en",
  title: "Browsers",
  window: { from: 0, to: 2 * 86_400_000, interval: "day", timeZone: "UTC" },
  filters: EMPTY_DASHBOARD_FILTER_DOCUMENT,
};
interface Row {
  key?: string;
  name: string;
  views: number;
  before: number;
}
const rows: Row[] = [
  { name: "Chrome", views: 1200, before: 1000 },
  { name: " ", views: 40, before: 0 },
];
const table = {
  tab: "browser",
  dimension: "Browser",
  rows,
  getRowLabel: (row: Row) => row.name,
  hasMore: false,
  unnamedLabel: "(no name)",
};
const valid = (input: ChartExplainInput | null) => {
  expect(ChartExplainInputSchema.safeParse(input).error).toBeUndefined();
  return input!;
};

describe("table charts", () => {
  it("sends the visible rows with their displayed text", () => {
    const input = valid(
      tableChartInput(context, {
        ...table,
        columns: [
          {
            key: "views",
            label: "Views",
            getValue: (row) => row.views,
            format: (value) =>
              createElement("span", null, value.toLocaleString("en")),
          },
          {
            key: "score",
            label: "Score",
            getValue: (row) => row.before,
            format: () => createElement("i"),
          },
        ],
      }),
    );
    expect(input.rows).toEqual([
      {
        label: "Chrome",
        values: [{ value: 1200 }, { value: 1000 }],
      },
      { label: "(no name)", values: [{ value: 40 }, { value: 0 }] },
    ]);
    expect(input.metrics).toEqual([
      { label: "Views", additive: true },
      { label: "Score", additive: false },
    ]);
    expect(input).toMatchObject({ truncated: false, filtered: false });
  });

  it("marks rows that only collect visits without a name", () => {
    const messages = getMessages("zh");
    const kindOf = (label: string) => placeholderRowKind(label, messages);
    expect(kindOf(messages.overview.direct)).toBe("direct");
    expect(kindOf(messages.common.unknown)).toBe("unknown");
    expect(kindOf(`${messages.common.unknown} (中国)`)).toBe("unknown");
    expect(kindOf(messages.browsers.otherLabel)).toBe("other");
    expect(kindOf("cn.bing.com")).toBeUndefined();
    // A campaign may be called "Unknown".
    expect(
      placeholderRowKind(messages.common.unknown, messages, "named"),
    ).toBeUndefined();
    expect(placeholderRowKind("其余 3 项", messages, "other")).toBe("other");
    const input = valid(
      tableChartInput(context, {
        ...table,
        columns: [
          { key: "views", label: "Views", getValue: (row) => row.views },
        ],
        getRowKind: (label) => (label === "(no name)" ? "unknown" : undefined),
      }),
    );
    expect(input.rows.map((row) => row.kind)).toEqual([undefined, "unknown"]);
    expect(demoChartFindings(input, messages)).toHaveLength(1);
    expect(
      demoChartFindings({ ...input, rows: input.rows.slice(1) }, messages),
    ).toEqual([]);
  });

  it("pairs the columns of a comparison table", () => {
    const compared = { ...context, comparisonWindow: context.window };
    const plain = tableChartInput(compared, {
      ...table,
      columns: [{ key: "views", label: "Views", getValue: (row) => row.views }],
    });
    expect(plain!.comparison).toBeUndefined();
    const input = valid(
      tableChartInput(compared, {
        ...table,
        columns: [
          { key: "reference", label: "Before", getValue: (row) => row.before },
          { key: "current", label: "Now", getValue: (row) => row.views },
          { key: "change", label: "Change", getValue: () => 200 },
        ],
      }),
    );
    expect(input.comparison).toEqual(input.period);
    expect(input.metrics.map((metric) => metric.label)).toEqual(["Now"]);
    expect(input.rows[0]!.values).toEqual([{ value: 1200, previous: 1000 }]);
  });

  it("keeps durations and scores as they are shown", () => {
    const input = valid(
      tableChartInput(context, {
        ...table,
        columns: [
          {
            key: "reference",
            label: "Before",
            getValue: (row) => row.before,
            format: (value) => `${value} ms`,
          },
          {
            key: "current",
            label: "Now",
            getValue: (row) => row.views,
            format: (value) => [`${value}`, " ms"],
          },
        ],
      }),
    );
    expect(input.rows[0]!.values).toEqual([
      {
        value: 1200,
        text: "1200 ms",
        previous: 1000,
        previousText: "1000 ms",
      },
    ]);
  });

  it("never mixes shown money with raw minor units", () => {
    const money = (value: number) =>
      (value / 100).toLocaleString("en", { minimumFractionDigits: 2 });
    const input = valid(
      tableChartInput(context, {
        ...table,
        columns: [
          {
            key: "reference",
            label: "Before",
            getValue: (row) => row.before,
            format: money,
          },
          {
            key: "current",
            label: "Now",
            getValue: (row) => row.views,
            format: money,
          },
        ],
      }),
    );
    expect(input.rows[0]!.values).toEqual([
      { value: 1200, text: "12.00", previous: 1000, previousText: "10.00" },
    ]);
  });

  it("does not turn an empty cell into zero", () => {
    const input = valid(
      tableChartInput(context, {
        ...table,
        columns: [
          {
            key: "reference",
            label: "Before",
            getValue: (row) => row.before,
            format: (value) => (value ? value : "—"),
          },
          {
            key: "current",
            label: "Now",
            getValue: (row) => (row.before ? Number.NaN : row.views),
          },
        ],
      }),
    );
    expect(input.rows.map((row) => row.values[0])).toEqual([
      { value: 0, text: "—" },
      { value: 40 },
    ]);
  });

  it("sends at most 20 rows and nothing for an empty table", () => {
    const columns = [
      { key: "views", label: "Views", getValue: (row: Row) => row.views },
    ];
    const many = Array.from({ length: 30 }, (_, index) => ({
      name: `${index}`.repeat(200),
      views: index,
      before: 0,
    }));
    const input = valid(
      tableChartInput(context, { ...table, columns, rows: many }),
    );
    expect(input.rows).toHaveLength(20);
    expect(input.truncated).toBe(true);
    expect(
      tableChartInput(context, { ...table, columns, rows: [] }),
    ).toBeNull();
    expect(tableChartInput(context, { ...table, columns: [] })).toBeNull();
  });
});

describe("trend charts", () => {
  const points = [
    { timestampMs: 0, views: 3, visitors: 2 },
    { timestampMs: 86_400_000, views: 9, visitors: 4 },
  ];
  const labels = { viewsLabel: "Views", visitorsLabel: "Visitors" };

  it("describes traffic and the previous total", () => {
    const input = valid(
      trafficTrendInput(
        { ...context, comparisonWindow: context.window },
        { points, previousViews: 20, ...labels },
      ),
    );
    expect(input.trend).toMatchObject({
      points: [
        { at: 0, values: [3, 2] },
        { at: 86_400_000, values: [9, 4] },
      ],
      previousTotals: [20, null],
    });
    expect(input.comparison).toEqual({ from: 0, to: 2 * 86_400_000 });
    expect(
      trafficTrendInput(context, {
        points: [{ timestampMs: 0, views: 0, visitors: 0 }],
        ...labels,
      }),
    ).toBeNull();
  });

  const share = (visitors: number): BrowserTrendData => ({
    ok: true,
    interval: "day",
    series: [
      { key: "chrome", label: "chrome", views: 0, visitors, sessions: 0 },
      {
        key: "other",
        label: "x",
        views: 0,
        visitors: 5,
        sessions: 0,
        isOther: true,
      },
    ],
    data: [
      {
        bucket: 0,
        timestampMs: 0,
        totalVisitors: visitors,
        visitorsBySeries: { chrome: visitors },
      },
    ],
  });

  it("compares named series but never the Other group", () => {
    const input = valid(
      shareTrendInput(context, {
        trendData: share(12),
        comparisonTrendData: share(10),
        visitorsLabel: "Visitors",
        otherLabel: "Other",
        unnamedLabel: "(no name)",
        visitorsAddUp: true,
        formatSeriesLabel: (series) => series.label.toUpperCase(),
      }),
    );
    expect(input.rows).toEqual([
      { label: "CHROME", values: [{ value: 12, previous: 10 }] },
      { label: "Other", kind: "other", values: [{ value: 5 }] },
    ]);
    expect(input.trend!.points[0]!.values).toEqual([12, 0]);
    expect(
      shareTrendInput(context, {
        trendData: { ...share(1), data: [] },
        visitorsLabel: "Visitors",
        otherLabel: "Other",
        unnamedLabel: "-",
        visitorsAddUp: true,
      }),
    ).toBeNull();
  });

  it("matches periods by name, and adds up visitors only when it can", () => {
    const campaigns = (first: string, second: string): BrowserTrendData => ({
      ...share(12),
      series: [
        { key: "campaign", label: first, views: 0, visitors: 9, sessions: 0 },
        {
          key: "campaign-2",
          label: second,
          views: 0,
          visitors: 4,
          sessions: 0,
        },
      ],
    });
    const input = valid(
      shareTrendInput(context, {
        trendData: campaigns("夏季", "冬季"),
        comparisonTrendData: campaigns("冬季", "春季"),
        visitorsLabel: "Visitors",
        otherLabel: "Other",
        unnamedLabel: "-",
        visitorsAddUp: false,
      }),
    );
    expect(input.rows).toEqual([
      { label: "夏季", values: [{ value: 9 }] },
      { label: "冬季", values: [{ value: 4, previous: 9 }] },
    ]);
    expect(input.metrics).toEqual([{ label: "Visitors", additive: false }]);
  });

  it("fills in the preset demo sentences", () => {
    const messages = getMessages("en");
    const input = valid(trafficTrendInput(context, { points, ...labels }));
    expect(demoChartFindings(input, messages)).toEqual([
      "Views peaked at 9 on Jan 2, 1970.",
    ]);
    const table = shareTrendInput(context, {
      trendData: share(12),
      visitorsLabel: "Visitors",
      otherLabel: "Other",
      unnamedLabel: "-",
      visitorsAddUp: true,
    })!;
    expect(demoChartFindings(table, messages)).toEqual([
      "chrome ranks first with Visitors: 12.",
      "chrome peaked at 12 on Jan 1, 1970.",
    ]);
  });
});
