/** Ready-made analyses the Demo starts with, built from each site's own events. */
import type { DataSource } from "@/lib/custom-dashboards/contract/config";
import {
  type DashboardConfigV2,
  dashboardConfigV2Schema,
} from "@/lib/custom-dashboards/contract/config-v2";
import type { CustomAnalysisDetail } from "@/lib/custom-dashboards/contract/custom-analysis";
import { BASE_LAYOUT_COLUMNS } from "@/lib/custom-dashboards/contract/sizes";
import { instantiateCardPreset } from "@/lib/custom-dashboards/presets/instantiate";
import {
  asAmount,
  eventBoxPlot,
  eventDistribution,
  eventHeatmap,
  eventHistogram,
  eventIdentity,
  eventMetric,
  eventSumTrend,
  eventTrend,
  knownEnum,
  type OfficialCardRecipe,
} from "@/lib/custom-dashboards/presets/official-analysis-recipes";
import {
  countOf,
  explore,
  property,
  reduce,
} from "@/lib/custom-dashboards/presets/recipes";
import { DEMO_SITE_PROFILES } from "@/lib/demo/data/site-profiles";

type Locale = "en" | "zh" | "zh-tw" | "ja";
/** English, Simplified Chinese, Traditional Chinese, Japanese. */
type Text = readonly [string, string, string, string];
const LOCALES: readonly Locale[] = ["en", "zh", "zh-tw", "ja"];

const text = {
  overview: ["Key events", "核心事件总览", "核心事件總覽", "主要イベント"],
  overviewNote: [
    "Volume, trend and where the main events happen.",
    "主要事件的规模、趋势与发生位置。",
    "主要事件的規模、趨勢與發生位置。",
    "主要イベントの件数、推移、発生場所。",
  ],
  segments: [
    "Plans and experiments",
    "套餐与实验分组",
    "方案與實驗分組",
    "プランと実験",
  ],
  segmentsNote: [
    "Compare interactions across plans and experiment variants.",
    "对比不同套餐与实验分组的行为。",
    "比較不同方案與實驗分組的行為。",
    "プランと実験グループごとの行動を比較します。",
  ],
  revenue: ["Orders and revenue", "订单与营收", "訂單與營收", "注文と売上"],
  revenueNote: [
    "Purchases and their USD amounts.",
    "购买次数与美元金额。",
    "購買次數與美元金額。",
    "購入件数と米ドル金額。",
  ],
  events: ["Events", "事件数", "事件數", "イベント数"],
  trend: ["Daily trend", "每日趋势", "每日趨勢", "日次推移"],
  byEvent: ["Share by event", "事件占比", "事件占比", "イベント別の割合"],
  surfacePlan: [
    "Surface × plan",
    "触发位置 × 套餐",
    "觸發位置 × 方案",
    "表示場所 × プラン",
  ],
  surface: ["By surface", "按触发位置", "依觸發位置", "表示場所別"],
  variant: [
    "By experiment variant",
    "按实验分组",
    "依實驗分組",
    "実験グループ別",
  ],
  plan: ["By plan", "按套餐", "依方案", "プラン別"],
  score: ["Value distribution", "数值分布", "數值分佈", "値の分布"],
  scorePlan: ["Value by plan", "各套餐的数值", "各方案的數值", "プラン別の値"],
  orders: ["Purchases", "购买次数", "購買次數", "購入件数"],
  total: ["Revenue (USD)", "营收（USD）", "營收（USD）", "売上（USD）"],
  dailyTotal: [
    "Daily revenue by plan",
    "各套餐每日营收",
    "各方案每日營收",
    "プラン別の日次売上",
  ],
  amounts: ["Order amounts", "订单金额分布", "訂單金額分佈", "注文金額の分布"],
  totalPlan: ["Revenue by plan", "各套餐营收", "各方案營收", "プラン別の売上"],
  page: ["By page", "按页面", "依頁面", "ページ別"],
  device: ["By device type", "按设备类型", "依裝置類型", "デバイス種類別"],
  value: ["Value", "数值", "數值", "値"],
  planColumn: ["Plan", "套餐", "方案", "プラン"],
  surfaceColumn: ["Surface", "触发位置", "觸發位置", "表示場所"],
} satisfies Record<string, Text>;
type TextKey = keyof typeof text;

/** A count for each value of a property nested below the top level. */
function nested(id: string, targets: readonly string[], path: string) {
  return {
    id,
    size: "fat",
    chart: "category-bar",
    build: (source: DataSource) => ({
      chart: "category-bar",
      queries: [
        explore("groups", source, "event", {
          eventTargets: targets,
          dimensions: { category: property(path, "string") },
          measures: { value: countOf("event") },
          top: "value",
        }),
      ],
      bind: { category: ["category"], value: ["value"] },
    }),
  } satisfies OfficialCardRecipe;
}

function activity(targets: readonly string[]): OfficialCardRecipe {
  return {
    id: "events",
    size: "fat",
    chart: "metric-list",
    build: (source) => ({
      chart: "metric-list",
      queries: [
        explore("activity", source, "event", {
          eventTargets: targets,
          measures: {
            events: countOf("event"),
            visitors: countOf("visitor"),
            sessions: countOf("session"),
          },
        }),
      ],
      bind: { values: ["events", "visitors", "sessions"] },
    }),
  };
}

function panels(eventNames: readonly string[]) {
  const main = eventNames.slice(0, 4);
  // Amounts share `/value` with other events' scores, so they stay apart.
  const purchase = eventNames.filter((name) => name.includes("purchase"));
  const plain = eventNames
    .filter((name) => !/purchase|cart/.test(name))
    .slice(0, 4);
  const scored = plain.length ? plain : main;
  const usd = knownEnum("currency", ["USD"]);
  const sum = reduce("sum", property("/value", "number"));
  const result: {
    key: "overview" | "segments" | "revenue";
    note: TextKey;
    cards: (readonly [TextKey, OfficialCardRecipe])[];
  }[] = [
    {
      key: "overview",
      note: "overviewNote",
      cards: [
        ["events", activity(main)],
        ["trend", eventTrend("trend", main)],
        ["byEvent", eventDistribution("share", main, eventIdentity, "donut")],
        ["surface", eventDistribution("surface", main, "surface", "lollipop")],
        ["surfacePlan", eventHeatmap("matrix", main, "surface", "plan")],
        ["device", nested("device", main, "/device/type")],
        ["page", nested("page", main, "/page/path")],
        ["plan", eventDistribution("plan", main, "plan", "lollipop")],
      ],
    },
    {
      key: "segments",
      note: "segmentsNote",
      cards: [
        ["variant", nested("variant", scored, "/flags/experiment")],
        ["score", eventHistogram("spread", scored, "value")],
        ["scorePlan", eventBoxPlot("box", scored, "plan", "value")],
        ["plan", eventDistribution("plan", scored, "plan", "donut")],
      ],
    },
  ];
  if (purchase.length)
    result.unshift({
      key: "revenue",
      note: "revenueNote",
      cards: [
        ["orders", eventMetric("orders", purchase)],
        ["total", asAmount(eventMetric("total", purchase, sum, usd), "value")],
        ["dailyTotal", eventSumTrend("daily", purchase, "value", "plan", usd)],
        ["amounts", eventHistogram("amounts", purchase, "value", usd, "value")],
        [
          "totalPlan",
          asAmount(
            eventDistribution("by-plan", purchase, "plan", "lollipop", {
              measure: sum,
              filterDsl: usd,
            }),
            "value",
          ),
        ],
      ],
    });
  return result;
}

export function seededDemoAnalyses(
  siteId: string,
  language: string,
  now: number,
): CustomAnalysisDetail[] {
  const profile = DEMO_SITE_PROFILES.find(({ id }) => id === siteId);
  if (!profile?.eventNames.length) return [];
  const at = Math.max(0, LOCALES.indexOf(language as Locale));
  const source = { type: "site" as const, siteId };
  const columns: Readonly<Record<string, Text>> = {
    plan: text.planColumn,
    surface: text.surfaceColumn,
    value: text.value,
  };
  const column = (id: string) => columns[id]?.[at] ?? id;
  const day = Math.floor(now / 86_400) * 86_400;

  return panels(profile.eventNames).flatMap((panel, index) => {
    const cards = panel.cards.flatMap(([title, recipe]) => {
      const built = instantiateCardPreset(
        {
          id: recipe.id,
          category: "events",
          version: 1,
          size: recipe.size,
          chart: recipe.chart,
          params: [],
          build: () => recipe.build(source, column, column),
        },
        { source },
        { title: text[title][at]!, cardId: `${panel.key}-${recipe.id}` },
      );
      return built.ok ? [built] : [];
    });
    const config: DashboardConfigV2 = dashboardConfigV2Schema.parse({
      version: 2,
      defaults: {},
      cards: cards.map(({ card }) => card),
      layout: {
        baseColumns: BASE_LAYOUT_COLUMNS,
        items: cards.map(({ card, size }) => ({ cardId: card.id, size })),
      },
    });
    return [
      {
        id: `${siteId}-${panel.key}`,
        siteId,
        name: text[panel.key][at]!,
        description: text[panel.note][at]!,
        configVersion: 2 as const,
        config,
        canEdit: true,
        createdAt: day - index * 86_400,
        updatedAt: day - index * 86_400,
        version: String(index + 1).padStart(64, "0"),
      },
    ];
  });
}
