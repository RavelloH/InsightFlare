/**
 * Canvas UI test dashboards and temporary development pages.
 * The temporary pages show states and options that the
 * "All card types" pages leave out: empty, error and unavailable cards,
 * comparison on every kind of card, the remaining option values, colour and
 * number-format overrides, and optional fields (a second value, targets read
 * from a field, several series, a colour field and three-level hierarchies).
 *
 * The UI test dashboards each showcase the appearance of one component.
 */
import { DASHBOARD_LIMITS } from "@/lib/custom-dashboards/contract/config";
import {
  type DashboardCardV2,
  type DashboardConfigV2,
  dashboardConfigV2Schema,
  serializeDashboardConfigV2,
} from "@/lib/custom-dashboards/contract/config-v2";
import {
  CARD_SIZE_SPANS,
  type CardSize,
} from "@/lib/custom-dashboards/contract/sizes";
import {
  type CanvasOptionKey,
  type CanvasPreset,
  compileCanvasVisualization,
  P3_PRESETS,
  type PresetId,
  presetOptionKeys,
  presetOptionValues,
  presetSupportsOption,
} from "@/lib/custom-dashboards/contract/visualization-v2";

import {
  canvasCard,
  canvasCount,
  canvasEventQuery,
  canvasFixedQuery,
  canvasNumeric,
  canvasProperty,
  canvasTime,
} from "./canvas-showcase-helpers";

type Preset = Extract<DashboardCardV2["visualization"], { mode: "preset" }>;

interface DevFixture {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly config: DashboardConfigV2;
}

const prefix = "00000000-0000-4000-8000-00000000c";
const DESCRIPTION =
  "Temporary development page. Remove canvas-dev-fixtures.ts to drop it.";
const UI_TEST_PREFIX = "UI 测试 · ";

export function isCanvasUiTestDashboard(name: string): boolean {
  return name.startsWith(UI_TEST_PREFIX);
}

/** No demo observation carries this event, so queries for it return no rows. */
const NO_EVENT = "custom:temp-dev-never-recorded";
/** The demo has no such site, so every read for it is refused. */
const MISSING_SITE = "demo-site-temp-dev-missing";
const durationField = {
  kind: "property",
  path: "/durationMs",
  valueType: "number",
} as const;
const durationEdges = [0, 100, 250, 500, 1000, 2000, 3500];

const model = canvasProperty("model", "/model", "string");
const source = {
  id: "source",
  field: { kind: "event", field: "source" },
} as const;
const count = canvasCount();
const byDimension = (dimension: typeof model | typeof source) =>
  canvasEventQuery({
    dimensions: [canvasTime(), dimension],
    interval: "day",
    measures: [count],
  });
const threeMeasures = canvasEventQuery({
  dimensions: [canvasTime()],
  interval: "day",
  measures: [
    count,
    { id: "models", operation: "count_distinct", field: model.field },
    { id: "sources", operation: "count_distinct", field: source.field },
  ],
});
const smallOnRight = ["models", "sources"].map((fieldId) => ({
  ref: { datasetId: "q", fieldId },
  style: { axis: "right" as const },
}));

function preset(card: DashboardCardV2): Preset {
  if (card.visualization.mode !== "preset")
    throw Error("Canvas dev fixture needs a preset card");
  return card.visualization;
}

function pick(cards: readonly DashboardCardV2[], id: string): DashboardCardV2 {
  const card = cards.find((entry) => entry.id === id);
  if (!card) throw Error("Unknown Canvas dev fixture card " + id);
  return card;
}

function variant(
  card: DashboardCardV2,
  id: string,
  title: string,
  options: Preset["options"] = {},
  overrides?: Preset["overrides"],
): DashboardCardV2 {
  const visual = preset(card);
  return {
    ...card,
    id,
    title,
    visualization: {
      ...visual,
      options: { ...visual.options, ...options },
      overrides: overrides ?? visual.overrides,
    },
  };
}

/** Same card reading an event that is never recorded, so it has no rows. */
function empty(card: DashboardCardV2, id: string): DashboardCardV2 {
  return {
    ...card,
    id,
    title: card.title + " / empty",
    queries: card.queries.map((query) =>
      query.kind === "explore" && "eventTargets" in query.definition
        ? {
            ...query,
            definition: { ...query.definition, eventTargets: [NO_EVENT] },
          }
        : query,
    ),
  };
}

/** Same card with its first binding pointing at a field no query returns. */
function broken(card: DashboardCardV2, id: string): DashboardCardV2 {
  const visual = preset(card);
  const [role, fields] = Object.entries(visual.bindings)[0] ?? [];
  if (!role || !fields?.[0]) throw Error("Canvas dev fixture needs bindings");
  return {
    ...card,
    id,
    title: card.title + " / error",
    visualization: {
      ...visual,
      bindings: {
        ...visual.bindings,
        [role]: [{ ...fields[0], fieldId: "missingField" }, ...fields.slice(1)],
      },
    },
  };
}

/** Same card reading a site the demo does not have: "unavailable". */
function unavailable(card: DashboardCardV2, id: string): DashboardCardV2 {
  return {
    ...card,
    id,
    title: card.title + " / unavailable",
    queries: card.queries.map((query) =>
      query.source.type === "site"
        ? { ...query, source: { type: "site", siteId: MISSING_SITE } }
        : query,
    ),
  };
}

/** Explicit style overrides, one entry per field of dataset "q". */
function styled(
  styles: Readonly<
    Record<string, NonNullable<Preset["overrides"]>[number]["style"]>
  >,
  datasetId = "q",
): Preset["overrides"] {
  return Object.entries(styles).map(([fieldId, style]) => ({
    ref: { datasetId, fieldId },
    style,
  }));
}

/** A duration statistic split by event source. */
function durationStatistic(operation: "histogram" | "density") {
  return canvasEventQuery({
    dimensions: [source],
    measures: [],
    statistics: [
      { id: "stat", field: durationField, operation, edges: durationEdges },
    ],
  });
}

function series(
  presetId: "line" | "area" | "time-bar",
  id: string,
  title: string,
  dimension: typeof model | typeof source,
  options: Preset["options"] = {},
): DashboardCardV2 {
  return {
    ...canvasCard(
      presetId,
      title,
      [byDimension(dimension)],
      { time: ["time"], value: ["count"], series: [dimension.id] },
      { options },
    ),
    id,
  };
}

/** Several value fields on one time axis: each gets its own comparison line. */
function measures(
  presetId: "line" | "area" | "time-bar",
  id: string,
  title: string,
  fields: readonly string[],
  options: Preset["options"] = {},
  overrides: Preset["overrides"] = [],
): DashboardCardV2 {
  return {
    ...canvasCard(
      presetId,
      title,
      [threeMeasures],
      { time: ["time"], value: fields },
      { options, overrides },
    ),
    id,
  };
}

function page(
  id: string,
  name: string,
  layout: readonly (readonly [DashboardCardV2, CardSize])[],
  comparison: "off" | "previous" = "off",
  dashboardId = prefix + id,
): DevFixture {
  return {
    id: dashboardId,
    name,
    description: DESCRIPTION,
    config: dashboardConfigV2Schema.parse({
      version: 2,
      defaults: { range: { preset: "7d" }, comparison: { mode: comparison } },
      cards: layout.map(([card]) => card),
      layout: {
        baseColumns: 6,
        items: layout.map(([card, size]) => ({ cardId: card.id, size })),
      },
    }),
  };
}

function metricFixture(base: DashboardCardV2): DevFixture {
  const withComparison = (
    card: DashboardCardV2,
    comparison: "off" | "previous",
  ): DashboardCardV2 => ({
    ...card,
    queries: card.queries.map((query) => ({
      ...query,
      context: { ...query.context, comparison },
    })),
  });
  const withoutComparison = withComparison(base, "off");
  const history = canvasEventQuery(
    { dimensions: [canvasTime()], interval: "day", measures: [count] },
    { id: "history" },
  );
  const withHistory = {
    ...base,
    queries: [...base.queries, history],
    visualization: {
      ...preset(base),
      bindings: {
        ...preset(base).bindings,
        trend: [{ datasetId: "history", fieldId: "count" }],
      },
    },
  };
  const trend = (mode: "area" | "sparkline" | "off", title: string) =>
    variant(
      withComparison(withHistory, mode === "sparkline" ? "off" : "previous"),
      "metric_trend_" + mode,
      title,
      { trend: mode },
    );
  const latency = canvasNumeric("latency", "avg", "/durationMs");
  const tokens = canvasNumeric("tokens", "sum", "/tokens");
  const totals = canvasEventQuery(
    { measures: [count, latency, tokens] },
    { context: { comparison: "off" } },
  );
  const formatted = (
    id: string,
    title: string,
    field: string,
    style: NonNullable<Preset["overrides"]>[number]["style"],
    query = totals,
  ) => ({
    ...canvasCard(
      "metric",
      title,
      [query],
      { value: [field] },
      {
        overrides: styled({ [field]: style }),
      },
    ),
    id: "metric_format_" + id,
  });
  const threshold = (
    role: "good" | "warn" | "bad",
    title: string,
    card = withoutComparison,
  ) =>
    variant(card, card.id + "_threshold_" + role, title, {
      threshold: [
        {
          value: 0,
          color: { kind: "semanticRole", role: `threshold-${role}` },
        },
      ],
    });
  const reference = canvasEventQuery(
    { measures: [canvasNumeric("minimum", "min", "/durationMs"), latency] },
    { id: "baseline", context: { comparison: "off" } },
  );
  const compared = (
    polarity: "positive-up" | "negative-up" | "neutral",
    title: string,
  ) => ({
    ...canvasCard(
      "metric",
      title,
      [totals, reference],
      { value: ["latency"], compare: [["baseline", "minimum"]] },
      { overrides: styled({ latency: { polarity } }) },
    ),
    id: "metric_compare_" + polarity,
  });
  const noRows = canvasCard(
    "metric",
    "无数据",
    [
      canvasEventQuery(
        { dimensions: [canvasTime()], interval: "day", measures: [count] },
        { context: { comparison: "off" } },
      ),
    ],
    { value: ["count"] },
  );
  const percent = canvasFixedQuery("traffic.bounce-rate", "scalar");
  const duration = canvasFixedQuery("traffic.avg-duration", "scalar");
  const realtime = {
    ...canvasCard(
      "metric",
      "实时在线访客",
      [canvasFixedQuery("realtime.active-visitors", "scalar")],
      { value: ["value"] },
    ),
    id: "metric_realtime",
  };
  const zeroReference = canvasEventQuery(
    { eventTargets: [NO_EVENT], measures: [count] },
    { id: "baseline", context: { comparison: "off" } },
  );
  const previousPeriod = withComparison(base, "previous");
  const previousTrend = withComparison(withHistory, "previous");
  const lowerIsBetter = compared("negative-up", "绑定对比字段 · 越低越好");
  const warning = threshold("warn", "阈值 · 警告");
  const compareZero = {
    ...canvasCard("metric", "基准为零", [totals, zeroReference], {
      value: ["count"],
      compare: [["baseline", "count"]],
    }),
    id: "metric_compare_zero",
  };
  const compareFlat = {
    ...canvasCard("metric", "对比持平", [totals, reference], {
      value: ["latency"],
      compare: [["baseline", "latency"]],
    }),
    id: "metric_compare_flat",
  };
  const singleBucket = canvasEventQuery(
    {
      dimensions: [canvasTime()],
      interval: "day",
      measures: [latency],
    },
    {
      id: "history",
      context: { range: { preset: "today" }, comparison: "off" },
    },
  );

  const dashboard = page("306", UI_TEST_PREFIX + "指标卡", [
    [trend("area", "面积趋势与上期 · 2×2"), "bigCube"],
    [trend("sparkline", "迷你趋势 · 2×2"), "bigCube"],
    [trend("off", "关闭趋势 · 改用对比条"), "bigCube"],
    [variant(withoutComparison, "metric_default", "默认 · 1×1"), "cube"],
    [variant(withHistory, "metric_trend_default", "默认趋势"), "cube"],
    [formatted("auto", "自动格式", "tokens", { format: "auto" }), "cube"],
    [formatted("compact", "缩写数字", "tokens", { format: "compact" }), "cube"],
    [formatted("full", "完整数字", "tokens", { format: "full" }), "cube"],
    [formatted("integer", "整数", "latency", { format: "integer" }), "cube"],
    [variant(previousPeriod, "metric_previous_cube", "上期对比 · 1×1"), "cube"],
    [
      variant(lowerIsBetter, "metric_field_compare_cube", "字段对比 · 1×1"),
      "cube",
    ],
    [
      variant(previousTrend, "metric_trend_compare_cube", "趋势与上期 · 1×1"),
      "cube",
    ],
    [
      variant(compareZero, "metric_compare_zero_cube", "基准为零 · 1×1"),
      "cube",
    ],
    [
      variant(compareFlat, "metric_compare_flat_cube", "对比持平 · 1×1"),
      "cube",
    ],
    [
      variant(
        withComparison(warning, "previous"),
        "metric_threshold_compare_cube",
        "阈值与上期 · 1×1",
      ),
      "cube",
    ],
    [variant(withoutComparison, "metric_wide", "默认 · 2×1"), "fat"],
    [variant(previousPeriod, "metric_previous", "与上一周期对比"), "fat"],
    [variant(withoutComparison, "metric_large", "默认 · 2×2"), "bigCube"],
    [
      variant(lowerIsBetter, "metric_field_compare_bigCube", "字段对比 · 2×2"),
      "bigCube",
    ],
    [variant(withHistory, "metric_trend_fat", "面积趋势 · 2×1"), "fat"],
    [
      variant(previousTrend, "metric_trend_compare_fat", "趋势与上期 · 2×1"),
      "fat",
    ],
    [
      variant(
        empty(withoutComparison, "metric_zero"),
        "metric_zero",
        "零值 · 查询无匹配",
      ),
      "fat",
    ],
    [threshold("good", "阈值 · 良好"), "fat"],
    [warning, "fat"],
    [threshold("bad", "阈值 · 不佳"), "fat"],
    [
      variant(withHistory, "metric_threshold_bands", "趋势与自定义阈值颜色", {
        threshold: [
          {
            value: 0,
            color: { kind: "approvedThemeToken", token: "chart-2" },
          },
          {
            value: 1000,
            color: { kind: "approvedThemeToken", token: "chart-4" },
          },
        ],
      }),
      "fat",
    ],
    [
      formatted("decimal", "小数 · 两位", "latency", {
        format: "decimal",
        decimals: 2,
      }),
      "fat",
    ],
    [
      formatted(
        "duration",
        "时长 · 自定义单位和标签",
        "value",
        {
          format: "duration",
          decimals: 2,
          displayUnit: "s",
          label: "平均耗时",
        },
        duration,
      ),
      "fat",
    ],
    [compared("positive-up", "绑定对比字段 · 越高越好"), "fat"],
    [lowerIsBetter, "fat"],
    [compared("neutral", "绑定对比字段 · 中性"), "fat"],
    [
      formatted(
        "percent",
        "百分比 · 跳出率",
        "value",
        { format: "percent", decimals: 1 },
        percent,
      ),
      "fat",
    ],
    [
      {
        ...canvasCard("metric", "对比下降", [totals, reference], {
          value: [["baseline", "minimum"]],
          compare: ["latency"],
        }),
        id: "metric_compare_decline",
      },
      "fat",
    ],
    [compareZero, "fat"],
    [
      {
        ...canvasCard(
          "metric",
          "只有一个趋势点",
          [totals, singleBucket],
          {
            value: ["latency"],
            trend: [["history", "latency"]],
          },
          { options: { trend: "sparkline" } },
        ),
        id: "metric_single_point",
      },
      "fat",
    ],
    [compareFlat, "fat"],
    [
      formatted(
        "missing",
        "空值 · 平均耗时",
        "latency",
        {},
        canvasEventQuery(
          { eventTargets: [NO_EVENT], measures: [latency] },
          { context: { comparison: "off" } },
        ),
      ),
      "fat",
    ],
    [{ ...empty(noRows, "metric_empty"), title: noRows.title }, "fat"],
    [
      {
        ...broken(withoutComparison, "metric_binding_error"),
        title: "配置错误",
      },
      "fat",
    ],
    [
      {
        ...unavailable(withoutComparison, "metric_source_unavailable"),
        title: "数据来源不可用",
      },
      "fat",
    ],
    [
      variant(realtime, "metric_realtime_bigCube", "实时在线访客 · 2×2"),
      "bigCube",
    ],
    [variant(realtime, "metric_realtime_fat", "实时在线访客 · 2×1"), "fat"],
    [variant(realtime, "metric_realtime_cube", "实时在线访客 · 1×1"), "cube"],
    [threshold("good", "实时阈值 · 良好", realtime), "cube"],
    [threshold("warn", "实时阈值 · 警告", realtime), "fat"],
    [threshold("bad", "实时阈值 · 不佳", realtime), "fat"],
  ]);
  return {
    ...dashboard,
    description: "用于检查指标卡在各种尺寸、显示设置和数据状态下的外观。",
  };
}

function metricListFixture(): DevFixture {
  const query = canvasEventQuery({
    measures: [
      count,
      canvasNumeric("averageDuration", "avg", "/durationMs"),
      canvasNumeric("totalTokens", "sum", "/tokens"),
      { id: "models", operation: "count_distinct", field: model.field },
      { id: "sources", operation: "count_distinct", field: source.field },
    ],
  });
  const longestDuration = canvasEventQuery(
    {
      measures: [canvasNumeric("longestDuration", "max", "/durationMs")],
    },
    { id: "longest" },
  );
  const valueLabels = [
    ...styled({
      count: { label: "事件总数" },
      averageDuration: { label: "平均耗时", format: "duration" },
      totalTokens: { label: "Token 总量" },
      models: { label: "涉及模型" },
      sources: { label: "数据来源" },
    }),
    ...styled(
      { longestDuration: { label: "最长耗时", format: "duration" } },
      "longest",
    ),
  ];
  const listCard = (
    id: string,
    title: string,
    fields: readonly (string | readonly [string, string])[],
    overrides: Preset["overrides"] = valueLabels,
  ): DashboardCardV2 => ({
    ...canvasCard(
      "metric-list",
      title,
      [query, longestDuration],
      { values: fields },
      { overrides },
    ),
    id,
  });
  const formats = styled({
    count: { label: "完整数字", format: "full" },
    totalTokens: { label: "紧凑数字", format: "compact" },
    averageDuration: {
      label: "两位小数",
      format: "decimal",
      decimals: 2,
    },
  });
  const longLabels = styled({
    count: { label: "所选时间范围内记录的全部事件数量" },
    averageDuration: {
      label: "每次模型运行的平均响应耗时",
      format: "duration",
    },
    totalTokens: { label: "所有模型运行累计生成的 Token 数量" },
  });
  const lowerIsBetter = styled({
    averageDuration: { label: "平均耗时 · 越低越好", polarity: "negative-up" },
  });
  const sixValues = [
    "count",
    "averageDuration",
    "totalTokens",
    "models",
    "sources",
    ["longest", "longestDuration"] as const,
  ];
  const dashboard = page(
    "307",
    UI_TEST_PREFIX + "指标列表",
    [
      [listCard("metric-list_six_bigCube", "六项 · 2×2", sixValues), "bigCube"],
      [
        listCard("metric-list_three_tall", "三项 · 纵排", [
          "count",
          "averageDuration",
          "totalTokens",
        ]),
        "tall",
      ],
      [
        listCard("metric-list_four", "四项 · 纵排", sixValues.slice(0, 4)),
        "tall",
      ],
      [listCard("metric-list_six_tall", "六项 · 纵排", sixValues), "tall"],
      [
        listCard("metric-list_duration", "时长格式与整数", [
          "averageDuration",
          "models",
          ["longest", "longestDuration"],
        ]),
        "tall",
      ],
      [listCard("metric-list_one", "单项 · 横排", ["count"]), "fat"],
      [
        listCard("metric-list_two", "双项 · 横排", [
          "count",
          "averageDuration",
        ]),
        "fat",
      ],
      [
        listCard("metric-list_three_fat", "三项 · 横排", [
          "count",
          "averageDuration",
          "totalTokens",
        ]),
        "fat",
      ],
      [
        listCard(
          "metric-list_formats",
          "完整数字、紧凑数字和小数",
          ["count", "totalTokens", "averageDuration"],
          formats,
        ),
        "fat",
      ],
      [
        listCard(
          "metric-list_long_labels",
          "长标签截断",
          ["count", "averageDuration", "totalTokens"],
          longLabels,
        ),
        "fat",
      ],
      [
        listCard(
          "metric-list_lower_is_better",
          "越低越好的对比状态",
          ["averageDuration", "count", "totalTokens"],
          lowerIsBetter,
        ),
        "fat",
      ],
      [
        {
          ...empty(
            listCard("metric-list_empty", "无数据", [
              "count",
              "averageDuration",
            ]),
            "metric-list_empty",
          ),
          title: "无数据",
        },
        "fat",
      ],
      [
        {
          ...broken(
            listCard("metric-list_binding_error", "配置错误", [
              "count",
              "averageDuration",
            ]),
            "metric-list_binding_error",
          ),
          title: "配置错误",
        },
        "fat",
      ],
      [
        {
          ...unavailable(
            listCard("metric-list_source_unavailable", "数据来源不可用", [
              "count",
              "averageDuration",
            ]),
            "metric-list_source_unavailable",
          ),
          title: "数据来源不可用",
        },
        "fat",
      ],
    ],
    "previous",
  );
  return {
    ...dashboard,
    description:
      "用于检查指标列表在不同尺寸、条目数量、数值格式、对比和数据状态下的外观。",
  };
}

function gaugeFixture(base: DashboardCardV2): DevFixture {
  const latency = canvasNumeric("averageDuration", "avg", "/durationMs");
  const latencyQuery = canvasEventQuery({ measures: [latency] });
  const durationStyle = styled({
    averageDuration: { label: "平均耗时", format: "duration" },
  });
  const gauge = (
    id: string,
    title: string,
    options: Preset["options"],
    query: DashboardCardV2["queries"][number] = latencyQuery,
    value: string | readonly [string, string] = "averageDuration",
    overrides: Preset["overrides"] = durationStyle,
  ): DashboardCardV2 => ({
    ...canvasCard(
      "gauge",
      title,
      [query],
      { value: [value] },
      { options, overrides },
    ),
    id,
  });
  const compared = {
    ...base,
    id: "gauge_previous",
    title: "与上期对比",
    queries: base.queries.map((query) => ({
      ...query,
      context: { ...query.context, comparison: "previous" as const },
    })),
  };
  const percent = canvasFixedQuery("traffic.bounce-rate", "scalar");
  const score = canvasNumeric("score", "avg", "/scoreDelta");
  const scoreQuery = canvasEventQuery({ measures: [score] });
  const today = canvasEventQuery(
    { measures: [latency] },
    { id: "today", context: { range: { preset: "today" }, comparison: "off" } },
  );
  const yesterday = canvasEventQuery(
    { measures: [latency] },
    {
      id: "yesterday",
      context: { range: { preset: "yesterday" }, comparison: "off" },
    },
  );
  const targetField: DashboardCardV2 = {
    ...canvasCard(
      "gauge",
      "目标绑定到字段 · 昨日均值",
      [today, yesterday],
      {
        value: [["today", "averageDuration"]],
        target: [["yesterday", "averageDuration"]],
      },
      {
        options: { range: { min: 0, max: 1500 } },
        overrides: styled(
          { averageDuration: { label: "今日均耗时", format: "duration" } },
          "today",
        ),
      },
    ),
    id: "gauge_target_field",
  };
  const thresholds: NonNullable<Preset["options"]["threshold"]> = [
    {
      value: 400,
      color: { kind: "semanticRole", role: "threshold-good" },
    },
    {
      value: 650,
      color: { kind: "semanticRole", role: "threshold-warn" },
    },
    {
      value: 1200,
      color: { kind: "semanticRole", role: "threshold-bad" },
    },
  ];
  const withPrevious = {
    ...base,
    id: "gauge_thresholds_previous",
    title: "多级阈值和上期对比",
    queries: base.queries.map((query) => ({
      ...query,
      context: { ...query.context, comparison: "previous" as const },
    })),
    visualization: {
      ...preset(base),
      options: { ...preset(base).options, threshold: thresholds },
    },
  };
  const emptyCard = {
    ...empty(base, "gauge_empty"),
    title: "无数据",
  };
  const brokenCard = {
    ...broken(base, "gauge_binding_error"),
    title: "配置错误",
  };
  const unavailableCard = {
    ...unavailable(base, "gauge_source_unavailable"),
    title: "数据来源不可用",
  };
  const dashboard = page("308", UI_TEST_PREFIX + "仪表图", [
    [withPrevious, "bigCube"],
    [targetField, "bigCube"],
    [
      gauge("gauge_range_only", "仅量程 · 无目标", {
        range: { min: 0, max: 1500 },
      }),
      "cube",
    ],
    [
      gauge(
        "gauge_negative_range",
        "负数范围和零目标",
        { range: { min: -50, max: 50 }, target: 0 },
        scoreQuery,
        "score",
        styled({
          score: { label: "平均分差", format: "decimal", decimals: 1 },
        }),
      ),
      "cube",
    ],
    [
      gauge("gauge_below_range", "低于量程下限", {
        range: { min: 1000, max: 2000 },
        target: 1500,
      }),
      "cube",
    ],
    [
      gauge("gauge_above_range", "超过量程上限", {
        range: { min: 0, max: 100 },
        target: 75,
      }),
      "cube",
    ],
    [variant(compared, "gauge_compare_big_cube", "对比上期 · 2×2"), "bigCube"],
    [
      gauge(
        "gauge_percent",
        "百分比 · 跳出率",
        { range: { min: 0, max: 1 } },
        percent,
        "value",
        styled({ value: { label: "跳出率", format: "percent", decimals: 1 } }),
      ),
      "cube",
    ],
    [
      variant(base, "gauge_single_threshold", "单级阈值 · 警告", {
        threshold: [
          {
            value: 600,
            color: { kind: "semanticRole", role: "threshold-warn" },
          },
        ],
      }),
      "cube",
    ],
    [emptyCard, "cube"],
    [brokenCard, "cube"],
    [unavailableCard, "cube"],
    [variant(base, "gauge_default_cube", "默认 · 1×1"), "cube"],
    [
      variant(base, "gauge_threshold_cube", "阈值 · 1×1", {
        threshold: [
          {
            value: 600,
            color: { kind: "semanticRole", role: "threshold-bad" },
          },
        ],
      }),
      "cube",
    ],
    [
      variant(base, "gauge_multi_threshold_cube", "多级阈值 · 1×1", {
        threshold: thresholds,
      }),
      "cube",
    ],
  ]);
  return {
    ...dashboard,
    description:
      "用于检查仪表图在不同尺寸、量程、目标、阈值、对比和数据状态下的外观。",
  };
}

const UI_CHART_NAMES = {
  metric: "指标卡",
  "metric-list": "指标列表",
  gauge: "仪表图",
  bullet: "子弹图",
  progress: "进度",
  line: "折线图",
  area: "面积图",
  "time-bar": "时序柱状图",
  combo: "组合图",
  "range-band": "区间带",
  bump: "排名趋势",
  "category-bar": "分类柱状图",
  dumbbell: "哑铃图",
  lollipop: "棒棒糖图",
  "diverging-bar": "发散条形图",
  "range-bar": "区间柱",
  waterfall: "瀑布图",
  pareto: "帕累托图",
  radar: "雷达图",
  pie: "饼图",
  donut: "环形图",
  "ratio-bar": "比例条",
  waffle: "华夫图",
  treemap: "矩形树图",
  sunburst: "旭日图",
  icicle: "冰柱图",
  mosaic: "马赛克图",
  histogram: "直方图",
  "box-plot": "箱线图",
  cdf: "累积分布",
  density: "密度",
  "histogram-2d": "二维直方图",
  scatter: "散点图",
  bubble: "气泡图",
  heatmap: "热力图",
  "bubble-matrix": "气泡矩阵",
  "calendar-heatmap": "日历热力图",
  "geo-map": "地图",
  funnel: "漏斗",
  retention: "留存",
  table: "表格",
  "pivot-table": "透视表",
  text: "文本",
  step: "阶梯图",
  streamgraph: "流图",
  slope: "斜率图",
  violin: "小提琴图",
} satisfies Record<PresetId, string>;

const UI_OPTION_NAMES: Partial<Record<CanvasOptionKey, string>> = {
  orientation: "方向",
  stack: "堆叠",
  labels: "数值标签",
  legend: "图例",
  range: "量程",
  target: "目标",
  trend: "趋势",
  zeroBaseline: "零基线",
  interpolation: "插值",
  displayLimit: "显示条数",
  shading: "底纹",
  waffleCells: "格子数",
  threshold: "阈值",
};

type UiLayout = [DashboardCardV2, CardSize][];

function withComparison(
  card: DashboardCardV2,
  mode: "off" | "previous",
): DashboardCardV2 {
  return {
    ...card,
    queries: card.queries.map((query) => ({
      ...query,
      context: { ...query.context, comparison: mode },
    })),
  };
}

const optionSamples = {
  orientation: ["horizontal", "vertical"],
  trend: ["off", "area", "sparkline"],
  labels: ["auto", "always", "never"],
  legend: ["auto", "show", "hide"],
  zeroBaseline: [false, true],
  interpolation: ["linear", "step", "monotone"],
  displayLimit: [undefined, 3, 10],
  shading: ["show", "hide"],
  waffleCells: [undefined, 10, 50, 100],
  text: [
    "",
    "一行说明。",
    "第一行说明。\n\n第二段包含一段较长的说明文字。".repeat(6),
  ],
} satisfies Partial<{
  [K in CanvasOptionKey]: readonly Preset["options"][K][];
}>;

/** Charts whose automatic setting shows no value labels. */
const UI_LABELS_OFF: readonly string[] = [
  "line",
  "area",
  "step",
  "time-bar",
  "combo",
  "category-bar",
];
/** Charts whose automatic setting already shows the series legend. */
const UI_LEGEND_ON: readonly string[] = [
  ...UI_LABELS_OFF,
  "range-band",
  "bump",
  "streamgraph",
];
/** Charts whose sampled counts start at zero with or without the baseline. */
const UI_ZERO_BASED: readonly string[] = [
  "line",
  "area",
  "step",
  "time-bar",
  "range-band",
];

/**
 * A value that draws the same as leaving the option unset on the sample data,
 * so a card for it would only repeat another.
 */
function uiRepeatsDefault(
  id: string,
  key: CanvasOptionKey,
  value: unknown,
): boolean {
  switch (key) {
    case "labels":
      return value === "never" && UI_LABELS_OFF.includes(id);
    case "legend":
      return value === "show" && UI_LEGEND_ON.includes(id);
    case "stack":
      return value === "none" && (id === "category-bar" || id === "time-bar");
    case "zeroBaseline":
      return value === true && UI_ZERO_BASED.includes(id);
    case "trend":
      return value === "sparkline";
    case "shading":
      return value === "show";
    case "displayLimit":
      return value === 10;
    case "waffleCells":
      return value === 100;
    default:
      return false;
  }
}

/** A card's picture: options written out at their default do not change it. */
function uiCardKey(card: DashboardCardV2): string {
  const visual = preset(card);
  const { target, range } = visual.options;
  const options = Object.fromEntries(
    Object.entries(visual.options).filter(
      ([key, value]) =>
        value !== "auto" &&
        !(key === "waffleCells" && value === 100) &&
        !(key === "interpolation" && value === "linear") &&
        !(key === "zeroBaseline" && value === false) &&
        !(key === "range" && range?.min === 0 && range.max === target),
    ),
  );
  // Fitted to counts from zero, a sparkline and an area look alike.
  if (options.trend === "sparkline") options.trend = "area";
  return JSON.stringify([
    card.queries,
    card.transforms,
    { ...visual, options },
  ]);
}

function uiOptionMatrix(
  chart: CanvasPreset,
  sample: DashboardCardV2,
): { options: Preset["options"]; labels: string[] }[] {
  const base = preset(sample).options;
  const target = base.target ?? 750;
  const samples: Partial<{
    [K in CanvasOptionKey]: readonly Preset["options"][K][];
  }> = {
    ...optionSamples,
    range: [
      base.range,
      { min: 0, max: target * 2 },
      { min: 0, max: target / 2 },
    ],
    target: [undefined, target, target * 2],
    threshold: [
      undefined,
      [
        {
          value: target / 10,
          color: { kind: "semanticRole", role: "threshold-warn" },
        },
      ],
      [
        { value: 0, color: { kind: "semanticRole", role: "threshold-good" } },
        {
          value: target / 2,
          color: { kind: "semanticRole", role: "threshold-warn" },
        },
        {
          value: target,
          color: { kind: "semanticRole", role: "threshold-bad" },
        },
      ],
    ],
  };
  let combinations: ReturnType<typeof uiOptionMatrix> = [
    { options: base, labels: [] },
  ];
  for (const key of presetOptionKeys(chart)) {
    const values = presetOptionValues(chart, key) ?? samples[key];
    if (!values) throw Error("Missing Canvas UI samples for option " + key);
    const unique = new Map(
      values
        .filter(
          (value) =>
            (value === undefined || presetSupportsOption(chart, key, value)) &&
            !uiRepeatsDefault(chart.id, key, value),
        )
        .map((value) => [JSON.stringify(value), value]),
    );
    combinations = combinations.flatMap(({ options, labels }) =>
      [...unique.values()].map((value) => ({
        options: { ...options, [key]: value },
        labels: [
          ...labels,
          typeof value === "string" && key === "text"
            ? value.length > 30
              ? "多段文字"
              : value
                ? "单行文字"
                : "空白文字"
            : `${UI_OPTION_NAMES[key] ?? key} ${Array.isArray(value) ? value.length : typeof value === "object" && "min" in value ? `${value.min}–${value.max}` : (value ?? "默认")}`,
        ],
      })),
    );
  }
  return combinations;
}

const UI_SIZE_NAMES: Record<CardSize, string> = {
  cube: "1×1",
  fat: "2×1",
  tall: "1×2",
  bigCube: "2×2",
};

function uiDataStates(base: DashboardCardV2): DashboardCardV2[] {
  if (!base.queries.length) return [];
  return [
    { ...base, id: "ui-empty", title: "无数据" },
    { ...broken(base, "ui-binding"), title: "配置错误" },
    { ...unavailable(base, "ui-source"), title: "数据来源不可用" },
  ];
}

/**
 * One mark per category: the query still splits its rows by this field, so
 * the chart cannot draw them once the field is left out.
 */
const UI_SPLIT_ROLES: Readonly<Record<string, string>> = {
  "category-bar": "series",
  violin: "group",
};

function uiOptionalBindings(chart: CanvasPreset, card: DashboardCardV2) {
  const visual = preset(card);
  const optional = Object.keys(visual.bindings).filter(
    (role) =>
      role !== UI_SPLIT_ROLES[chart.id] &&
      chart.roles[role]?.min === 0 &&
      visual.bindings[role]?.length,
  );
  const omissions = optional.reduce<string[][]>(
    (sets, role) => [...sets, ...sets.map((set) => [...set, role])],
    [[]],
  );
  return omissions.slice(1).map((omitted) => ({
    ...card,
    title: `省略可选字段 · ${omitted.join(" / ")}`,
    visualization: {
      ...visual,
      bindings: Object.fromEntries(
        Object.entries(visual.bindings).filter(
          ([role]) => !omitted.includes(role),
        ),
      ),
    },
  }));
}

/** Several changes per day. The demo numbers only stand in for money. */
function groupedWaterfalls(): DashboardCardV2[] {
  const query = canvasEventQuery({
    dimensions: [canvasTime()],
    interval: "day",
    measures: [
      canvasNumeric("income", "sum", "/tokens"),
      canvasNumeric("refunds", "sum", "/durationMs"),
      canvasNumeric("fees", "max", "/tokens"),
    ],
  });
  const styles = {
    income: { label: "收入" },
    refunds: { label: "退款", subtract: true },
    fees: { label: "手续费", subtract: true },
  } as const;
  const groups: (keyof typeof styles)[][] = [
    ["income", "refunds"],
    ["income", "refunds", "fees"],
  ];
  const byDay = (id: "income" | "refunds", path: string) =>
    canvasEventQuery(
      {
        dimensions: [canvasTime()],
        interval: "day",
        measures: [canvasNumeric(id, "sum", path)],
      },
      { id },
    );
  const aligned: DashboardCardV2 = {
    ...canvasCard(
      "waterfall",
      "两个来源 · 对齐",
      [byDay("income", "/tokens"), byDay("refunds", "/durationMs")],
      {
        order: [["joined", "time"]],
        delta: [
          ["joined", "income"],
          ["joined", "refunds"],
        ],
      },
      {
        transforms: [
          {
            id: "joined",
            kind: "align",
            inputs: ["income", "refunds"],
            params: {
              mode: "full",
              keys: [{ left: "time", right: "time" }],
              matchAbsent: "never",
              broadcast: "none",
              rightFields: [{ fieldId: "refunds", as: "refunds" }],
            },
          },
        ],
        overrides: (["income", "refunds"] as const).map((fieldId) => ({
          ref: { datasetId: "joined", fieldId },
          style: styles[fieldId],
        })),
      },
    ),
    id: "waterfall_aligned",
  };
  const cards = [
    aligned,
    ...groups.map((delta): DashboardCardV2 => ({
      ...canvasCard(
        "waterfall",
        `分组 · ${delta.length} 项`,
        [query],
        { order: ["time"], delta },
        {
          overrides: delta.map((fieldId) => ({
            ref: { datasetId: "q", fieldId },
            style: styles[fieldId],
          })),
        },
      ),
      id: `waterfall_grouped_${delta.length}`,
    })),
  ];
  return cards.flatMap((card) => {
    return [
      card,
      {
        ...withComparison(card, "previous"),
        id: `${card.id}_previous`,
        title: `上期 · ${card.title}`,
      },
    ];
  });
}

export function canvasUiTestFixtures(
  cards: readonly DashboardCardV2[],
  variants: readonly DashboardCardV2[],
  development: readonly DevFixture[],
): DevFixture[] {
  const completed = [
    metricFixture(pick(cards, "metric")),
    metricListFixture(),
    gaugeFixture(pick(cards, "gauge")),
  ];
  const examples = [
    ...variants,
    ...development
      .slice(1)
      .flatMap(({ config }) =>
        config.cards.map((card) =>
          config.defaults.comparison?.mode === "previous"
            ? withComparison(card, "previous")
            : card,
        ),
      ),
  ];
  const byChart = P3_PRESETS.flatMap((chart, chartIndex) => {
    const hasHandwrittenPage = ["metric", "metric-list", "gauge"].includes(
      chart.id,
    );
    const base = withComparison(pick(cards, chart.id), "off");
    const cases = examples.filter((card) => preset(card).presetId === chart.id);
    if (chart.id === "step") {
      const line = variants.find((card) => card.id === "line_series");
      if (line)
        cases.unshift({
          ...line,
          visualization: { ...preset(line), presetId: "step" },
        });
    }
    if (chart.id === "waterfall") cases.push(...groupedWaterfalls());
    // Legends and stacks need a series to make their options visible.
    const seriesExample = cases.find(
      (card) => preset(card).bindings.series?.length,
    );
    const trendExample = cases.find(
      (card) => preset(card).bindings.trend?.length,
    );
    const sample = seriesExample ?? trendExample ?? base;
    const matrix = uiOptionMatrix(chart, sample);
    const states = uiDataStates(base);
    const layouts: UiLayout[] = [[]];
    for (const [sizeIndex, size] of chart.allowedSizes.entries()) {
      const caseTitle = (title: string) =>
        `${UI_SIZE_NAMES[size]} · ${title}`.slice(
          0,
          DASHBOARD_LIMITS.titleLength,
        );
      const primary = layouts[0]!;
      const add = (layout: UiLayout, card: DashboardCardV2, title: string) => {
        layout.push([{ ...card, title: caseTitle(title) }, size]);
      };
      add(primary, base, "默认");
      if (chart.id === "line" && sizeIndex === 0) {
        const visual = preset(sample);
        for (const interpolation of ["monotone"] as const) {
          add(
            primary,
            {
              ...sample,
              id: `${sample.id}-ui-interpolation-${interpolation}`,
              visualization: {
                ...visual,
                options: { ...visual.options, interpolation },
              },
            },
            "单调插值",
          );
        }
      }
      if (base.queries.length)
        add(primary, withComparison(base, "previous"), "上期对比");
      for (const card of states) add(primary, card, card.title);
      const seen = new Set(
        primary
          .filter(([, itemSize]) => itemSize === size)
          .map(([card]) => uiCardKey(card)),
      );
      const validCases: UiLayout = [];
      const addUnique = (card: DashboardCardV2, title: string) => {
        const key = uiCardKey(card);
        if (
          seen.has(key) ||
          !compileCanvasVisualization(card.visualization, size).ok
        )
          return;
        seen.add(key);
        add(validCases, card, title);
      };
      for (const card of [...cases, ...uiOptionalBindings(chart, base)]) {
        addUnique(card, card.title);
      }
      for (const { options, labels } of matrix) {
        if (
          ("target" in options || "range" in options) &&
          options.target === undefined &&
          options.range === undefined &&
          !preset(sample).bindings.target?.length
        )
          continue;
        const card = {
          ...sample,
          visualization: { ...preset(sample), options },
        };
        const title = labels.join(" · ");
        addUnique(withComparison(card, "off"), title);
        if (card.queries.length)
          addUnique(withComparison(card, "previous"), `上期 · ${title}`);
      }
      // Keep each overflow page homogeneous so swapping options is easy to compare.
      const pageSize = DASHBOARD_LIMITS.cards;
      const remainingDefaults =
        (chart.allowedSizes.length - sizeIndex - 1) *
        (1 + states.length + Number(base.queries.length > 0));
      if (primary.length + validCases.length + remainingDefaults <= pageSize)
        primary.push(...validCases);
      else
        for (let start = 0; start < validCases.length; start += pageSize)
          layouts.push(validCases.slice(start, start + pageSize));
    }
    const makePage = (layout: UiLayout, part: number, pageCount: number) => {
      const pageIndex = part + Number(hasHandwrittenPage);
      const ordered = [...layout].sort(
        ([, a], [, b]) =>
          CARD_SIZE_SPANS[b].columns - CARD_SIZE_SPANS[a].columns ||
          CARD_SIZE_SPANS[b].rows - CARD_SIZE_SPANS[a].rows,
      );
      const dashboard = page(
        "",
        UI_TEST_PREFIX +
          UI_CHART_NAMES[chart.id] +
          (pageIndex ? ` · ${pageIndex + 1}/${pageCount}` : ""),
        ordered.map(([card, size], index) => [
          {
            ...card,
            id: card.id === "ui-empty" ? `ui-empty-${size}` : `ui-${index + 1}`,
          },
          size,
        ]),
        "off",
        "00000000-0000-4000-8000-0000000e" +
          chartIndex.toString(16).padStart(2, "0") +
          pageIndex.toString(16).padStart(2, "0"),
      );
      return {
        ...dashboard,
        description:
          "展示此图表的尺寸、可见设置组合、上期对比及数据状态。" +
          (pageCount > 1
            ? ` 同名仪表盘共 ${pageCount} 页，续页展示其他组合。`
            : ""),
      };
    };

    let pageLayouts = layouts;
    while (true) {
      const pageCount = pageLayouts.length + Number(hasHandwrittenPage);
      let oversizedIndex = pageLayouts.findIndex(
        (layout) => layout.length > DASHBOARD_LIMITS.cards,
      );
      let pages: DevFixture[] | null = null;
      if (oversizedIndex < 0) {
        pages = pageLayouts.map((layout, part) =>
          makePage(layout, part, pageCount),
        );
        oversizedIndex = pages.findIndex(
          ({ config }) => serializeDashboardConfigV2(config) === null,
        );
        if (oversizedIndex < 0) return pages;
      }

      const oversized = pageLayouts[oversizedIndex]!;
      if (oversized.length < 2)
        throw Error(
          "Canvas UI matrix page exceeds the config budget: " +
            (pages?.[oversizedIndex]?.name ?? UI_CHART_NAMES[chart.id]),
        );
      const midpoint = Math.ceil(oversized.length / 2);
      pageLayouts = [
        ...pageLayouts.slice(0, oversizedIndex),
        oversized.slice(0, midpoint),
        oversized.slice(midpoint),
        ...pageLayouts.slice(oversizedIndex + 1),
      ];
    }
  });
  return [
    ...completed,
    ...byChart.filter(({ id }) => id.endsWith("00")),
    ...byChart.filter(({ id }) => !id.endsWith("00")),
  ];
}

export function canvasDevFixtures(
  cards: readonly DashboardCardV2[],
): DevFixture[] {
  const card = (id: string) => pick(cards, id);
  const metricList = card("metric-list");
  const listOverrides = preset(metricList).overrides;
  const durationRef = { datasetId: "q", fieldId: "averageDuration" };
  const lowerIsBetter = [
    ...listOverrides.map((entry) =>
      entry.ref.datasetId === durationRef.datasetId &&
      entry.ref.fieldId === durationRef.fieldId
        ? { ...entry, style: { ...entry.style, polarity: "negative-up" } }
        : entry,
    ),
    ...(listOverrides.some(
      ({ ref }) =>
        ref.datasetId === durationRef.datasetId &&
        ref.fieldId === durationRef.fieldId,
    )
      ? []
      : [{ ref: durationRef, style: { polarity: "negative-up" } }]),
  ] as Preset["overrides"];

  const states = page("301", "TEMP · Card states", [
    [empty(card("line"), "line_empty"), "bigCube"],
    [empty(card("category-bar"), "category-bar_empty"), "bigCube"],
    [empty(card("pie"), "pie_empty"), "bigCube"],
    [empty(card("time-bar"), "time-bar_empty"), "fat"],
    [empty(card("table"), "table_empty"), "fat"],
    [broken(card("line"), "line_error"), "bigCube"],
    [broken(card("category-bar"), "category-bar_error"), "bigCube"],
    [broken(card("pie"), "pie_error"), "bigCube"],
    [broken(card("metric"), "metric_error"), "fat"],
    [broken(card("table"), "table_error"), "fat"],
    [unavailable(card("line"), "line_unavailable"), "bigCube"],
    [unavailable(card("geo-map"), "geo-map_unavailable"), "bigCube"],
    [unavailable(card("funnel"), "funnel_unavailable"), "bigCube"],
    [unavailable(card("metric"), "metric_unavailable"), "fat"],
    [unavailable(card("table"), "table_unavailable"), "fat"],
    [broken(card("geo-map"), "geo-map_error"), "bigCube"],
    [broken(card("heatmap"), "heatmap_error"), "bigCube"],
    [broken(card("funnel"), "funnel_error"), "bigCube"],
    [broken(card("retention"), "retention_error"), "bigCube"],
    [broken(card("treemap"), "treemap_error"), "bigCube"],
    [broken(card("scatter"), "scatter_error"), "bigCube"],
    [empty(card("heatmap"), "heatmap_empty"), "bigCube"],
    [empty(card("treemap"), "treemap_empty"), "bigCube"],
    [empty(card("scatter"), "scatter_empty"), "bigCube"],
    [empty(card("gauge"), "gauge_empty"), "cube"],
    [empty(card("bullet"), "bullet_empty"), "fat"],
    [empty(card("progress"), "progress_empty"), "fat"],
  ]);

  const compared = (id: string) =>
    variant(card(id), id + "_compare", card(id).title);

  const comparisons = page(
    "302",
    "TEMP · Comparisons",
    [
      [
        variant(card("line"), "line_compare", "Daily runs / previous period"),
        "bigCube",
      ],
      [
        measures(
          "line",
          "line_two_compare",
          "Runs and distinct models / previous period",
          ["count", "models"],
          {},
          smallOnRight,
        ),
        "bigCube",
      ],
      [
        measures(
          "line",
          "line_three_compare",
          "Runs, models and sources / previous period",
          ["count", "models", "sources"],
          {},
          smallOnRight,
        ),
        "bigCube",
      ],
      [variant(card("metric"), "metric_compare", card("metric").title), "fat"],
      [
        variant(
          metricList,
          "metric-list_polarity",
          "Lower latency is better",
          {},
          lowerIsBetter,
        ),
        "fat",
      ],
      [
        measures(
          "time-bar",
          "time-bar_two_compare",
          "Runs and distinct models / grouped bars",
          ["count", "models"],
          { stack: "grouped" },
          smallOnRight,
        ),
        "fat",
      ],
      [
        variant(
          card("category-bar"),
          "category-bar_compare",
          card("category-bar").title,
        ),
        "bigCube",
      ],
      [
        measures(
          "area",
          "area_two_compare",
          "Runs and distinct models / area",
          ["count", "models"],
          {},
          smallOnRight,
        ),
        "bigCube",
      ],
      [
        variant(card("time-bar"), "time-bar_compare", card("time-bar").title),
        "bigCube",
      ],
      [compared("table"), "bigCube"],
      [compared("pivot-table"), "bigCube"],
      [compared("funnel"), "bigCube"],
      [compared("pie"), "bigCube"],
      [compared("heatmap"), "bigCube"],
      [compared("treemap"), "bigCube"],
      [compared("gauge"), "cube"],
      [compared("bullet"), "fat"],
      [compared("progress"), "fat"],
      [compared("donut"), "cube"],
      [compared("waffle"), "cube"],
      [compared("ratio-bar"), "cube"],
      [compared("radar"), "cube"],
      [compared("lollipop"), "cube"],
      [compared("sunburst"), "cube"],
    ],
    "previous",
  );

  const options = page("303", "TEMP · Remaining options", [
    [
      variant(card("step"), "step_large", "Daily runs / step line", {}),
      "bigCube",
    ],
    [
      measures(
        "line",
        "line_line-styles",
        "Runs and distinct models / dashed and dotted",
        ["count", "models"],
        {},
        [
          {
            ref: { datasetId: "q", fieldId: "count" },
            style: { lineStyle: "dash" },
          },
          {
            ref: { datasetId: "q", fieldId: "models" },
            style: { lineStyle: "dot", axis: "right" },
          },
        ],
      ),
      "bigCube",
    ],
    [
      measures(
        "line",
        "line_three-measures",
        "Runs, models and sources",
        ["count", "models", "sources"],
        {},
        smallOnRight,
      ),
      "bigCube",
    ],
    [
      measures(
        "time-bar",
        "time-bar_grouped",
        "Runs and distinct models / grouped",
        ["count", "models"],
        { stack: "grouped" },
        smallOnRight,
      ),
      "bigCube",
    ],
    [
      variant(
        card("time-bar"),
        "time-bar_no-labels",
        "Daily runs / labels off",
        { labels: "never" },
      ),
      "fat",
    ],
    [
      series(
        "line",
        "line_legend-shown",
        "Daily runs by source / legend on",
        source,
        { legend: "show" },
      ),
      "fat",
    ],
    [
      variant(
        card("category-bar"),
        "category-bar_no-labels",
        "Runs by model / labels off",
        { labels: "never" },
      ),
      "fat",
    ],
    [
      variant(card("area"), "area_step", "Daily runs / step area", {
        interpolation: "step",
      }),
      "fat",
    ],
  ]);

  const tokens = canvasNumeric("totalTokens", "sum", "/tokens");
  const averageDuration = canvasNumeric(
    "averageDuration",
    "avg",
    "/durationMs",
  );
  const totals = canvasEventQuery({
    measures: [count, averageDuration, tokens],
  });
  const funnel = card("funnel");
  const colours = page("304", "TEMP · Colours and formats", [
    [
      measures(
        "line",
        "line_colours",
        "Runs, models and sources / slot 3, positive, secondary-3",
        ["count", "models", "sources"],
        {},
        styled({
          count: { color: { kind: "seriesSlot", slot: 3 } },
          models: {
            axis: "right",
            color: { kind: "semanticRole", role: "positive" },
          },
          sources: {
            axis: "right",
            color: {
              kind: "approvedThemeToken",
              token: "chart-secondary-3",
            },
          },
        }),
      ),
      "bigCube",
    ],
    [
      variant(
        card("lollipop"),
        "lollipop_colour",
        "Runs by model / negative colour",
        {},
        styled({
          count: { color: { kind: "semanticRole", role: "negative" } },
        }),
      ),
      "bigCube",
    ],
    [
      variant(
        funnel,
        "funnel_formats",
        "Signup funnel / compact and percent",
        {},
        styled(
          {
            count: { format: "compact" },
            conversion: { format: "percent", decimals: 2 },
          },
          "data",
        ),
      ),
      "bigCube",
    ],
    [
      variant(
        card("time-bar"),
        "time-bar_colour",
        "Daily runs / secondary-2 token",
        {},
        styled({
          count: {
            color: { kind: "approvedThemeToken", token: "chart-secondary-2" },
          },
        }),
      ),
      "fat",
    ],
    [
      variant(
        card("area"),
        "area_colour",
        "Daily runs / slot 1",
        {},
        styled({ count: { color: { kind: "seriesSlot", slot: 1 } } }),
      ),
      "fat",
    ],
    [
      {
        ...canvasCard(
          "metric",
          "Tokens / compact",
          [totals],
          { value: ["totalTokens"] },
          { overrides: styled({ totalTokens: { format: "compact" } }) },
        ),
        id: "metric_compact",
      },
      "fat",
    ],
    [
      {
        ...canvasCard(
          "metric-list",
          "Full, compact and 2 decimals",
          [totals],
          { values: ["count", "totalTokens", "averageDuration"] },
          {
            overrides: styled({
              count: { label: "Runs / full", format: "full" },
              totalTokens: { label: "Tokens / compact", format: "compact" },
              averageDuration: {
                label: "Mean duration / 2 decimals",
                format: "decimal",
                decimals: 2,
              },
            }),
          },
        ),
        id: "metric-list_formats",
      },
      "fat",
    ],
    [
      {
        ...canvasCard(
          "metric-list",
          "Integer, full and duration",
          [totals],
          { values: ["count", "totalTokens", "averageDuration"] },
          {
            overrides: styled({
              count: { label: "Runs / integer", format: "integer" },
              totalTokens: { label: "Tokens / full", format: "full" },
              averageDuration: {
                label: "Mean duration / duration",
                format: "duration",
              },
            }),
          },
        ),
        id: "metric-list_duration",
      },
      "fat",
    ],
    [
      {
        ...funnel,
        id: "table_percent",
        title: "Funnel steps by conversion / percent, 1 decimal",
        visualization: {
          mode: "preset",
          presetId: "table",
          presetVersion: 1,
          bindings: {
            dimensions: [{ datasetId: "data", fieldId: "step" }],
            measures: [{ datasetId: "data", fieldId: "conversion" }],
          },
          options: {},
          overrides: styled(
            { conversion: { format: "percent", decimals: 1 } },
            "data",
          ),
        },
      },
      "fat",
    ],
  ]);

  const today = canvasEventQuery(
    { measures: [count, averageDuration] },
    { id: "today", context: { range: { preset: "today" } } },
  );
  const yesterday = canvasEventQuery(
    { measures: [count, averageDuration] },
    { id: "yesterday", context: { range: { preset: "yesterday" } } },
  );
  const againstYesterday = (
    presetId: "gauge" | "bullet" | "progress",
    lead: "value" | "actual",
    fieldId: "count" | "averageDuration",
    title: string,
  ): DashboardCardV2 => ({
    ...canvasCard(
      presetId,
      title,
      [today, yesterday],
      {
        [lead]: [["today", fieldId]],
        target: [["yesterday", fieldId]],
      },
      fieldId === "averageDuration"
        ? {
            options: { range: { min: 0, max: 1500 } },
            overrides: styled(
              { averageDuration: { format: "duration" } },
              "today",
            ),
          }
        : {},
    ),
    id: presetId + "_target-field",
  });
  const hierarchy3 = canvasEventQuery({
    dimensions: [
      source,
      model,
      canvasProperty("version", "/version", "string"),
    ],
    measures: [count],
  });
  const threeLevels = (presetId: "treemap" | "sunburst" | "icicle") => ({
    ...canvasCard(presetId, "Runs by source, model and version", [hierarchy3], {
      hierarchy: ["source", "model", "version"],
      weight: ["count"],
    }),
    id: presetId + "_three-levels",
  });
  const fields = page("305", "TEMP · Optional fields", [
    [
      {
        ...canvasCard(
          "radar",
          "Mean latency by model / one line per source",
          [
            canvasEventQuery({
              dimensions: [model, source],
              measures: [averageDuration],
            }),
          ],
          {
            dimension: ["model"],
            value: ["averageDuration"],
            series: ["source"],
          },
        ),
        id: "radar_series",
      },
      "bigCube",
    ],
    [
      {
        ...canvasCard(
          "histogram",
          "Run duration histogram / by source",
          [durationStatistic("histogram")],
          {
            bin: ["stat_bin"],
            frequency: ["stat_frequency"],
            series: ["source"],
          },
        ),
        id: "histogram_series",
      },
      "bigCube",
    ],
    [
      {
        ...canvasCard(
          "treemap",
          "Runs by model and version / coloured by mean latency",
          [
            canvasEventQuery({
              dimensions: [
                model,
                canvasProperty("version", "/version", "string"),
              ],
              measures: [count, averageDuration],
            }),
          ],
          {
            hierarchy: ["model", "version"],
            weight: ["count"],
            color: ["averageDuration"],
          },
        ),
        id: "treemap_colour-field",
      },
      "bigCube",
    ],
    [threeLevels("treemap"), "bigCube"],
    [threeLevels("sunburst"), "bigCube"],
    [threeLevels("icicle"), "bigCube"],
    [
      {
        ...canvasCard(
          "metric",
          "Runs today / against yesterday",
          [today, yesterday],
          { value: [["today", "count"]], compare: [["yesterday", "count"]] },
        ),
        id: "metric_compare-field",
      },
      "fat",
    ],
    [
      againstYesterday(
        "gauge",
        "value",
        "averageDuration",
        "Mean latency today / target is yesterday",
      ),
      "cube",
    ],
    [
      againstYesterday(
        "bullet",
        "actual",
        "count",
        "Runs today / target is yesterday",
      ),
      "fat",
    ],
    [
      againstYesterday(
        "progress",
        "actual",
        "count",
        "Runs today toward yesterday's total",
      ),
      "fat",
    ],
    [
      {
        ...canvasCard(
          "step",
          "Daily runs / one step line per source",
          [byDimension(source)],
          { time: ["time"], value: ["count"], series: ["source"] },
        ),
        id: "step_series",
      },
      "fat",
    ],
    [
      {
        ...canvasCard(
          "density",
          "Run duration density / by source",
          [durationStatistic("density")],
          {
            value: ["stat_value"],
            density: ["stat_density"],
            group: ["source"],
          },
        ),
        id: "density_group",
      },
      "fat",
    ],
  ]);

  return [states, comparisons, options, colours, fields];
}
