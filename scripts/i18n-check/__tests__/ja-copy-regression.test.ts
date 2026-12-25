import path from "node:path";

import { beforeAll, describe, expect, it } from "vitest";

import { productUiLabels } from "../../../packages/product-ui/src/labels/generated";
import { WIDGET_EMBED_MESSAGES } from "../../../src/lib/widgets/embed-messages";
import type { NodeInfo } from "../types";
import { collectNodes, readYaml } from "../yaml";

describe("Finding 3: Japanese copy quality and consistency", () => {
  const leaves = new Map<string, string>();

  beforeAll(async () => {
    const jaPath = path.resolve(process.cwd(), "src/i18n/ja.yaml");
    const parsed = await readYaml(jaPath);
    const nodes = new Map<string, NodeInfo>();
    collectNodes(parsed, [], nodes, leaves);
  });

  it("retains the periods() expression help example", () => {
    const examples = leaves.get("filterBuilder.expressionHelpContextExamples");
    expect(examples).toContain(
      "periods(EVENT, 1w) { count($items) gte 3 } exists",
    );
  });

  it("uses natural Japanese word order in milestone notifications", () => {
    for (const key of [
      "notificationEmail.milestone.subject",
      "notificationEmail.milestone.title",
      "notificationEmail.milestone.summary",
    ]) {
      const value = leaves.get(key) ?? "";
      const metricIndex = value.indexOf("{metric}");
      const bucketIndex = value.indexOf("{bucket}");
      expect(metricIndex, `${key} should include {metric}`).toBeGreaterThan(-1);
      expect(bucketIndex, `${key} should include {bucket}`).toBeGreaterThan(-1);
      expect(
        metricIndex,
        `${key} should place {metric} before {bucket}`,
      ).toBeLessThan(bucketIndex);
    }
  });

  it("contains zero stray spaces after Japanese full-width periods", () => {
    const offenders: string[] = [];
    for (const [key, value] of leaves) {
      if (/。 /.test(value)) {
        offenders.push(key);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("uses consistent katakana for ブラウザー and パラメーター", () => {
    const offenders: string[] = [];
    for (const [key, value] of leaves) {
      if (/ブラウザ(?!ー)/.test(value) || /パラメータ(?!ー)/.test(value)) {
        offenders.push(key);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("uses concise Japanese dashboard labels and consistent widget/product-ui labels", () => {
    expect(leaves.get("common.operatingSystem")).toBe("OS");
    expect(leaves.get("funnels.convertedSessions")).toBe("達成セッション数");
    expect(leaves.get("funnels.convertedVisitors")).toBe("達成訪問者数");
    expect(WIDGET_EMBED_MESSAGES.ja.viewsPerSession).toBe(
      "ページビュー / セッション",
    );
    expect(productUiLabels.ja.funnelVisualization.sessions.converted).toBe(
      "達成セッション数",
    );
    expect(productUiLabels.ja.funnelVisualization.visitors.converted).toBe(
      "達成訪問者数",
    );
  });
});
