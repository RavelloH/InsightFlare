import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { intervalDisabledReason } from "@/components/dashboard/shell/dashboard-header-controls/range";
import { allowedIntervalsForRange } from "@/lib/dashboard/query-state";
import { type Locale, SUPPORTED_LOCALES } from "@/lib/i18n/config";
import { getMessages } from "@/lib/i18n/messages";

const RECENCY_PATTERNS = [/\blast\b/i, /最近/, /過去/];

const SYSTEM_PERFORMANCE_LABELS: Record<Locale, string> = {
  en: "System Performance",
  zh: "系统性能",
  "zh-tw": "系統效能",
  ja: "システムパフォーマンス",
};

const FOUR_DATASET_PATTERNS: Record<Locale, RegExp> = {
  en: /\bfour\b/i,
  zh: /四个/,
  "zh-tw": /四個/,
  ja: /4/,
};

function parseDefaultAnalyticsEngineBindings(toml: string): string[] {
  const bindings: string[] = [];
  let inDefaultAnalyticsEngineBlock = false;

  for (const rawLine of toml.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;

    if (line.startsWith("[")) {
      inDefaultAnalyticsEngineBlock = line === "[[analytics_engine_datasets]]";
      continue;
    }

    if (inDefaultAnalyticsEngineBlock) {
      const match = /^binding\s*=\s*"([^"]+)"/.exec(line);
      if (match) {
        bindings.push(match[1]);
      }
    }
  }

  return bindings;
}

describe("i18n copy accuracy", () => {
  it("describes day and week interval limits by duration rather than recency across all locales", () => {
    const historicalFrom = Date.UTC(2024, 0, 1);
    const historicalTo = Date.UTC(2024, 0, 15);
    const allowed = allowedIntervalsForRange(historicalFrom, historicalTo);

    expect(allowed).toContain("day");
    expect(allowed).toContain("week");

    for (const locale of SUPPORTED_LOCALES) {
      const messages = getMessages(locale);
      const dayReason = intervalDisabledReason(messages, "day");
      const weekReason = intervalDisabledReason(messages, "week");

      expect(dayReason).toContain("90");
      expect(weekReason).toContain("12");

      for (const pattern of RECENCY_PATTERNS) {
        expect(dayReason).not.toMatch(pattern);
        expect(weekReason).not.toMatch(pattern);
      }
    }
  });

  it("matches the four default Analytics Engine datasets and System Performance usage across all locales", () => {
    const wranglerPath = path.resolve(process.cwd(), "wrangler.toml");
    const wranglerToml = readFileSync(wranglerPath, "utf8");
    const bindings = parseDefaultAnalyticsEngineBindings(wranglerToml);

    expect(bindings).toHaveLength(4);
    expect(bindings).toContain("INVOCATION_METRICS");

    for (const locale of SUPPORTED_LOCALES) {
      const messages = getMessages(locale);
      const description = messages.systemSettings.analyticsEngineDescription;
      const datasetStep = messages.systemSettings.analyticsEngineGuideSteps[1];

      expect(description).toContain(SYSTEM_PERFORMANCE_LABELS[locale]);
      expect(datasetStep).toMatch(FOUR_DATASET_PATTERNS[locale]);
      expect(datasetStep).toMatch(/Invocation Metrics|呼叫指標/);
    }
  });

  it("aligns Traffic Patterns, Insights, and Notification Center copy across all locales", () => {
    for (const locale of SUPPORTED_LOCALES) {
      const messages = getMessages(locale);

      // Distinct schedule heading vs time field label
      expect(messages.insights.settings.scheduleTitle).not.toBe(
        messages.insights.settings.time,
      );

      // Fullwidth punctuation in CJK locales
      if (locale === "en") {
        expect(messages.trafficPatterns.sessionsNoun).toBe("sessions");
        expect(messages.trafficPatterns.viewsNoun).toBe("views");
        expect(messages.trafficPatterns.sessions).toBe("Sessions");
        expect(messages.trafficPatterns.views).toBe("Views");
        expect(messages.trafficPatterns.percentagePoints).toBe("{value} pp");
        expect(messages.trafficPatterns.comparisonDetail).toBe(
          "{label}: {value}",
        );
        expect(messages.insights.settings.timeWithZone).toBe(
          "{time} ({timeZone})",
        );
        expect(messages.notificationCenter.deliveryStatus).toBe(
          "{channel}: {status}",
        );
        expect(messages.notificationCenter.deliveryStatusWithReason).toBe(
          "{channel}: {status}, {reason}",
        );
      } else {
        expect(messages.trafficPatterns.percentagePoints).not.toContain("pp");
        expect(messages.trafficPatterns.comparisonDetail).toBe(
          "{label}：{value}",
        );
        expect(messages.insights.settings.timeWithZone).toBe(
          "{time}（{timeZone}）",
        );
        expect(messages.notificationCenter.deliveryStatus).toBe(
          "{channel}：{status}",
        );
        expect(
          messages.notificationCenter.deliveryStatusWithReason,
        ).not.toContain(": ");
        expect(
          messages.notificationCenter.deliveryStatusWithReason,
        ).not.toContain(", ");
      }
    }

    const zh = getMessages("zh");
    expect(zh.trafficPatterns.unplaced).toContain("{count} 条");
    expect(zh.insights.handling.ignoredBy).toContain("{name} 于 {time}");
    expect(zh.insights.handling.normalBy).toContain("{name} 于 {time}");

    const zhTw = getMessages("zh-tw");
    expect(zhTw.trafficPatterns.unplaced).toContain("{count} 筆");
    expect(zhTw.insights.handling.ignoredBy).toContain("{name} 於 {time}");
    expect(zhTw.insights.handling.normalBy).toContain("{name} 於 {time}");

    const ja = getMessages("ja");
    expect(ja.insights.handling.ignoredAt).not.toContain("さん");
    expect(ja.insights.handling.normalAt).not.toContain("さん");
    expect(ja.insights.changes.important).not.toBe("重要に変更");
    expect(ja.insights.filters.category).toBe("カテゴリ");
    expect(ja.insights.filters.all).toBe("すべてのカテゴリ");
    expect(ja.teamManagement.notifications.insight.offHint).toContain("無効");
    expect(ja.teamManagement.notifications.insight.turnOn).toBe("有効にする");
    expect(ja.teamManagement.notifications.insight.turnOnFailed).toContain(
      "有効",
    );
    expect(ja.trafficPatterns.todayHigher).toContain("です。");
    expect(ja.trafficPatterns.todayUsual).toContain("です。");
    expect(ja.trafficPatterns.todayLower).toContain("です。");
    expect(ja.trafficPatterns.averageNote).toContain("1時間");
  });
});
