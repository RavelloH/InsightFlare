import { describe, expect, it } from "vitest";

import type { DatasetColumn, DatasetTable } from "@/lib/analytics/dataset";
import { canvasExploreColumns } from "@/lib/custom-dashboards/query/canvas-explore-dataset";
import {
  CANVAS_STATISTIC_DEFAULT_LABELS,
  canvasStatisticColumnLabel,
  canvasStatisticOutput,
  localizeCanvasStatisticLabels,
} from "@/lib/custom-dashboards/query/canvas-statistic-labels";
import { SUPPORTED_LOCALES } from "@/lib/i18n/config";
import { getMessages } from "@/lib/i18n/messages";

type ColumnsInput = Parameters<typeof canvasExploreColumns>[0];
const statistic = (operation: string): ColumnsInput =>
  ({
    measures: [],
    statistics: [{ id: "stat", operation }],
  }) as unknown as ColumnsInput;
const columns = (operation: string) =>
  canvasExploreColumns(statistic(operation), []).all;
const labels = (locale: (typeof SUPPORTED_LOCALES)[number]) =>
  getMessages(locale).customDashboards.canvas.statistics;

const measure = (overrides: Partial<DatasetColumn> = {}): DatasetColumn => ({
  id: "stat_density",
  label: "stat_density",
  role: "measure",
  type: "number",
  unit: null,
  nullable: true,
  aggregation: "density",
  additivity: "non-additive",
  semanticType: null,
  ...overrides,
});
const bin = (overrides: Partial<DatasetColumn> = {}): DatasetColumn => ({
  id: "stat_bin",
  label: "stat_bin",
  role: "dimension",
  type: "interval",
  unit: null,
  nullable: false,
  aggregation: null,
  additivity: "unknown",
  semanticType: "distribution-bin",
  dimensionIdentity: JSON.stringify(["statistic", "stat", "_bin"]),
  ...overrides,
});
const table = (cols: readonly DatasetColumn[]): DatasetTable => ({
  id: "data",
  kind: "table",
  columns: cols,
  rows: [],
  metadata: {
    factSource: "event",
    precision: "exact",
    completeness: "complete",
    provenance: "raw",
  },
});

describe("Canvas statistic output labels", () => {
  it("gives distribution outputs human labels instead of field ids", () => {
    expect(columns("density").map(({ id, label }) => [id, label])).toEqual([
      ["stat_bin", "Bin"],
      ["stat_frequency", "Frequency"],
      ["stat_value", "Value"],
      ["stat_density", "Density"],
    ]);
    expect(columns("histogram").map(({ label }) => label)).toEqual([
      "Bin",
      "Frequency",
    ]);
    expect(columns("histogram_2d").map(({ label }) => label)).toEqual([
      "X bin",
      "Y bin",
      "Frequency",
      "Density",
    ]);
    expect(columns("cdf").map(({ label }) => label)).toEqual([
      "Bin",
      "Frequency",
      "Value",
      "Cumulative ratio",
    ]);
    expect(columns("box_summary").map(({ label }) => label)).toEqual([
      "Lower bound",
      "First quartile",
      "Median",
      "Third quartile",
      "Upper bound",
    ]);
  });

  it("keeps the locale-neutral default equal to the English messages", () => {
    expect(labels("en")).toEqual(CANVAS_STATISTIC_DEFAULT_LABELS);
    expect(labels("zh")).toMatchObject({
      density: "密度",
      frequency: "频数",
      bin: "区间",
      value: "数值",
    });
    expect(labels("zh-tw")).toMatchObject({
      density: "密度",
      frequency: "次數",
      bin: "區間",
      value: "數值",
    });
    expect(labels("ja")).toMatchObject({
      density: "密度",
      frequency: "度数",
      bin: "区間",
      value: "値",
    });
  });

  it("recognizes statistic outputs from stable column semantics", () => {
    for (const operation of [
      "histogram",
      "histogram_2d",
      "density",
      "cdf",
      "box_summary",
    ])
      for (const column of columns(operation))
        expect(canvasStatisticOutput(column), column.id).not.toBeNull();
    expect(
      canvasStatisticOutput(measure({ id: "stat_cumulative_ratio" })),
    ).toBe("cumulativeRatio");
    expect(canvasStatisticOutput(measure({ id: "_value" }))).toBeNull();
    expect(canvasStatisticOutput(measure({ id: "stat_total" }))).toBeNull();
    expect(canvasStatisticOutput(measure({ aggregation: "sum" }))).toBeNull();
    expect(canvasStatisticOutput(measure({ aggregation: null }))).toBeNull();
    expect(canvasStatisticOutput(bin())).toBe("bin");
    expect(canvasStatisticOutput(bin({ semanticType: null }))).toBeNull();
    expect(
      canvasStatisticOutput(bin({ dimensionIdentity: undefined })),
    ).toBeNull();
    expect(canvasStatisticOutput(bin({ dimensionIdentity: "{" }))).toBeNull();
    expect(
      canvasStatisticOutput(
        bin({ dimensionIdentity: JSON.stringify(["visit", "country"]) }),
      ),
    ).toBeNull();
    expect(
      canvasStatisticOutput(
        bin({ dimensionIdentity: JSON.stringify(["statistic", "s", "_x"]) }),
      ),
    ).toBeNull();
  });

  it("localizes generated labels and keeps explicit ones", () => {
    const zh = labels("zh");
    expect(canvasStatisticColumnLabel(measure(), zh)).toBe("密度");
    expect(canvasStatisticColumnLabel(measure({ label: "Density" }), zh)).toBe(
      "密度",
    );
    expect(
      canvasStatisticColumnLabel(measure({ label: "Run density" }), zh),
    ).toBe("Run density");
    expect(
      canvasStatisticColumnLabel(measure({ aggregation: "sum" }), zh),
    ).toBe("stat_density");
  });

  it("relabels datasets for display without copying unchanged ones", () => {
    const other = table([measure({ aggregation: "sum", id: "views" })]);
    const unchanged = [other] as const;
    expect(localizeCanvasStatisticLabels(unchanged, labels("zh"))).toBe(
      unchanged,
    );
    const stats = table(columns("density"));
    const input = [stats, other];
    for (const locale of SUPPORTED_LOCALES) {
      const output = localizeCanvasStatisticLabels(input, labels(locale));
      // English already carries the server's default labels.
      if (locale === "en") expect(output).toBe(input);
      else expect(output).not.toBe(input);
      expect(output[1]).toBe(other);
      expect(output[0]!.rows).toBe(stats.rows);
      expect(output[0]!.columns.map(({ label }) => label)).toEqual([
        labels(locale).bin,
        labels(locale).frequency,
        labels(locale).value,
        labels(locale).density,
      ]);
      expect(output[0]!.columns.map(({ id }) => id)).toEqual(
        stats.columns.map(({ id }) => id),
      );
    }
    expect(stats.columns[3]!.label).toBe("Density");
  });
});
