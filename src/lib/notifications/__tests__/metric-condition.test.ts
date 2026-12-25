import { describe, expect, it } from "vitest";

import {
  type MetricRuleType,
  metricWindowKey,
  readMetricRuleCondition,
  rollingHoursFromKey,
} from "@/lib/notifications/metric-condition";

const item = {
  metric: "visitors",
  window: { kind: "rolling", hours: 24 },
  compare: "value",
  operator: ">=",
  value: 100,
};
const changeItem = { ...item, compare: "previous_period", mode: "percent" };
const root = (conditions: unknown, extra: Record<string, unknown> = {}) => ({
  version: 2,
  timezone: "Asia/Shanghai",
  combinator: "all",
  conditions,
  ...extra,
});
function reason(raw: Record<string, unknown>, type: MetricRuleType) {
  const result = readMetricRuleCondition(type, raw);
  return result.ok ? "ok" : result.reason;
}

describe("metric rule conditions", () => {
  it("converts every shape saved before version 2 without changing it", () => {
    const legacy = {
      metric: "views",
      window: "yesterday",
      operator: "<",
      value: "5",
    };
    const converted = {
      metric: "views",
      window: { kind: "previous", unit: "day" },
      compare: "value",
      operator: "<",
      value: 5,
      minSample: 0,
    };
    for (const [raw, combinator] of [
      [legacy, "all"],
      [{ all: [legacy] }, "all"],
      [{ any: [legacy] }, "any"],
      [{ conditions: [legacy], combinator: "any" }, "any"],
      [{ conditions: [legacy], operator: "any" }, "any"],
    ] as const) {
      expect(
        readMetricRuleCondition(
          "threshold",
          { ...raw, cooldownMinutes: 90 },
          "Asia/Shanghai",
        ),
      ).toEqual({
        ok: true,
        condition: {
          version: 2,
          timezone: "Asia/Shanghai",
          combinator,
          conditions: [converted],
          repeat: "cooldown",
          cooldownMinutes: 90,
        },
      });
    }
    expect(
      readMetricRuleCondition("change", { ...legacy, mode: "absolute" }),
    ).toMatchObject({
      ok: true,
      condition: {
        timezone: "UTC",
        cooldownMinutes: 0,
        conditions: [{ compare: "previous_period", mode: "absolute" }],
      },
    });
    expect(reason({ all: [] }, "threshold")).toBe("ok");
  });

  it("reports what is wrong with a condition saved before version 2", () => {
    const legacy = {
      metric: "views",
      window: "last_1h",
      operator: ">",
      value: 1,
    };
    expect(reason({ ...legacy, metric: "events" }, "threshold")).toBe(
      "invalid_metric",
    );
    expect(reason({ ...legacy, window: "toString" }, "threshold")).toBe(
      "invalid_window",
    );
    expect(reason({ ...legacy, operator: "=" }, "threshold")).toBe(
      "invalid_operator",
    );
    expect(reason({ ...legacy, value: "many" }, "threshold")).toBe(
      "invalid_value",
    );
    expect(reason(legacy, "change")).toBe("invalid_compare");
  });

  it("survives saved values that cannot become a number", () => {
    const odd = { toString: null, valueOf: null };
    const legacy = {
      metric: "views",
      window: "last_1h",
      operator: ">",
      value: 5,
    };
    expect(reason({ ...legacy, value: odd }, "threshold")).toBe(
      "invalid_value",
    );
    expect(reason({ ...legacy, value: [odd] }, "threshold")).toBe(
      "invalid_value",
    );
    expect(reason({ ...legacy, cooldownMinutes: odd }, "threshold")).toBe("ok");
  });

  it("follows the time zone of the schedule when there is one", () => {
    const timezone = (schedule?: string) => {
      const result = readMetricRuleCondition(
        "threshold",
        root([item]),
        schedule,
      );
      return result.ok ? result.condition.timezone : result.reason;
    };
    expect(timezone("Europe/Berlin")).toBe("Europe/Berlin");
    expect(timezone()).toBe("Asia/Shanghai");
  });

  it("fills in the defaults of a new rule", () => {
    expect(readMetricRuleCondition("change", root([changeItem]))).toEqual({
      ok: true,
      condition: {
        version: 2,
        timezone: "Asia/Shanghai",
        combinator: "all",
        conditions: [{ ...changeItem, minSample: 20 }],
        repeat: "after_recovery",
        cooldownMinutes: 0,
      },
    });
    // A count that must stay small would never reach a minimum sample.
    expect(readMetricRuleCondition("threshold", root([item]))).toMatchObject({
      condition: { conditions: [{ minSample: 0 }] },
    });
    expect(
      readMetricRuleCondition(
        "threshold",
        root([{ ...item, metric: "bounceRate" }]),
      ),
    ).toMatchObject({ condition: { conditions: [{ minSample: 20 }] } });
  });

  it("keeps events, filters and calendar windows", () => {
    const condition = {
      ...changeItem,
      metric: "events",
      eventName: " @purchase ",
      eventSystem: true,
      filter: { filterDslVersion: 1, filterDsl: 'geo.country eq "JP"' },
      window: { kind: "previous", unit: "month" },
      minSample: 0,
    };
    expect(readMetricRuleCondition("change", root([condition]))).toMatchObject({
      condition: { conditions: [{ ...condition, eventName: "@purchase" }] },
    });
    const blank = readMetricRuleCondition(
      "change",
      root([
        { ...changeItem, filter: { filterDslVersion: 1, filterDsl: "  " } },
      ]),
    );
    expect(blank.ok && blank.condition.conditions[0]).not.toHaveProperty(
      "filter",
    );
  });

  it.each([
    ["invalid_condition", { ...root([item]), version: 3 }],
    ["invalid_timezone", root([item], { timezone: "Mars/Base" })],
    ["invalid_condition", root([item], { combinator: "some" })],
    ["invalid_condition", root([])],
    ["invalid_condition", root(Array(6).fill(item))],
    ["invalid_condition", root(["visitors"])],
    ["invalid_repeat", root([item], { repeat: "always" })],
    ["invalid_repeat", root([item], { cooldownMinutes: -1 })],
    ["invalid_metric", root([{ ...item, metric: "revenue" }])],
    ["invalid_event", root([{ ...item, eventName: "signup" }])],
    ["invalid_event", root([{ ...item, metric: "events", eventName: 4 }])],
    ["invalid_event", root([{ ...item, metric: "events", eventSystem: true }])],
    ["invalid_filter", root([{ ...item, filter: "x" }])],
    ["invalid_window", root([{ ...item, window: "last_1h" }])],
    [
      "invalid_window",
      root([{ ...item, window: { kind: "rolling", hours: 745 } }]),
    ],
    [
      "invalid_window",
      root([{ ...item, window: { kind: "previous", unit: "year" } }]),
    ],
    ["invalid_compare", root([changeItem])],
    ["invalid_operator", root([{ ...item, operator: "==" }])],
    ["invalid_value", root([{ ...item, value: "100" }])],
    ["invalid_min_sample", root([{ ...item, minSample: 20 }])],
  ])("rejects %s", (expected, raw) => {
    expect(reason(raw as Record<string, unknown>, "threshold")).toBe(expected);
  });

  it("offers last week only for windows that fit in a week", () => {
    const lastWeek = (window: unknown) =>
      reason(
        root([{ ...changeItem, compare: "same_period_last_week", window }]),
        "change",
      );
    expect(lastWeek({ kind: "rolling", hours: 167 })).toBe("ok");
    expect(lastWeek({ kind: "previous", unit: "day" })).toBe("ok");
    expect(lastWeek({ kind: "rolling", hours: 168 })).toBe("invalid_compare");
    expect(lastWeek({ kind: "previous", unit: "week" })).toBe(
      "invalid_compare",
    );
    expect(reason(root([{ ...changeItem, mode: undefined }]), "change")).toBe(
      "invalid_compare",
    );
  });

  it("names windows the way older messages do", () => {
    expect(metricWindowKey({ kind: "rolling", hours: 1 })).toBe("last_1h");
    expect(metricWindowKey({ kind: "previous", unit: "day" })).toBe(
      "yesterday",
    );
    expect(metricWindowKey({ kind: "previous", unit: "week" })).toBe(
      "previous_week",
    );
    expect(rollingHoursFromKey("last_72h")).toBe(72);
    expect(rollingHoursFromKey("yesterday")).toBeNull();
  });
});
