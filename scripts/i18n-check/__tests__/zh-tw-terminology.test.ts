import path from "node:path";

import { describe, expect, it } from "vitest";

import { WIDGET_EMBED_MESSAGES } from "../../../src/lib/widgets/embed-messages";
import type { NodeInfo } from "../types";
import { collectNodes, readYaml } from "../yaml";
import { findZhTwTerminologyIssues } from "../zh-tw-terminology";

describe("Finding 2: zh-TW terminology normalization and CI guard", () => {
  it("flags Mainland Chinese terminology leaks", () => {
    const sample = new Map<string, string>([
      ["a.data", "查看數據趨勢"],
      ["a.default", "恢復默認設定"],
      ["a.server", "連接到服務器"],
      ["a.serverSide", "服務端渲染"],
      ["a.client", "客戶端快取"],
      ["a.online", "目前在線人數"],
      ["a.viewport", "視口寬度與響應式斷點"],
      ["a.bandwidth", "分類（帶寬）"],
      ["a.mobile", "行動端介面"],
      ["a.troubleshoot", "排查錯誤日誌"],
      ["a.scheduled", "定時任務"],
    ]);

    const issues = findZhTwTerminologyIssues(sample);
    const flaggedKeys = new Set(issues.map((issue) => issue.key));
    for (const key of sample.keys()) {
      expect(flaggedKeys.has(key), `expected ${key} to be flagged`).toBe(true);
    }
  });

  it("allows valid Taiwan zh-TW usages without false positives", () => {
    const valid = new Map<string, string>([
      ["ok.client", "用戶端應用程式"],
      ["ok.endpoint", "服務端點 URL"],
      ["ok.codes", "國家代碼、幣別代碼、錯誤代碼"],
      ["ok.click", "點擊事件與連結點擊"],
      ["ok.fixedTime", "固定時間範圍與設定時間"],
      ["ok.sideBySide", "並排查看資料"],
      ["ok.breakpoint", "回應式中斷點"],
    ]);

    expect(findZhTwTerminologyIssues(valid)).toEqual([]);
  });

  it("passes with zero terminology issues on src/i18n/zh-tw.yaml and uses Taiwan phrasing for band scale and live widget", async () => {
    const zhTwPath = path.resolve(process.cwd(), "src/i18n/zh-tw.yaml");
    const parsed = await readYaml(zhTwPath);
    const nodes = new Map<string, NodeInfo>();
    const leaves = new Map<string, string>();
    collectNodes(parsed, [], nodes, leaves);

    expect(findZhTwTerminologyIssues(leaves)).toEqual([]);
    expect(leaves.get("customDashboards.canvas.spec.scales.band")).toBe(
      "分類（區間帶）",
    );
    expect(WIDGET_EMBED_MESSAGES["zh-tw"].liveOnline).toBe("人在線上");
  });
});
