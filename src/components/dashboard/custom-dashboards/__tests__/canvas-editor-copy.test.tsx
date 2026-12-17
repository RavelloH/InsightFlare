import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import {
  canvasCategoryLabel,
  canvasChartLabel,
  canvasCopy,
} from "@/components/dashboard/custom-dashboards/canvas-editor-copy";
import { CanvasRender } from "@/components/dashboard/custom-dashboards/canvas-render";
import { CanvasTransformControls } from "@/components/dashboard/custom-dashboards/canvas-transform-controls";
import { dashboardCardV2Schema } from "@/lib/custom-dashboards/contract/config-v2";
import {
  P3_PRESET_IDS,
  P3_PRESETS,
  presetVisualizationSchema,
} from "@/lib/custom-dashboards/contract/visualization-v2";
import { SUPPORTED_LOCALES } from "@/lib/i18n/config";
import { getMessages } from "@/lib/i18n/messages";

// Former hard-coded tables, sampled per locale: the i18n move must not change
// a single word.
const unchanged = {
  en: {
    chart: ["histogram-2d", "2D histogram"],
    category: ["multivariate", "Multivariate"],
    copy: ["queryRange", "Date range"],
    transform: "Add transform",
    render: "Demo data",
    toggle: "View data",
  },
  zh: {
    chart: ["box-plot", "箱线图"],
    category: ["multivariate", "多维"],
    copy: ["queryJson", "查询定义（JSON）"],
    transform: "添加转换",
    render: "演示数据",
    toggle: "查看数据",
  },
  "zh-tw": {
    chart: ["pivot-table", "樞紐分析表"],
    category: ["content", "內容"],
    copy: ["advanced", "進階"],
    transform: "新增轉換",
    render: "示範資料",
    toggle: "檢視資料",
  },
  ja: {
    chart: ["histogram-2d", "2 次元ヒストグラム"],
    category: ["trend", "推移"],
    copy: [
      "disabledPreview",
      "有効なクエリとソースを入力するか、保存してからプレビューしてください。",
    ],
    transform: "変換を追加",
    render: "デモデータ",
    toggle: "データを表示",
  },
} as const;

describe("Canvas editor copy comes from the i18n messages", () => {
  it.each(SUPPORTED_LOCALES)(
    "names every preset and category in %s",
    (locale) => {
      for (const id of P3_PRESET_IDS) {
        expect(canvasChartLabel(id, locale)).toMatch(/\S/);
        expect(canvasChartLabel(id, locale)).toBe(
          getMessages(locale).customDashboards.canvas.charts[id],
        );
      }
      for (const { category } of P3_PRESETS)
        expect(canvasCategoryLabel(category, locale)).toMatch(/\S/);
    },
  );

  it("keeps the previous wording in all four locales", () => {
    expect(canvasCopy("en", "replaceSize")).toBe(
      "This chart does not support one or more old layouts. Applying it will use the selected size there.",
    );
    for (const locale of SUPPORTED_LOCALES) {
      const expected = unchanged[locale];
      expect(canvasChartLabel(expected.chart[0], locale)).toBe(
        expected.chart[1],
      );
      expect(canvasCategoryLabel(expected.category[0], locale)).toBe(
        expected.category[1],
      );
      expect(canvasCopy(locale, expected.copy[0])).toBe(expected.copy[1]);
      expect(getMessages(locale).customDashboards.canvas.transforms.add).toBe(
        expected.transform,
      );
      expect(getMessages(locale).customDashboards.canvas.render.mock).toBe(
        expected.render,
      );
    }
  });

  it("renders transform controls in the route language", async () => {
    const card = dashboardCardV2Schema.parse({
      id: "card",
      title: "",
      queries: [
        {
          id: "q",
          kind: "fixed",
          shape: "scalar",
          definitionId: "traffic.views",
          source: { type: "site", siteId: "site" },
          context: { filterMode: "inherit" },
        },
      ],
      transforms: [],
      visualization: {
        mode: "preset",
        presetId: "metric",
        presetVersion: 1,
        bindings: { value: [{ datasetId: "q", fieldId: "value" }] },
      },
    });
    for (const locale of SUPPORTED_LOCALES) {
      const host = document.createElement("div");
      document.body.appendChild(host);
      const root = createRoot(host);
      try {
        await act(async () =>
          root.render(
            <CanvasTransformControls
              card={card}
              fields={[]}
              locale={locale}
              onChange={() => undefined}
            />,
          ),
        );
        expect(host.textContent).toContain(unchanged[locale].transform);
      } finally {
        await act(async () => root.unmount());
        host.remove();
      }
    }
  });

  it("renders the card data toggle from the i18n messages", () => {
    const visual = presetVisualizationSchema.parse({
      mode: "preset",
      presetId: "line",
      presetVersion: 1,
      bindings: {
        time: [{ datasetId: "trend", fieldId: "at" }],
        value: [{ datasetId: "trend", fieldId: "count" }],
      },
    });
    for (const locale of SUPPORTED_LOCALES) {
      const html = renderToStaticMarkup(
        <CanvasRender
          visual={visual}
          datasets={[
            {
              id: "trend",
              kind: "table",
              columns: [
                {
                  id: "at",
                  label: "at",
                  type: "instant",
                  role: "dimension",
                  unit: "epoch-ms",
                  nullable: false,
                  aggregation: null,
                  additivity: "unknown",
                  semanticType: "time-bucket",
                },
                {
                  id: "count",
                  label: "count",
                  type: "integer",
                  role: "measure",
                  unit: "count",
                  nullable: false,
                  aggregation: "count",
                  additivity: "additive",
                  semanticType: "count",
                },
              ],
              rows: [
                {
                  key: [{ kind: "value", value: 1000 }],
                  values: {
                    at: { kind: "value", value: 1000 },
                    count: { kind: "value", value: 3 },
                  },
                },
              ],
              metadata: {
                factSource: "event",
                precision: "exact",
                completeness: "complete",
                provenance: "raw",
              },
            },
          ]}
          title="Trend"
          size="fat"
          locale={locale}
          messages={getMessages(locale)}
          focus
        />,
      );
      expect(html).toMatch(
        new RegExp(`aria-expanded="false"[^>]*>${unchanged[locale].toggle}<`),
      );
    }
  });
});
