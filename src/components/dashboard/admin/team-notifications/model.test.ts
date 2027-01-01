import { describe, expect, it } from "vitest";

import {
  browserDefaultTimeZone,
  buildRulePayload,
  conditionErrorText,
  conditionForMetric,
  conditionLabel,
  conditionsForType,
  conditionUnit,
  cooldownLabel,
  defaultMetricCondition,
  defaultName,
  defaultRecipientUserIds,
  EMPTY_FORM,
  formatRunAt,
  formConditionError,
  formForType,
  formFromDescription,
  hasBlankNumbers,
  inferFormFromRule,
  isCoolingDown,
  isReportType,
  isScheduleKind,
  lateInsightSites,
  memberName,
  nextConditionId,
  nextRunLabel,
  previewSummary,
  recipientLabel,
  recipientsWithLimits,
  recipientTextFromForm,
  refusedConditionText,
  REPORT_TYPES,
  ruleSiteLabel,
  ruleSummaryLines,
  ruleSummaryTitle,
  ruleTypeLabel,
  scheduleKindFromReportType,
  scheduleLabel,
  scheduleTextFromForm,
  siteLabel,
  TIME_OPTIONS,
  usesTimezone,
  WEEK_DAY_INDEXES,
} from "@/components/dashboard/admin/team-notifications/model";
import { demoDescribedRule } from "@/lib/ai/demo-rule";
import type { DescribedSettings } from "@/lib/ai/rule-description";
import type {
  MemberData,
  NotificationRuleData,
  NotificationRuleEvaluationData,
  SiteData,
} from "@/lib/dashboard-api/client/edge";
import { type AppMessages, getMessages } from "@/lib/i18n/messages";
import { readMetricRuleCondition } from "@/lib/notifications/metric-condition";

const copy = {
  nextRunStates: {
    disabled: "disabled",
    coolingDown: "cooldown",
    dueNow: "due",
  },
  scheduleDaily: "Daily {time}",
  scheduleWeekly: "Weekly {day} {time}",
  scheduleMonthly: "Monthly {day} {time}",
  scheduleQuarterly: "Quarterly {day} {time}",
  scheduleYearly: "Yearly {month}/{day} {time}",
  scheduleInterval: "Every {minutes} minutes",
  scheduleCustom: "Custom",
  weekDays: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"],
  ruleTypes: {
    report: "Report",
    milestone: "Milestone",
    threshold: "Threshold",
    change: "Change",
    health: "Health",
  },
  recipientModes: {
    creator: "Creator",
    all_team_members: "Everyone",
    team_admins: "Admins",
    users: "Selected users",
  },
  customRecipientsEmpty: "No recipients",
  cooldownUnits: { minutes: "minutes", hours: "hours", days: "days" },
  siteLabel: "Site",
  defaultNames: {
    report: "{site} report",
    milestone: "{site} milestone",
    threshold: "{site} threshold",
    change: "{site} change",
    health: "{site} health",
  },
  summaryReportSchedule: "{period}: {schedule}",
  reportPeriods: {
    daily: "Daily",
    weekly: "Weekly",
    monthly: "Monthly",
    quarterly: "Quarterly",
    yearly: "Yearly",
  },
  summaryWhenConditions: "{combinator} {type}",
  summaryWhenSingleCondition: "{type}",
  matchAny: "any",
  matchAll: "all",
  metrics: { views: "views", visitors: "visitors", sessions: "sessions" },
  windows: {
    last_1h: "last hour",
    last_24h: "last day",
    yesterday: "yesterday",
  },
  summaryConditionChange: "{metric} {operator} {value} {mode} {window}",
  summaryConditionThreshold: "{metric} {operator} {value} {window}",
  changeModeAbsolute: "absolute",
  changeModePercent: "percent",
  conditionReport: "{period} report",
  summaryMilestoneCondition: "{metric} every {step}",
  summaryHealthCondition: "No data for {hours} hours",
  conditionInvalidHint: "Check the condition",
  conditionErrors: { invalid_value: "Enter a number" },
} as unknown as AppMessages["teamManagement"]["notifications"];

const terms = {
  emptyConditions: "No conditions",
  and: " AND ",
  or: " OR ",
  not: "NOT ({description})",
} as unknown as AppMessages["conditionDescription"];

const { categories } = getMessages("en").insights;

const rule = (overrides: Record<string, unknown> = {}): NotificationRuleData =>
  ({
    id: "r1",
    name: "",
    type: "report",
    siteId: "s1",
    enabled: true,
    schedule: { kind: "daily", time: "09:00", timezone: "UTC" },
    condition: { reportType: "daily" },
    recipient: { mode: "creator" },
    nextRunAt: null,
    cooldownUntil: null,
    ...overrides,
  }) as unknown as NotificationRuleData;

const members = [
  { userId: "u1", name: "Ada", username: "ada", email: "ada@example.test" },
  { userId: "u2", name: "", username: "grace", email: "grace@example.test" },
] as MemberData[];

const sites = [
  { id: "s1", name: "Example", domain: "example.test" },
] as SiteData[];

describe("team notification rule model", () => {
  it("normalizes basic schedule, recipient, and display helpers", () => {
    expect(defaultMetricCondition()).toMatchObject({
      id: "condition-1",
      metric: "visitors",
    });
    expect(defaultMetricCondition("change", "c2").id).toBe("c2");
    expect(nextConditionId([])).toMatch(/^condition-\d+-1$/);
    expect(TIME_OPTIONS).toHaveLength(48);
    expect(WEEK_DAY_INDEXES).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(REPORT_TYPES).toEqual([
      "daily",
      "weekly",
      "monthly",
      "quarterly",
      "yearly",
    ]);
    expect(scheduleKindFromReportType("weekly")).toBe("weekly");
    expect(isScheduleKind("interval")).toBe(true);
    expect(isScheduleKind("custom")).toBe(false);
    expect(isReportType("yearly")).toBe(true);
    expect(isReportType("interval")).toBe(false);
    expect(formatRunAt("en", null)).toBe("-");
    expect(formatRunAt("en", 1)).not.toBe("-");
    expect(browserDefaultTimeZone()).toBeTruthy();

    expect(isCoolingDown(rule({ cooldownUntil: 101 }), 100)).toBe(true);
    expect(isCoolingDown(rule({ cooldownUntil: 100 }), 100)).toBe(false);
    expect(nextRunLabel(copy, "en", rule({ enabled: false }), 100)).toBe(
      "disabled",
    );
    expect(nextRunLabel(copy, "en", rule({ cooldownUntil: 101 }), 100)).toBe(
      "cooldown",
    );
    expect(nextRunLabel(copy, "en", rule({ nextRunAt: 99 }), 100)).toBe("due");
    expect(nextRunLabel(copy, "en", rule({ nextRunAt: 1000 }), 100)).not.toBe(
      "due",
    );

    expect(
      scheduleLabel(copy, rule({ schedule: { kind: "daily", time: "08:30" } })),
    ).toBe("Daily 08:30");
    expect(
      scheduleLabel(
        copy,
        rule({ schedule: { kind: "weekly", dayOfWeek: 1, time: "09:00" } }),
      ),
    ).toBe("Weekly Mon 09:00");
    expect(
      scheduleLabel(
        copy,
        rule({ schedule: { kind: "monthly", dayOfMonth: 2, time: "10:00" } }),
      ),
    ).toBe("Monthly 2 10:00");
    expect(
      scheduleLabel(
        copy,
        rule({ schedule: { kind: "quarterly", dayOfMonth: 3, time: "11:00" } }),
      ),
    ).toBe("Quarterly 3 11:00");
    expect(
      scheduleLabel(
        copy,
        rule({
          schedule: { kind: "yearly", month: 4, dayOfMonth: 5, time: "12:00" },
        }),
      ),
    ).toBe("Yearly 4/5 12:00");
    expect(
      scheduleLabel(
        copy,
        rule({ schedule: { kind: "interval", everyMinutes: 15 } }),
      ),
    ).toBe("Every 15 minutes");
    expect(scheduleLabel(copy, rule({ schedule: { kind: "other" } }))).toBe(
      "Custom",
    );

    expect(memberName(undefined)).toBe("");
    expect(memberName(members[0])).toBe("Ada");
    expect(memberName(members[1])).toBe("grace");
    expect(
      memberName({
        userId: "u3",
        name: "",
        username: "",
        email: "e@x",
      } as MemberData),
    ).toBe("e@x");
    expect(defaultRecipientUserIds(members, "u2")).toEqual(["u2"]);
    expect(defaultRecipientUserIds(members, "missing")).toEqual(["u1"]);
    expect(defaultRecipientUserIds([], "missing")).toEqual([]);
    expect(
      recipientLabel(
        copy,
        { mode: "users", userIds: ["u1", "missing"] },
        new Map(members.map((item) => [item.userId, item])),
      ),
    ).toBe("Ada, missing");
    expect(
      recipientLabel(copy, { mode: "users", userIds: [] }, new Map()),
    ).toBe("Selected users");
    expect(recipientLabel(copy, { mode: "creator" }, new Map())).toBe(
      "Creator",
    );
    expect(recipientLabel(copy, { mode: "unknown" }, new Map())).toBe("Admins");
    expect(recipientTextFromForm(copy, EMPTY_FORM, new Map())).toBe("Creator");
    expect(
      recipientTextFromForm(
        copy,
        { ...EMPTY_FORM, recipientKind: "custom" },
        new Map(),
      ),
    ).toBe("No recipients");
    expect(
      recipientTextFromForm(
        copy,
        { ...EMPTY_FORM, recipientKind: "custom", recipientUserIds: ["u1"] },
        new Map(members.map((item) => [item.userId, item])),
      ),
    ).toBe("Ada");
    expect(siteLabel(new Map([["s1", sites[0]!]]), "s1")).toBe(
      "Example (example.test)",
    );
    expect(siteLabel(new Map(), "s2")).toBe("s2");
    expect(siteLabel(new Map(), null)).toBe("-");
    expect(previewSummary(copy, null)).toBe("");
    expect(
      previewSummary(copy, {
        status: "triggered",
        message: { summary: "hit" },
      } as NotificationRuleEvaluationData),
    ).toBe("hit");
    expect(
      previewSummary(copy, {
        status: "checked",
        summary: "checked",
      } as NotificationRuleEvaluationData),
    ).toBe("checked");
    expect(
      previewSummary(copy, {
        status: "skipped",
        reason: "quiet",
      } as NotificationRuleEvaluationData),
    ).toBe("quiet");
  });

  it("round-trips rule forms and emits each schedule and condition payload", () => {
    const inferred = inferFormFromRule(
      rule({
        type: "threshold",
        enabled: false,
        schedule: { kind: "weekly", dayOfWeek: 2, time: "12:00" },
        condition: {
          any: [
            {
              metric: "views",
              window: "yesterday",
              operator: "<",
              value: 5,
              mode: "absolute",
            },
          ],
          cooldownMinutes: 2880,
        },
        recipient: { mode: "users", userIds: ["u1"] },
      }),
    );
    expect(inferred).toMatchObject({
      type: "threshold",
      enabled: false,
      scheduleKind: "weekly",
      combinator: "any",
      recipientKind: "custom",
      recipientUserIds: ["u1"],
      cooldownValue: "2",
      cooldownUnit: "days",
      conditions: [
        {
          metric: "views",
          window: "yesterday",
          operator: "<",
        },
      ],
    });
    expect(
      inferFormFromRule(
        rule({ type: "invalid", schedule: { kind: "bad" }, condition: {} }),
      ),
    ).toMatchObject({
      type: "report",
      scheduleKind: "interval",
      reportType: "daily",
    });
    expect(
      inferFormFromRule(rule({ condition: { all: [], cooldownMinutes: 90 } })),
    ).toMatchObject({ cooldownValue: "90", cooldownUnit: "minutes" });

    expect(defaultName(copy, "report", sites[0])).toBe("Example report");
    expect(defaultName(copy, "health")).toBe("Site health");
    expect(
      scheduleTextFromForm(copy, { ...EMPTY_FORM, scheduleKind: "daily" }, 0),
    ).toContain("Daily 08:00");
    expect(
      scheduleTextFromForm(
        copy,
        { ...EMPTY_FORM, scheduleKind: "weekly", dayOfWeek: "6" },
        0,
      ),
    ).toContain("Weekly Sat 08:00");
    expect(
      scheduleTextFromForm(
        copy,
        { ...EMPTY_FORM, scheduleKind: "monthly", dayOfMonth: "10" },
        0,
      ),
    ).toContain("Monthly 10 08:00");
    expect(
      scheduleTextFromForm(
        copy,
        { ...EMPTY_FORM, scheduleKind: "quarterly" },
        0,
      ),
    ).toContain("Quarterly");
    expect(
      scheduleTextFromForm(copy, { ...EMPTY_FORM, scheduleKind: "yearly" }, 0),
    ).toContain("Yearly");
    expect(
      scheduleTextFromForm(
        copy,
        { ...EMPTY_FORM, scheduleKind: "interval", everyMinutes: "15" },
        0,
      ),
    ).toBe("Every 15 minutes");

    const base = { ...EMPTY_FORM, siteId: "s1", name: "  " };
    for (const type of [
      "report",
      "milestone",
      "threshold",
      "change",
      "health",
    ] as const) {
      for (const scheduleKind of [
        "daily",
        "weekly",
        "monthly",
        "quarterly",
        "yearly",
        "interval",
      ] as const) {
        const form = {
          ...base,
          type,
          scheduleKind,
          conditions: [defaultMetricCondition("threshold", "c1")],
          cooldownValue: "2",
          cooldownUnit: "hours" as const,
        };
        const payload = buildRulePayload(copy, form, sites);
        expect(payload.type).toBe(type);
        expect(payload.name).toBe(`Example ${type}`);
        expect(payload.schedule.kind).toBe(scheduleKind);
        expect(payload.recipient.mode).toBe("creator");
        if (type === "threshold" || type === "change" || type === "health") {
          expect(payload.condition).toHaveProperty("cooldownMinutes", 120);
        }
      }
    }
    const custom = buildRulePayload(
      copy,
      {
        ...base,
        name: "Named",
        recipientKind: "custom",
        recipientUserIds: ["u2"],
      },
      sites,
    );
    expect(custom).toMatchObject({
      name: "Named",
      recipient: { mode: "users", userIds: ["u2"] },
    });
    expect(
      conditionLabel(
        copy,
        terms,
        rule({ condition: { reportType: "weekly" } }),
        categories,
      ),
    ).toContain("Weekly report");
    const form = { ...EMPTY_FORM, type: "threshold" as const };
    expect(ruleSummaryLines(copy, terms, form, categories)).toHaveLength(1);
    expect(ruleSummaryTitle(copy, form, 0)).toContain("all Threshold");
    expect(ruleSummaryTitle(copy, { ...form, type: "report" }, 0)).toContain(
      "Daily",
    );
    expect(ruleSummaryTitle(copy, { ...form, type: "milestone" }, 0)).toBe(
      "Milestone",
    );
  });

  it("saves every condition exactly as it was", () => {
    const filtered = {
      metric: "bounceRate",
      window: { kind: "rolling", hours: 72 },
      compare: "same_period_last_week",
      mode: "absolute",
      operator: ">",
      value: 5,
      minSample: 50,
      filter: { filterDslVersion: 1, filterDsl: 'page.path eq "/a"' },
    };
    const custom = {
      metric: "events",
      eventName: "@purchase",
      eventSystem: true,
      window: { kind: "rolling", hours: 100 },
      compare: "previous_period",
      mode: "absolute",
      operator: "<",
      value: -5,
      minSample: 0,
    };
    const shown = {
      metric: "views",
      window: { kind: "previous", unit: "day" },
      compare: "previous_period",
      mode: "percent",
      operator: "<=",
      value: -30,
      minSample: 20,
    };
    const condition = {
      version: 2,
      timezone: "Asia/Tokyo",
      combinator: "any",
      conditions: [filtered, custom, shown],
      repeat: "after_recovery",
      cooldownMinutes: 90,
    };
    const form = inferFormFromRule(
      rule({
        type: "change",
        schedule: { kind: "interval", everyMinutes: 60 },
        condition,
      }),
    );
    expect(form).toMatchObject({ timezone: "Asia/Tokyo", combinator: "any" });
    expect(buildRulePayload(copy, form, sites).condition).toEqual(condition);
    expect(form.conditions[1]).toMatchObject({
      eventKey: "system:@purchase",
      window: "custom",
      windowHours: "100",
    });
  });

  it("starts the number over when it would mean something else", () => {
    const views = {
      ...defaultMetricCondition("threshold"),
      metric: "views" as const,
      value: "9",
    };
    expect(conditionForMetric("threshold", views, "events").value).toBe("9");
    expect(conditionForMetric("threshold", views, "bounceRate").value).toBe(
      "70",
    );
    expect(conditionForMetric("threshold", views, "avgDuration").value).toBe(
      "60",
    );
    // A change in percent means the same for every metric.
    expect(conditionForMetric("change", views, "bounceRate").value).toBe("9");
    expect(conditionsForType("change", [views])[0]?.value).toBe("50");
    expect(conditionsForType("report", [views])[0]?.value).toBe("9");

    const bounce = { ...views, metric: "bounceRate" as const };
    expect(conditionUnit("threshold", views)).toBeNull();
    expect(conditionUnit("threshold", bounce)).toBe("percent");
    expect(conditionUnit("change", views)).toBe("percent");
    expect(conditionUnit("change", { ...bounce, changeMode: "absolute" })).toBe(
      "percentagePoints",
    );
    expect(
      conditionUnit("threshold", { ...views, metric: "avgDuration" }),
    ).toBe("seconds");
  });

  it("finds what is wrong with a form before it is saved", () => {
    const form = (
      condition: Partial<ReturnType<typeof defaultMetricCondition>>,
      patch: Partial<typeof EMPTY_FORM> = {},
    ) => ({
      ...EMPTY_FORM,
      type: "change" as const,
      scheduleKind: "interval" as const,
      conditions: [{ ...defaultMetricCondition("change"), ...condition }],
      ...patch,
    });
    expect(formConditionError(form({}))).toBeNull();
    expect(formConditionError(form({ value: " " }))).toBe("invalid_value");
    expect(formConditionError(form({ minSample: "1.5" }))).toBe(
      "invalid_min_sample",
    );
    expect(formConditionError(form({ minSample: "" }))).toBe(
      "invalid_min_sample",
    );
    expect(formConditionError(form({ minSample: "0" }))).toBeNull();
    expect(
      formConditionError(form({ window: "custom", windowHours: "" })),
    ).toBe("invalid_window");
    const filterDsl = 'page.path eq "/a"';
    expect(formConditionError(form({ filterDsl }))).toBeNull();
    expect(
      formConditionError(form({ filterDsl }, { everyMinutes: "30" })),
    ).toBe("filter_interval_too_short");
    expect(
      formConditionError(form({ value: "" }, { type: "report" })),
    ).toBeNull();

    // A window that no longer fits in a week is not compared with last week.
    const week = form({
      compare: "same_period_last_week",
      window: "last_168h",
    });
    expect(formConditionError(week)).toBeNull();
    expect(usesTimezone(week)).toBe(false);
    expect(
      usesTimezone(
        form({ compare: "same_period_last_week", window: "last_6h" }),
      ),
    ).toBe(true);
    expect(usesTimezone(form({ window: "previous_week" }))).toBe(true);

    expect(conditionErrorText(copy, "invalid_value")).toBe("Enter a number");
    expect(conditionErrorText(copy, "invalid_metric")).toBe(
      "Check the condition",
    );
    expect(conditionErrorText(copy, "site_not_found")).toBeNull();
    expect(
      refusedConditionText(
        copy,
        new Error(
          'Edge API failed (400): {"message":"Invalid notification condition: invalid_value"}',
        ),
      ),
    ).toBe("Enter a number");
    expect(refusedConditionText(copy, new Error("Forbidden"))).toBeNull();
  });

  it("rewrites an older condition without changing its meaning", () => {
    const older = {
      any: [
        {
          metric: "sessions",
          window: "last_24h",
          operator: ">",
          value: 5,
          mode: "percent",
        },
      ],
      cooldownMinutes: 2880,
    };
    const saved = buildRulePayload(
      copy,
      inferFormFromRule(
        rule({
          type: "change",
          schedule: { kind: "interval", everyMinutes: 60 },
          condition: older,
        }),
      ),
      sites,
    ).condition;
    expect({ ok: true, condition: saved }).toEqual(
      readMetricRuleCondition("change", older),
    );
  });
});

describe("the form of an insight rule", () => {
  const english = getMessages("en").teamManagement.notifications;
  const insight = {
    check: "insight" as const,
    categories: ["traffic", "data"],
    direction: "down",
    importantOnly: true,
    moments: ["new", "recovered"],
  };
  const saved = rule({
    type: "health",
    siteId: null,
    condition: insight,
  });

  it("may be about all sites, also when saved as a health rule", () => {
    const form = inferFormFromRule(saved);
    expect(form).toMatchObject({ type: "insight", siteId: "", insight });
    expect(buildRulePayload(english, form, sites)).toMatchObject({
      name: "Insights for All projects",
      siteId: null,
      type: "insight",
      schedule: { kind: "daily", time: "09:00", timezone: "UTC" },
      condition: insight,
    });
    expect(ruleSiteLabel(english, new Map(), saved)).toBe("All projects");
    expect(ruleSiteLabel(english, new Map(), rule({ siteId: null }))).toBe("-");
    const text =
      "Traffic, Data problems · For the worse · Important only · New insights, Changes that are back to usual";
    expect(conditionLabel(english, terms, saved, categories)).toBe(text);
    expect(ruleSummaryLines(english, terms, form, categories)).toEqual([text]);
    expect(
      conditionLabel(
        english,
        terms,
        rule({ type: "health", condition: { check: "insight" } }),
        categories,
      ),
    ).toBe("No conditions");
    const soon = { kind: "interval", everyMinutes: 30 };
    expect(scheduleLabel(english, { ...saved, schedule: soon })).toBe(
      english.insight.sendSoon,
    );
    expect(
      scheduleTextFromForm(english, { ...form, scheduleKind: "interval" }, 0),
    ).toBe(english.insight.sendSoon);
    expect(formConditionError(form)).toBeNull();
    expect(
      formConditionError({
        ...form,
        insight: { ...form.insight, moments: [] },
      }),
    ).toBe("invalid_insight");
  });

  it("starts with all sites, and leaves them with another type", () => {
    const report = { ...EMPTY_FORM, siteId: "s1" };
    const chosen = { ...report, ...formForType(report, "insight", sites) };
    expect(chosen).toMatchObject({
      type: "insight",
      siteId: "",
      scheduleKind: "daily",
      time: "09:00",
      insight: EMPTY_FORM.insight,
    });
    expect(EMPTY_FORM.insight.categories).toHaveLength(8);
    expect(formForType(chosen, "insight", sites)).toEqual({});
    expect({
      ...chosen,
      ...formForType(chosen, "health", sites),
    }).toMatchObject({
      type: "health",
      siteId: "s1",
      scheduleKind: "interval",
      time: EMPTY_FORM.time,
      everyMinutes: EMPTY_FORM.everyMinutes,
    });
    expect(formForType(chosen, "report", [])).toMatchObject({
      siteId: "",
      scheduleKind: "daily",
    });
  });

  it("knows who will not hear about everything", () => {
    const people = [
      { userId: "all", role: "member", siteIds: [] },
      { userId: "one", role: "member", siteIds: ["s1"] },
      { userId: "other", role: "member", siteIds: ["s2"] },
      { userId: "admin", role: "admin", siteIds: ["s2"] },
    ] as unknown as MemberData[];
    const limited = (patch: Partial<typeof EMPTY_FORM>) =>
      recipientsWithLimits(
        {
          ...EMPTY_FORM,
          recipientKind: "custom",
          recipientUserIds: people.map(({ userId }) => userId),
          ...patch,
        },
        people,
      ).map(({ userId }) => userId);
    expect(limited({ siteId: "s1" })).toEqual(["other"]);
    expect(limited({ siteId: "" })).toEqual(["one", "other"]);
    expect(limited({ siteId: "s1", recipientUserIds: ["one"] })).toEqual([]);
    expect(limited({ siteId: "s1", recipientKind: "preset" })).toEqual([]);
  });

  it("knows whose insights would be a day late", () => {
    const site = {
      id: "s1",
      enabled: true,
      timeZone: "UTC",
      runSlot: 20,
      lastDay: 1,
    };
    const late = (
      patch: Partial<typeof EMPTY_FORM>,
      values: Partial<typeof site> | { timeZone: null; runSlot: null } = {},
    ) =>
      lateInsightSites(
        {
          ...EMPTY_FORM,
          scheduleKind: "daily",
          time: "09:00",
          timezone: "UTC",
          ...patch,
        },
        [{ ...site, ...values }],
        Date.parse("2026-12-10T12:00:00Z"),
      ).length;
    // Analyzed at 10:00.
    expect(late({})).toBe(1);
    expect(late({ time: "10:00" })).toBe(0);
    expect(late({ scheduleKind: "interval" })).toBe(0);
    // 09:00 in New York is 14:00 for the site.
    expect(late({ timezone: "America/New_York" })).toBe(0);
    expect(late({}, { runSlot: 18 })).toBe(0);
    expect(late({}, { enabled: false })).toBe(0);
    expect(late({}, { timeZone: null, runSlot: null })).toBe(0);
  });
});

describe("the form of a described rule", () => {
  const sites = [
    { id: "one", name: "One" },
    { id: "two", name: "Two" },
  ] as SiteData[];
  const start = { ...EMPTY_FORM, siteId: "one", name: "Mine" };
  const fill = (settings: DescribedSettings | null, siteId?: string) =>
    formFromDescription(
      start,
      { ...demoDescribedRule(), settings, siteId: siteId ?? null },
      sites,
    );

  it("has the conditions and keeps the rest", () => {
    const { settings } = demoDescribedRule();
    const form = fill(settings, "two");
    expect(form).toMatchObject({
      name: "Mine",
      type: "change",
      siteId: "two",
      scheduleKind: "interval",
      conditions: [
        {
          filterDsl: 'traffic.channel in ["organic_search"]',
          window: "last_24h",
          value: "-30",
          minSample: "20",
        },
      ],
    });
    expect(formConditionError(form)).toBeNull();
    expect(hasBlankNumbers(settings!)).toBe(false);
    // The filter editor may be open for this condition.
    expect(form.conditions[0]!.id).toBe(start.conditions[0]!.id);
    // A site that is not in the list of the form.
    expect(fill(settings, "gone").siteId).toBe("one");
    expect(fill(null)).toBe(start);
  });

  it("has an empty field for every number that was not given", () => {
    const { settings } = demoDescribedRule();
    if (settings?.type !== "change") throw new Error("no conditions");
    const blank = {
      ...settings,
      conditions: settings.conditions.map((condition) => ({
        ...condition,
        window: "last_48h",
        value: null,
      })),
    };
    for (const item of [
      blank,
      { type: "health", hours: null } as const,
      { type: "milestone", metric: "views", step: null } as const,
    ]) {
      expect(hasBlankNumbers(item)).toBe(true);
      expect(formConditionError(fill(item))).toBe("invalid_value");
    }
    expect(fill(blank).conditions[0]).toMatchObject({
      window: "custom",
      windowHours: "48",
      value: "",
    });
    const hours = fill({ type: "health", hours: 6 });
    expect(hours).toMatchObject({ type: "health", hours: "6" });
    expect(formConditionError(hours)).toBeNull();
    const step = fill({ type: "milestone", metric: "views", step: 500 });
    expect(step).toMatchObject({ metric: "views", milestoneStep: "500" });
    expect(formConditionError(step)).toBeNull();
  });

  it("has the time of reports and insights", () => {
    expect(
      fill({
        type: "report",
        reportType: "weekly",
        time: "17:00",
        dayOfWeek: 5,
        dayOfMonth: null,
      }),
    ).toMatchObject({
      type: "report",
      reportType: "weekly",
      scheduleKind: "weekly",
      time: "17:00",
      dayOfWeek: "5",
      dayOfMonth: "1",
    });
    const insight = {
      type: "insight",
      time: null,
      importantOnly: true,
    } as const;
    expect(fill(insight)).toMatchObject({
      siteId: "",
      time: "09:00",
      scheduleKind: "daily",
      insight: { importantOnly: true },
    });
    expect(fill({ ...insight, time: "07:30" }, "two")).toMatchObject({
      siteId: "two",
      time: "07:30",
    });
    expect(hasBlankNumbers(insight)).toBe(false);
  });
});
