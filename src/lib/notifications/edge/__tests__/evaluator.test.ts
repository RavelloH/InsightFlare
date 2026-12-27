import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  compareThreshold,
  evaluateNotificationRule,
} from "@/lib/notifications/edge/evaluator";
import type { NotificationRule } from "@/lib/notifications/edge/rule-store";

const loadDailyReportData = vi.hoisted(() => vi.fn());
const loadReportData = vi.hoisted(() => vi.fn());
const loadConditionMetric = vi.hoisted(() => vi.fn());
const loadCumulativeMetricValue = vi.hoisted(() => vi.fn());
const loadSiteInfo = vi.hoisted(() => vi.fn());
const loadSiteLastSeenAt = vi.hoisted(() => vi.fn());

vi.mock("@/lib/notifications/edge/report-data", () => ({
  loadDailyReportData,
  loadReportData,
  loadCumulativeMetricValue,
  loadSiteInfo,
  loadSiteLastSeenAt,
  cleanTimezone: (value?: string) => value ?? "UTC",
  loadOverviewAggregate: vi.fn(),
  partsInTimezone: vi.fn(),
  zonedTimeToUtcMs: vi.fn(),
}));
vi.mock("@/lib/notifications/edge/metric-data", () => ({
  loadConditionMetric,
  metricWindowFor: vi.fn(() => ({})),
}));

function rule(input: Partial<NotificationRule> = {}): NotificationRule {
  return {
    id: "rule-1",
    teamId: "team-1",
    siteId: "site-1",
    name: "Rule",
    description: "",
    type: "threshold",
    enabled: true,
    schedule: { kind: "interval", everyMinutes: 60 },
    condition: {},
    recipient: { mode: "team_admins" },
    state: {},
    lastCheckedAt: null,
    lastTriggeredAt: null,
    nextRunAt: null,
    cooldownUntil: null,
    createdByUserId: "user-1",
    createdAt: 1,
    updatedAt: 1,
    ...input,
  };
}

function envWithSite() {
  return {
    DB: {
      prepare: vi.fn(() => ({
        bind: vi.fn(() => ({
          first: vi.fn(() =>
            Promise.resolve({ name: "Example", domain: "example.com" }),
          ),
        })),
      })),
    },
  };
}

describe("notification evaluator", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    loadSiteInfo.mockResolvedValue({
      name: "Example",
      domain: "example.com",
      teamId: "team-1",
    });
  });

  it("returns a triggered draft for test rules", async () => {
    const result = await evaluateNotificationRule(
      {} as never,
      rule({ type: "test" }),
      100,
    );

    expect(result.status).toBe("triggered");
    if (result.status === "triggered") {
      expect(result.message.type).toBe("test");
      expect(result.message.requiresAttention).toBe(false);
    }
  });

  it("builds a daily report draft from report data", async () => {
    loadReportData.mockResolvedValue({
      siteName: "Example",
      siteDomain: "example.com",
      reportType: "daily",
      range: { from: 10, to: 20, label: "2026-06-29" },
      metrics: { views: 3820, visitors: 1240, sessions: 1510 },
      topPages: [{ path: "/", views: 1200 }],
      topReferrers: [{ referrer: "Google", visits: 520 }],
    });

    const result = await evaluateNotificationRule(
      {} as never,
      rule({
        type: "report",
        condition: { reportType: "daily" },
        schedule: { kind: "daily", time: "08:00", timezone: "Asia/Shanghai" },
      }),
      100,
    );

    expect(result.status).toBe("triggered");
    if (result.status === "triggered") {
      expect(result.message.type).toBe("report");
      expect(result.message.summary).toContain("1,240 visitors");
      expect(result.message.bodyText).toContain("Top Pages");
    }
  });

  it("builds report drafts for non-daily report types", async () => {
    loadReportData.mockResolvedValue({
      siteName: "Example",
      siteDomain: "example.com",
      reportType: "monthly",
      range: { from: 10, to: 20, label: "2026-05" },
      metrics: { views: 3820, visitors: 1240, sessions: 1510 },
      topPages: [],
      topReferrers: [],
    });

    const result = await evaluateNotificationRule(
      {} as never,
      rule({
        type: "report",
        condition: { reportType: "monthly" },
        schedule: {
          kind: "monthly",
          time: "08:00",
          timezone: "UTC",
          dayOfMonth: 1,
        },
      }),
      100,
    );

    expect(result.status).toBe("triggered");
    if (result.status === "triggered") {
      expect(result.message.data?.reportType).toBe("monthly");
      expect(result.message.title).toContain("monthly traffic report");
    }
  });

  it("triggers threshold rules when the metric matches", async () => {
    loadConditionMetric.mockResolvedValue({
      value: 1240,
      sample: 1240,
      range: { from: 1, to: 2 },
    });

    const result = await evaluateNotificationRule(
      envWithSite() as never,
      rule({
        condition: {
          metric: "visitors",
          window: "last_1h",
          operator: ">=",
          value: 1000,
          cooldownMinutes: 360,
        },
      }),
      1000,
    );

    expect(result.status).toBe("triggered");
    if (result.status === "triggered") {
      expect(result.message.type).toBe("threshold");
      expect(result.message.severity).toBe("warning");
      expect(result.cooldownUntil).toBe(22600);
      expect(result.state?.threshold).toMatchObject({
        lastTriggerKey: expect.stringContaining("threshold|"),
      });
    }
  });

  it("does not repeat threshold triggers for the same evaluated window", async () => {
    loadConditionMetric.mockResolvedValue({
      value: 1240,
      sample: 1240,
      range: { from: 1, to: 2 },
    });

    const result = await evaluateNotificationRule(
      envWithSite() as never,
      rule({
        condition: {
          metric: "visitors",
          window: "last_1h",
          operator: ">=",
          value: 1000,
        },
        state: {
          threshold: {
            lastTriggerKey: "threshold|all|visitors:last_1h:>=:1000:1:2",
          },
        },
      }),
      1000,
    );

    expect(result).toMatchObject({
      status: "checked",
      triggered: false,
    });
  });

  it("returns checked when threshold rules do not match", async () => {
    loadConditionMetric.mockResolvedValue({
      value: 50,
      sample: 50,
      range: { from: 1, to: 2 },
    });

    const result = await evaluateNotificationRule(
      envWithSite() as never,
      rule({
        condition: {
          metric: "views",
          window: "last_24h",
          operator: ">",
          value: 100,
        },
      }),
      1000,
    );

    expect(result).toMatchObject({
      status: "checked",
      triggered: false,
    });
  });

  it("skips invalid threshold configuration", async () => {
    const result = await evaluateNotificationRule(
      envWithSite() as never,
      rule({
        condition: {
          metric: "unknown",
          window: "last_1h",
          operator: ">=",
          value: 1000,
        },
      }),
      1000,
    );

    expect(result).toMatchObject({
      status: "skipped",
      reason: "invalid_metric",
    });
  });

  it("skips health rules without a site", async () => {
    const result = await evaluateNotificationRule(
      {} as never,
      rule({
        type: "health",
        siteId: null,
        condition: { check: "no_data", hours: 12 },
      }),
      1000,
    );

    expect(result).toMatchObject({
      status: "skipped",
      reason: "missing_site_id",
    });
  });

  it("triggers health when no history exists", async () => {
    loadSiteLastSeenAt.mockResolvedValue(null);

    const result = await evaluateNotificationRule(
      envWithSite() as never,
      rule({
        type: "health",
        condition: { check: "no_data", hours: 12 },
      }),
      1000,
    );

    expect(result.status).toBe("triggered");
    if (result.status === "triggered") {
      expect(result.message.type).toBe("health");
      expect(result.message.severity).toBe("critical");
    }
  });

  it("does not trigger health when data is recent", async () => {
    loadSiteLastSeenAt.mockResolvedValue(900);

    const result = await evaluateNotificationRule(
      envWithSite() as never,
      rule({
        type: "health",
        condition: { check: "no_data", hours: 1 },
      }),
      1000,
    );

    expect(result).toMatchObject({
      status: "checked",
      triggered: false,
    });
  });

  it("compares supported threshold operators", () => {
    expect(compareThreshold(10, ">", 9)).toBe(true);
    expect(compareThreshold(10, ">=", 10)).toBe(true);
    expect(compareThreshold(10, "<", 11)).toBe(true);
    expect(compareThreshold(10, "<=", 10)).toBe(true);
  });

  it("triggers milestone rules once per crossed bucket", async () => {
    loadCumulativeMetricValue.mockResolvedValue(2500);

    const result = await evaluateNotificationRule(
      envWithSite() as never,
      rule({
        type: "milestone",
        condition: { metric: "visitors", step: 1000 },
        state: { milestone: { visitors: { lastBucket: 1000 } } },
      }),
      1000,
    );

    expect(result.status).toBe("triggered");
    if (result.status === "triggered") {
      expect(result.state?.milestone).toMatchObject({
        visitors: { lastBucket: 2000 },
      });
    }
  });

  it("triggers change rules against the previous period", async () => {
    loadConditionMetric.mockResolvedValueOnce({
      value: 200,
      sample: 200,
      range: { from: 2, to: 3 },
    });
    loadConditionMetric.mockResolvedValueOnce({
      value: 100,
      sample: 100,
      range: { from: 1, to: 2 },
    });

    const result = await evaluateNotificationRule(
      envWithSite() as never,
      rule({
        type: "change",
        condition: {
          any: [
            {
              metric: "visitors",
              window: "last_24h",
              mode: "percent",
              operator: ">=",
              value: 50,
            },
          ],
        },
      }),
      1000,
    );

    expect(result.status).toBe("triggered");
    if (result.status === "triggered") {
      expect(result.message.type).toBe("change");
      expect(result.message.data?.change).toBe(100);
      expect(result.state?.change).toMatchObject({
        lastTriggerKey: expect.stringContaining("change|"),
      });
    }
  });

  it("does not repeat change triggers for the same compared windows", async () => {
    loadConditionMetric.mockResolvedValueOnce({
      value: 200,
      sample: 200,
      range: { from: 2, to: 3 },
    });
    loadConditionMetric.mockResolvedValueOnce({
      value: 100,
      sample: 100,
      range: { from: 1, to: 2 },
    });

    const result = await evaluateNotificationRule(
      envWithSite() as never,
      rule({
        type: "change",
        condition: {
          any: [
            {
              metric: "visitors",
              window: "last_24h",
              mode: "percent",
              operator: ">=",
              value: 50,
            },
          ],
        },
        state: {
          change: {
            lastTriggerKey:
              "change|any|visitors:last_24h:percent:>=:50:2:3:1:2",
          },
        },
      }),
      1000,
    );

    expect(result).toMatchObject({
      status: "checked",
      triggered: false,
    });
  });

  it("skips site-scoped rules before loading site data when site team mismatches rule team", async () => {
    loadSiteInfo.mockResolvedValue({
      name: "Victim Site",
      domain: "victim.test",
      teamId: "team-victim",
    });

    const rules: NotificationRule[] = [
      rule({
        type: "report",
        teamId: "team-other",
        siteId: "site-victim",
        condition: { reportType: "daily" },
      }),
      rule({
        type: "threshold",
        teamId: "team-other",
        siteId: "site-victim",
        condition: {
          metric: "visitors",
          window: "last_1h",
          operator: ">=",
          value: 1,
        },
      }),
      rule({
        type: "change",
        teamId: "team-other",
        siteId: "site-victim",
        condition: {
          metric: "visitors",
          window: "last_24h",
          mode: "percent",
          operator: ">=",
          value: 10,
        },
      }),
      rule({
        type: "milestone",
        teamId: "team-other",
        siteId: "site-victim",
        condition: { metric: "visitors", step: 100 },
      }),
      rule({
        type: "health",
        teamId: "team-other",
        siteId: "site-victim",
        condition: { check: "no_data", hours: 12 },
      }),
      rule({
        type: "test",
        teamId: "team-other",
        siteId: "site-victim",
      }),
    ];

    for (const candidate of rules) {
      const result = await evaluateNotificationRule(
        {} as never,
        candidate,
        1000,
      );
      expect(result).toEqual({
        status: "skipped",
        reason: "site_team_mismatch",
      });
    }

    expect(loadReportData).not.toHaveBeenCalled();
    expect(loadConditionMetric).not.toHaveBeenCalled();
    expect(loadCumulativeMetricValue).not.toHaveBeenCalled();
    expect(loadSiteLastSeenAt).not.toHaveBeenCalled();
  });

  it("skips rules with a missing site and allows team-scoped rules without siteId", async () => {
    loadSiteInfo.mockResolvedValueOnce(null);
    const missingSite = await evaluateNotificationRule(
      {} as never,
      rule({
        type: "health",
        teamId: "team-1",
        siteId: "site-deleted",
        condition: { check: "no_data", hours: 12 },
      }),
      1000,
    );
    expect(missingSite).toEqual({
      status: "skipped",
      reason: "site_not_found",
    });
    expect(loadSiteLastSeenAt).not.toHaveBeenCalled();

    loadSiteInfo.mockClear();
    const teamScopedTest = await evaluateNotificationRule(
      {} as never,
      rule({
        type: "test",
        teamId: "team-1",
        siteId: null,
      }),
      1000,
    );
    expect(teamScopedTest.status).toBe("triggered");
    expect(loadSiteInfo).not.toHaveBeenCalled();
  });

  describe("version 2 conditions", () => {
    const reading = (value: number, sample = value) => ({
      value,
      sample,
      range: { from: 1, to: 2 },
    });
    const v2 = (
      condition: Record<string, unknown>,
      root: Record<string, unknown> = {},
    ) => ({
      version: 2,
      timezone: "UTC",
      combinator: "all",
      repeat: "after_recovery",
      cooldownMinutes: 0,
      conditions: [
        {
          metric: "visitors",
          window: { kind: "rolling", hours: 6 },
          compare: "previous_period",
          mode: "percent",
          operator: "<=",
          value: -50,
          minSample: 20,
          ...condition,
        },
      ],
      ...root,
    });
    const check = (
      condition: Record<string, unknown>,
      state: Record<string, unknown> = {},
      now = 1000,
      type: NotificationRule["type"] = "change",
    ) =>
      evaluateNotificationRule(
        {} as never,
        rule({ type, condition, state }),
        now,
      );

    it("reports once, stays quiet while it lasts, and reports again after recovery", async () => {
      loadConditionMetric
        .mockResolvedValueOnce(reading(40))
        .mockResolvedValueOnce(reading(100));
      const first = await check(v2({}));
      expect(first).toMatchObject({
        status: "triggered",
        cooldownUntil: null,
        state: { change: { active: true, notifiedAt: 1000 } },
      });
      const active = first.status === "triggered" ? first.state! : {};

      loadConditionMetric
        .mockResolvedValueOnce(reading(30))
        .mockResolvedValueOnce(reading(100));
      const again = await check(v2({}), active, 2000);
      expect(again).toMatchObject({
        status: "checked",
        data: { duplicate: true },
      });
      expect(again).not.toHaveProperty("state");

      loadConditionMetric
        .mockResolvedValueOnce(reading(90))
        .mockResolvedValueOnce(reading(100));
      const recovered = await check(v2({}), active, 3000);
      expect(recovered).toMatchObject({
        status: "checked",
        state: { change: { active: false, notifiedAt: 1000 } },
      });

      loadConditionMetric
        .mockResolvedValueOnce(reading(40))
        .mockResolvedValueOnce(reading(100));
      await expect(
        check(
          v2({}),
          recovered.status === "checked" ? recovered.state! : {},
          4000,
        ),
      ).resolves.toMatchObject({ status: "triggered" });
    });

    it("waits for the cooldown after a recovery, then reports what still holds", async () => {
      const condition = v2({}, { cooldownMinutes: 60 });
      const state = { change: { active: false, notifiedAt: 1000 } };
      loadConditionMetric.mockImplementation(async () =>
        reading(loadConditionMetric.mock.calls.length % 2 === 1 ? 40 : 100),
      );
      const waiting = await check(condition, state, 2000);
      expect(waiting).toMatchObject({
        status: "checked",
        data: { coolingDownUntil: 4600 },
      });
      expect(waiting).not.toHaveProperty("state");
      await expect(check(condition, state, 4600)).resolves.toMatchObject({
        status: "triggered",
      });
    });

    it("ignores changes of a small sample without calling them a recovery", async () => {
      loadConditionMetric
        .mockResolvedValueOnce(reading(2))
        .mockResolvedValueOnce(reading(19));
      const result = await check(v2({}), { change: { active: true } });
      expect(result).toMatchObject({
        status: "checked",
        data: { sampleTooSmall: true, triggered: false },
      });
      expect(result).not.toHaveProperty("state");

      // The larger of both periods counts.
      loadConditionMetric
        .mockResolvedValueOnce(reading(0))
        .mockResolvedValueOnce(reading(20));
      await expect(check(v2({}))).resolves.toMatchObject({
        status: "triggered",
      });
    });

    it("lets one clear miss end an incident only when all conditions are needed", async () => {
      const two = (combinator: string) => {
        const base = v2({}, { combinator });
        return {
          ...base,
          conditions: [base.conditions[0], base.conditions[0]],
        };
      };
      // The first condition clearly does not match, the second has no traffic.
      const read = () => {
        for (const value of [90, 100, 1, 2]) {
          loadConditionMetric.mockResolvedValueOnce(reading(value));
        }
      };
      const active = { change: { active: true, notifiedAt: 1 } };
      read();
      await expect(check(two("all"), active)).resolves.toMatchObject({
        status: "checked",
        state: { change: { active: false } },
      });
      read();
      expect(await check(two("any"), active)).not.toHaveProperty("state");
    });

    it("counts a start from zero as a rise of 100 percent", async () => {
      loadConditionMetric
        .mockResolvedValueOnce(reading(500))
        .mockResolvedValueOnce(reading(0));
      await expect(
        check(v2({ operator: ">=", value: 100 })),
      ).resolves.toMatchObject({
        status: "triggered",
        data: { change: 100, previous: 0 },
      });
      loadConditionMetric.mockResolvedValue(reading(0));
      await expect(
        check(v2({ operator: ">=", value: 1, minSample: 0 })),
      ).resolves.toMatchObject({ status: "checked", data: { change: 0 } });
    });

    it("names the condition that matched and never shows the filter", async () => {
      loadConditionMetric
        .mockResolvedValueOnce(reading(1))
        .mockResolvedValueOnce(reading(72.5, 300));
      const base = {
        window: { kind: "rolling", hours: 6 },
        compare: "value",
        operator: ">",
      };
      const result = await check(
        {
          ...v2({}, { combinator: "any" }),
          conditions: [
            { ...base, metric: "events", eventName: "signup", value: 10 },
            {
              ...base,
              metric: "bounceRate",
              value: 60,
              filter: {
                filterDslVersion: 1,
                filterDsl: 'page.path eq "/secret"',
              },
            },
          ],
        },
        {},
        1000,
        "threshold",
      );
      expect(result).toMatchObject({
        status: "triggered",
        data: {
          metric: "bounceRate",
          window: "last_6h",
          filtered: true,
          value: 72.5,
          ruleName: "Rule",
        },
      });
      expect(JSON.stringify(result)).not.toContain("/secret");
      expect(JSON.stringify(result)).toContain("72.5%");
    });

    it("skips a rule whose saved filter is no longer valid", async () => {
      await expect(
        check(v2({ filter: { filterDslVersion: 1, filterDsl: "gone eq" } })),
      ).resolves.toEqual({ status: "skipped", reason: "invalid_filter" });
      expect(loadConditionMetric).not.toHaveBeenCalled();
    });
  });

  it("only records the total on the first milestone check", async () => {
    loadCumulativeMetricValue.mockResolvedValue(2500);
    const first = await evaluateNotificationRule(
      {} as never,
      rule({
        type: "milestone",
        condition: { metric: "visitors", step: 1000 },
      }),
      1000,
    );
    expect(first).toMatchObject({
      status: "checked",
      state: { milestone: { visitors: { lastBucket: 2000 } } },
    });
  });

  it("reports the first milestone of a rule an older version already checked", async () => {
    loadCumulativeMetricValue.mockResolvedValue(1100);
    const check = (state: Record<string, unknown>) =>
      evaluateNotificationRule(
        {} as never,
        rule({
          type: "milestone",
          condition: { metric: "visitors", step: 1000 },
          lastCheckedAt: 500,
          state,
        }),
        1000,
      );
    await expect(check({})).resolves.toMatchObject({
      status: "triggered",
      state: { milestone: { visitors: { lastBucket: 1000 } } },
    });
    // The state of a rule whose condition was just edited.
    await expect(check({ milestone: {} })).resolves.toMatchObject({
      status: "checked",
    });
  });
});
