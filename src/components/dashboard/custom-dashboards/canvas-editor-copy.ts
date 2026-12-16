import type { PresetId } from "@/lib/custom-dashboards/contract/visualization-v2";
import type { Locale } from "@/lib/i18n/config";

const chartLabels = {
  metric: ["Metric", "指标", "指標", "指標"],
  "metric-list": ["Metric list", "指标列表", "指標列表", "指標リスト"],
  gauge: ["Gauge", "仪表图", "儀表圖", "ゲージ"],
  bullet: ["Bullet", "子弹图", "子彈圖", "バレット"],
  progress: ["Progress", "进度", "進度", "進捗"],
  line: ["Line", "折线图", "折線圖", "折れ線"],
  area: ["Area", "面积图", "面積圖", "面グラフ"],
  "time-bar": ["Time bar", "时序柱状图", "時序柱狀圖", "時系列棒"],
  step: ["Step line", "阶梯线", "階梯線", "ステップ線"],
  combo: ["Combination", "组合图", "組合圖", "組み合わせ"],
  "range-band": ["Range band", "区间带", "區間帶", "範囲帯"],
  bump: ["Rank trend", "排名趋势", "排名趨勢", "順位推移"],
  streamgraph: ["Streamgraph", "流图", "流圖", "ストリーム"],
  "category-bar": ["Category bar", "分类柱状图", "分類柱狀圖", "カテゴリ棒"],
  ranking: ["Ranking", "排行榜", "排行榜", "ランキング"],
  slope: ["Slope", "斜率图", "斜率圖", "傾斜グラフ"],
  dumbbell: ["Dumbbell", "哑铃图", "啞鈴圖", "ダンベル"],
  lollipop: ["Lollipop", "棒棒糖图", "棒棒糖圖", "ロリポップ"],
  "diverging-bar": ["Diverging bar", "发散条形图", "發散條形圖", "発散棒"],
  "range-bar": ["Range bar", "区间柱", "區間柱", "範囲棒"],
  waterfall: ["Waterfall", "瀑布图", "瀑布圖", "ウォーターフォール"],
  pareto: ["Pareto", "帕累托图", "帕累托圖", "パレート"],
  radar: ["Radar", "雷达图", "雷達圖", "レーダー"],
  pie: ["Pie", "饼图", "圓餅圖", "円グラフ"],
  donut: ["Donut", "环形图", "環形圖", "ドーナツ"],
  "ratio-bar": ["Ratio bar", "比例条", "比例條", "比率バー"],
  waffle: ["Waffle", "华夫图", "華夫圖", "ワッフル"],
  treemap: ["Treemap", "矩形树图", "矩形樹圖", "ツリーマップ"],
  sunburst: ["Sunburst", "旭日图", "旭日圖", "サンバースト"],
  icicle: ["Icicle", "冰柱图", "冰柱圖", "つらら図"],
  mosaic: ["Mosaic", "马赛克图", "馬賽克圖", "モザイク"],
  histogram: ["Histogram", "直方图", "直方圖", "ヒストグラム"],
  "box-plot": ["Box plot", "箱线图", "箱形圖", "箱ひげ図"],
  violin: ["Violin", "小提琴图", "小提琴圖", "バイオリン"],
  cdf: ["Cumulative distribution", "累积分布", "累積分布", "累積分布"],
  density: ["Density", "密度", "密度", "密度"],
  "histogram-2d": [
    "2D histogram",
    "二维直方图",
    "二維直方圖",
    "2 次元ヒストグラム",
  ],
  scatter: ["Scatter", "散点图", "散佈圖", "散布図"],
  bubble: ["Bubble", "气泡图", "氣泡圖", "バブル"],
  heatmap: ["Heatmap", "热力图", "熱力圖", "ヒートマップ"],
  "bubble-matrix": ["Bubble matrix", "气泡矩阵", "氣泡矩陣", "バブル行列"],
  "calendar-heatmap": [
    "Calendar heatmap",
    "日历热力图",
    "日曆熱力圖",
    "カレンダーヒートマップ",
  ],
  "geo-map": ["Map", "地图", "地圖", "地図"],
  funnel: ["Funnel", "漏斗", "漏斗", "ファネル"],
  retention: ["Retention", "留存", "留存", "リテンション"],
  table: ["Table", "表格", "表格", "表"],
  "pivot-table": ["Pivot table", "透视表", "樞紐分析表", "ピボットテーブル"],
  text: ["Text", "文本", "文字", "テキスト"],
} as const satisfies Record<
  PresetId,
  readonly [string, string, string, string]
>;
const labels = {
  recommended: ["Recommended", "建议", "建議", "推奨"],
  categories: ["Chart families", "图表分类", "圖表分類", "グラフの種類"],
  all: ["All", "全部", "全部", "すべて"],
  comparison: ["Comparison", "对比", "比較", "比較"],
  queryRange: ["Date range", "查询范围", "查詢範圍", "期間"],
  legend: ["Legend", "图例", "圖例", "凡例"],
  labels: ["Labels", "标签", "標籤", "ラベル"],
  orientation: ["Orientation", "方向", "方向", "向き"],
  stack: ["Stack", "堆叠", "堆疊", "積み上げ"],
  target: ["Target", "目标", "目標", "目標"],
  minimum: ["Minimum", "最小值", "最小值", "最小値"],
  maximum: ["Maximum", "最大值", "最大值", "最大値"],
  layers: ["Layers", "图层", "圖層", "レイヤー"],
  facet: ["Facet", "分面", "分面", "ファセット"],
  interaction: ["Selection", "选择", "選取", "選択"],
  mark: ["Mark", "图形标记", "圖形標記", "マーク"],
  axis: ["Axis", "坐标轴", "座標軸", "軸"],
  scale: ["Scale", "比例尺", "比例尺", "スケール"],
  metricField: ["Measure", "指标", "指標", "指標"],
  dimensionField: ["Group by", "分组", "分組", "グループ化"],
  bucket: ["Time bucket", "时间分桶", "時間分桶", "時間バケット"],
  canvas: ["Analytics Canvas", "分析画布", "分析畫布", "分析キャンバス"],
  quick: ["Quick", "快速", "快速", "クイック"],
  standard: ["Standard", "标准", "標準", "標準"],
  advanced: ["Advanced", "高级", "進階", "詳細"],
  search: ["Search charts", "搜索图表", "搜尋圖表", "グラフを検索"],
  presets: ["Visualization", "图表", "圖表", "可視化"],
  sources: ["Queries", "查询", "查詢", "クエリ"],
  transforms: ["Transforms", "转换", "轉換", "変換"],
  mapping: ["Field mapping", "字段映射", "欄位對應", "フィールドの割当"],
  style: ["Style", "样式", "樣式", "スタイル"],
  preview: ["Preview data", "预览数据", "預覽資料", "データをプレビュー"],
  none: ["Not set", "未设置", "未設定", "未設定"],
  add: ["Add", "添加", "新增", "追加"],
  remove: ["Remove", "移除", "移除", "削除"],
  apply: ["Apply", "应用", "套用", "適用"],
  dataFirst: [
    "Preview the query to load eligible fields.",
    "先预览查询以加载可用字段。",
    "先預覽查詢以載入可用欄位。",
    "クエリをプレビューして候補を表示します。",
  ],
  invalid: [
    "The configuration is not valid.",
    "配置无效。",
    "設定無效。",
    "設定が無効です。",
  ],
  fixed: ["Fixed report", "固定报表", "固定報表", "定型レポート"],
  explore: ["Explore", "探索", "探索", "探索"],
  realtime: ["Live", "实时", "即時", "ライブ"],
  scope: ["Source", "来源", "來源", "ソース"],
  queryJson: [
    "Query definition (JSON)",
    "查询定义（JSON）",
    "查詢定義（JSON）",
    "クエリ定義（JSON）",
  ],
  transformJson: [
    "Transform definition (JSON)",
    "转换定义（JSON）",
    "轉換定義（JSON）",
    "変換定義（JSON）",
  ],
  specJson: [
    "Visualization spec (JSON)",
    "图形定义（JSON）",
    "圖形定義（JSON）",
    "可視化仕様（JSON）",
  ],
  showType: [
    "Use visualization spec",
    "使用图形定义",
    "使用圖形定義",
    "可視化仕様を使う",
  ],
  basicTemplate: [
    "Predefined report",
    "预定义报表",
    "預先定義的報表",
    "定型レポート",
  ],
  chooseSite: ["Choose site", "选择站点", "選擇網站", "サイトを選択"],
  disabledPreview: [
    "Save or enter a valid query and source to preview.",
    "先保存或填写有效的查询与来源，再预览。",
    "請先儲存或填入有效查詢與來源，再預覽。",
    "有効なクエリとソースを入力するか、保存してからプレビューしてください。",
  ],
  unmapped: ["Required field", "必选字段", "必要欄位", "必須フィールド"],
  replaceSize: [
    "This chart does not support one or more old layouts. Applying it will use the selected size there.",
    "此图表不支持部分旧布局尺寸。应用后，这些布局将采用所选尺寸。",
    "此圖表不支援部分舊版面尺寸。套用後，這些版面將採用所選尺寸。",
    "このグラフに対応しない既存サイズがあります。適用するとそれらは選んだサイズになります。",
  ],
  confirmConvert: [
    "Switching presets keeps queries and transforms but removes incompatible field mappings.",
    "切换图表将保留查询及转换，但移除不兼容的字段映射。",
    "切換圖表會保留查詢與轉換，但會移除不相容的欄位對應。",
    "グラフを切り替えるとクエリと変換は残り、互換性のない割り当ては外れます。",
  ],
  refreshPreview: [
    "Changes need a new preview.",
    "修改后需要重新预览。",
    "修改後需要重新預覽。",
    "変更後は再プレビューが必要です。",
  ],
  filterDsl: ["Query filter", "查询筛选", "查詢篩選", "クエリフィルター"],
  inherit: [
    "Inherit dashboard filter",
    "继承仪表盘筛选",
    "沿用儀表板篩選",
    "ダッシュボードのフィルターを継承",
  ],
  independent: ["Independent filter", "独立筛选", "獨立篩選", "独立フィルター"],
  appearance: ["Chart options", "图表选项", "圖表選項", "グラフのオプション"],
  clearTimeBrush: [
    "Clear temporary time range",
    "清除临时时间范围",
    "清除暫時時間範圍",
    "一時的な時間範囲を解除",
  ],
  saveFiltersWithoutTimeBrush: [
    "Save default filters without the temporary range",
    "保存默认筛选（不含临时时间范围）",
    "儲存預設篩選（不含暫時時間範圍）",
    "一時的な時間範囲を除いて既定のフィルターを保存",
  ],
  selectionNotApplicable: [
    "This selection cannot be used as a dashboard filter.",
    "此选择无法应用为仪表盘筛选。",
    "此選擇無法套用為儀表板篩選。",
    "この選択はダッシュボードのフィルターに使えません。",
  ],
  text: ["Text", "文本", "文字", "テキスト"],
  dataUnavailable: [
    "Data preview is unavailable.",
    "无法预览数据。",
    "無法預覽資料。",
    "データのプレビューは利用できません。",
  ],
  quickLegacy: [
    "Open classic quick setup",
    "打开经典快速配置",
    "開啟傳統快速設定",
    "従来のクイック設定を開く",
  ],
  mode: ["Editing mode", "编辑模式", "編輯模式", "編集モード"],
  metric: ["Metric", "指标", "指標", "指標"],
  field: ["Field", "字段", "欄位", "フィールド"],
  dimensions: ["Dimensions", "维度", "維度", "ディメンション"],
  transformKind: ["Transformation", "转换操作", "轉換操作", "変換操作"],
} as const;
function localeIndex(locale: Locale) {
  switch (locale) {
    case "zh":
      return 1;
    case "zh-tw":
      return 2;
    case "ja":
      return 3;
    default:
      return 0;
  }
}
const categoryLabels = {
  metric: ["Metric", "指标", "指標", "指標"],
  trend: ["Trend", "趋势", "趨勢", "推移"],
  comparison: ["Comparison", "比较", "比較", "比較"],
  composition: ["Composition", "组成", "組成", "構成"],
  distribution: ["Distribution", "分布", "分布", "分布"],
  multivariate: ["Multivariate", "多维", "多維", "多次元"],
  business: ["Business", "业务", "業務", "ビジネス"],
  content: ["Content", "内容", "內容", "コンテンツ"],
} as const;
export function canvasCategoryLabel(
  category: keyof typeof categoryLabels,
  locale: Locale,
) {
  return categoryLabels[category][localeIndex(locale)];
}
export function canvasChartLabel(preset: PresetId, locale: Locale) {
  return chartLabels[preset][localeIndex(locale)];
}
export function canvasCopy(locale: Locale, key: keyof typeof labels) {
  return labels[key][localeIndex(locale)];
}
