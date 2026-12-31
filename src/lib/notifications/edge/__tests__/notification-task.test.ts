import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import { setE2eClock } from "@/lib/edge/runtime/e2e-clock";
import type { ScheduledTaskContext } from "@/lib/edge/scheduled-tasks/runner";
import {
  createSubrequestBudget,
  withSubrequestBudget,
} from "@/lib/edge/scheduled-tasks/subrequest-budget";
import {
  createManualTestNotification,
  createNotificationRulePreview,
  runNotificationRuleManually,
  runNotificationTick,
  sendLiveInsightsWithProgress,
} from "@/lib/notifications/edge/notification-task";
import type { NotificationRule } from "@/lib/notifications/edge/rule-store";
import type { NotificationMessage } from "@/lib/notifications/message";
const listDueNotificationRules = vi.hoisted(() => vi.fn());
const listEnabledHealthRules = vi.hoisted(() => vi.fn());
const resolveNotificationRecipients = vi.hoisted(() => vi.fn());
const advanceNotificationRuleSchedule = vi.hoisted(() => vi.fn());
const applyNotificationRuleManualRunResult = vi.hoisted(() => vi.fn());
const evaluateNotificationRule = vi.hoisted(() => vi.fn());
const createNotificationMessage = vi.hoisted(() => vi.fn());
const deliverNotificationMessage = vi.hoisted(() => vi.fn());
const loadNotificationChart = vi.hoisted(() => vi.fn());
const summarizeReport = vi.hoisted(() => vi.fn());
const CLOCK_KEY = "__insightflare_e2e_clock__";
afterEach(() => {
  Reflect.deleteProperty(globalThis, CLOCK_KEY);
});
vi.mock("@/lib/notifications/edge/rule-store", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  listDueNotificationRules,
  listEnabledHealthRules,
  resolveNotificationRecipients,
  advanceNotificationRuleSchedule,
  applyNotificationRuleManualRunResult,
}));
vi.mock("@/lib/notifications/edge/evaluator", () => ({
  evaluateNotificationRule,
}));
vi.mock("@/lib/notifications/edge/message-store", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createNotificationMessage,
}));
vi.mock("@/lib/notifications/edge/chart-data", () => ({
  loadNotificationChart,
}));
vi.mock("@/lib/edge/ai/report-summary", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  summarizeReport,
}));
vi.mock("@/lib/notifications/edge/delivery", () => ({
  deliverNotificationMessage,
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
    nextRunAt: 1,
    cooldownUntil: null,
    createdByUserId: "user-1",
    createdAt: 1,
    updatedAt: 1,
    ...input,
  };
}
function message(
  input: Partial<NotificationMessage> = {},
): NotificationMessage {
  return {
    id: "msg-1",
    teamId: "team-1",
    siteId: "site-1",
    userId: "user-1",
    ruleId: "rule-1",
    runId: "run-1",
    batchId: "batch-1",
    type: "threshold",
    severity: "warning",
    requiresAttention: true,
    title: "Title",
    summary: "Summary",
    bodyText: "Body",
    bodyHtml: "",
    data: {},
    channels: {},
    deliveryStatus: "sent",
    deliveryResults: { email: { status: "sent" } },
    errorMessage: "",
    readAt: null,
    dismissedAt: null,
    archivedAt: null,
    triggeredAt: 1,
    createdAt: 1,
    updatedAt: 1,
    sentAt: 1,
    failedAt: null,
    expiresAt: null,
    ...input,
  };
}
function context(): ScheduledTaskContext & {
  events: string[];
} {
  const events: string[] = [];
  const logger = {
    debug: vi.fn((event: string) => {
      events.push(event);
      return Promise.resolve();
    }),
    info: vi.fn((event: string) => {
      events.push(event);
      return Promise.resolve();
    }),
    warn: vi.fn((event: string) => {
      events.push(event);
      return Promise.resolve();
    }),
    error: vi.fn((event: string) => {
      events.push(event);
      return Promise.resolve();
    }),
  };
  return {
    env: {} as never,
    runId: "run-1",
    invocationId: "invocation-1",
    scheduledTime: null,
    startedAt: Date.now(),
    logger,
    externalFetch: fetch.bind(globalThis),
    events,
  };
}
describe("notification task", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    advanceNotificationRuleSchedule.mockResolvedValue(undefined);
    applyNotificationRuleManualRunResult.mockResolvedValue(undefined);
  });

  it("creates and delivers messages for triggered rules", async () => {
    listDueNotificationRules.mockResolvedValue([rule()]);
    evaluateNotificationRule.mockResolvedValue({
      status: "triggered",
      cooldownUntil: 2000,
      message: {
        type: "threshold",
        severity: "warning",
        requiresAttention: true,
        title: "Traffic threshold",
        summary: "Visitors reached the threshold",
        bodyText: "Body",
        data: { metric: "visitors" },
      },
      data: { metric: "visitors" },
    });
    resolveNotificationRecipients.mockResolvedValue([
      {
        id: "user-1",
        email: "user@example.test",
        preferencesJson: "{}",
      },
    ]);
    createNotificationMessage.mockResolvedValue(message());
    deliverNotificationMessage.mockResolvedValue(message());

    const ctx = context();
    const outcome = await runNotificationTick(ctx);

    expect(outcome.status).toBe("success");
    expect(outcome.summary).toMatchObject({
      rulesScanned: 1,
      rulesChecked: 1,
      rulesTriggered: 1,
      messagesCreated: 1,
      emailSent: 1,
    });
    expect(createNotificationMessage).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        type: "threshold",
        severity: "warning",
        requiresAttention: true,
      }),
    );
    expect(advanceNotificationRuleSchedule).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        triggeredAt: expect.any(Number),
        cooldownUntil: 2000,
      }),
    );
    expect(ctx.events).toContain("notification_rule_checked");
    expect(ctx.events).toContain("notification_rule_triggered");
  });

  it("uses the controlled E2E clock for due rules and evaluations", async () => {
    setE2eClock(1_700_000_000_000);
    listDueNotificationRules.mockResolvedValue([]);

    await runNotificationTick(context());

    expect(listDueNotificationRules).toHaveBeenCalledWith(
      expect.anything(),
      1_700_000_000,
    );
  });

  it("advances checked rules without creating messages", async () => {
    listDueNotificationRules.mockResolvedValue([rule()]);
    evaluateNotificationRule.mockResolvedValue({
      status: "checked",
      triggered: false,
      summary: "Not over threshold",
      data: { value: 5 },
    });

    const outcome = await runNotificationTick(context());

    expect(outcome.summary).toMatchObject({
      rulesScanned: 1,
      rulesChecked: 1,
      rulesTriggered: 0,
      messagesCreated: 0,
    });
    expect(createNotificationMessage).not.toHaveBeenCalled();
    expect(advanceNotificationRuleSchedule).toHaveBeenCalled();
  });

  it("saves what a quiet check remembered, on schedule and by hand", async () => {
    const state = { change: { active: false } };
    listDueNotificationRules.mockResolvedValue([rule()]);
    evaluateNotificationRule.mockResolvedValue({
      status: "checked",
      triggered: false,
      summary: "Recovered",
      state,
    });
    await runNotificationTick(context());
    expect(advanceNotificationRuleSchedule).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ state }),
    );
    await runNotificationRuleManually({
      env: {} as never,
      context: context(),
      rule: rule(),
    });
    expect(applyNotificationRuleManualRunResult).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ state }),
    );
  });

  it("shares one invocation cache across every rule evaluated by a tick", async () => {
    listDueNotificationRules.mockResolvedValue([
      rule({ id: "rule-1" }),
      rule({ id: "rule-2" }),
    ]);
    evaluateNotificationRule.mockResolvedValue({
      status: "checked",
      triggered: false,
      summary: "Not triggered",
    });

    await runNotificationTick(context());

    expect(evaluateNotificationRule).toHaveBeenCalledTimes(2);
    const firstCache = evaluateNotificationRule.mock.calls[0]?.[3];
    const secondCache = evaluateNotificationRule.mock.calls[1]?.[3];
    expect(firstCache).toBe(secondCache);
    expect(firstCache).not.toBeUndefined();
    // The same moment too, or equal windows would be read twice.
    expect(evaluateNotificationRule.mock.calls[0]?.[2]).toBe(
      evaluateNotificationRule.mock.calls[1]?.[2],
    );
  });

  it("continues when one rule evaluation fails", async () => {
    listDueNotificationRules.mockResolvedValue([rule({ id: "bad" }), rule()]);
    evaluateNotificationRule
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce({
        status: "checked",
        triggered: false,
        summary: "Not triggered",
      });

    const ctx = context();
    const outcome = await runNotificationTick(ctx);

    expect(outcome.summary).toMatchObject({
      rulesScanned: 2,
      rulesChecked: 1,
      rulesSkipped: 1,
    });
    expect(ctx.events).toContain("notification_rule_failed");
    expect(advanceNotificationRuleSchedule).toHaveBeenCalledTimes(2);
  });

  it("previews a rule without creating messages or advancing schedule", async () => {
    evaluateNotificationRule.mockResolvedValue({
      status: "checked",
      triggered: false,
      summary: "Not triggered",
    });

    const result = await createNotificationRulePreview({} as never, rule());

    expect(result).toMatchObject({
      status: "checked",
      triggered: false,
    });
    expect(createNotificationMessage).not.toHaveBeenCalled();
    expect(deliverNotificationMessage).not.toHaveBeenCalled();
    expect(advanceNotificationRuleSchedule).not.toHaveBeenCalled();
  });

  it("manually runs a triggered rule and applies manual run state", async () => {
    evaluateNotificationRule.mockResolvedValue({
      status: "triggered",
      message: {
        type: "threshold",
        severity: "warning",
        requiresAttention: true,
        title: "Traffic threshold",
        summary: "Visitors reached the threshold",
        bodyText: "Body",
      },
    });
    resolveNotificationRecipients.mockResolvedValue([
      { id: "user-1", email: "user@example.test", preferencesJson: "{}" },
    ]);
    createNotificationMessage.mockResolvedValue(message());
    deliverNotificationMessage.mockResolvedValue(
      message({
        deliveryResults: {
          email: { status: "skipped", reason: "recipient_email_invalid" },
        },
      }),
    );

    const outcome = await runNotificationRuleManually({
      env: {} as never,
      context: context(),
      rule: rule(),
    });

    expect(outcome.messageCount).toBe(1);
    expect(outcome.summary).toMatchObject({
      rulesScanned: 1,
      rulesChecked: 1,
      rulesTriggered: 1,
      messagesCreated: 1,
      emailSkipped: 1,
      emailSkippedInvalidRecipient: 1,
    });
    expect(advanceNotificationRuleSchedule).not.toHaveBeenCalled();
    expect(applyNotificationRuleManualRunResult).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        rule: expect.objectContaining({ id: "rule-1" }),
        triggeredAt: expect.any(Number),
      }),
    );
  });

  it("tracks skipped evaluation and missing recipients in manual runs", async () => {
    evaluateNotificationRule.mockResolvedValueOnce({
      status: "skipped",
      reason: "cooldown",
      data: { cooldownUntil: 2000 },
    });

    const skipped = await runNotificationRuleManually({
      env: {} as never,
      context: context(),
      rule: rule(),
    });

    expect(skipped).toMatchObject({
      messageCount: 0,
      summary: { rulesScanned: 1, rulesChecked: 1, rulesSkipped: 1 },
    });
    expect(applyNotificationRuleManualRunResult).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        rule: expect.objectContaining({ id: "rule-1" }),
        checkedAt: expect.any(Number),
      }),
    );

    evaluateNotificationRule.mockResolvedValueOnce({
      status: "triggered",
      message: {
        type: "threshold",
        severity: "critical",
        requiresAttention: true,
        title: "Traffic threshold",
        summary: "Visitors reached the threshold",
        bodyText: "Body",
      },
    });
    resolveNotificationRecipients.mockResolvedValueOnce([]);

    const noRecipients = await runNotificationRuleManually({
      env: {} as never,
      context: context(),
      rule: rule({ recipient: { mode: "users", userIds: [] } }),
    });

    expect(noRecipients).toMatchObject({
      messageCount: 0,
      summary: {
        rulesScanned: 1,
        rulesChecked: 1,
        rulesTriggered: 1,
        rulesSkipped: 1,
      },
    });
    expect(createNotificationMessage).not.toHaveBeenCalled();
  });

  it("does not remember an alert nobody received", async () => {
    evaluateNotificationRule.mockResolvedValue({
      status: "triggered",
      cooldownUntil: 9000,
      state: { change: { active: true } },
      message: {
        type: "change",
        severity: "warning",
        requiresAttention: true,
        title: "Change",
        summary: "Change",
        bodyText: "Change",
      },
    });
    resolveNotificationRecipients.mockResolvedValue([]);
    listDueNotificationRules.mockResolvedValue([rule()]);
    await runNotificationTick(context());
    await runNotificationRuleManually({
      env: {} as never,
      context: context(),
      rule: rule(),
    });
    for (const save of [
      advanceNotificationRuleSchedule,
      applyNotificationRuleManualRunResult,
    ]) {
      expect(save).toHaveBeenCalledTimes(1);
      expect(Object.keys(save.mock.calls[0]?.[1] as object).sort()).toEqual([
        "checkedAt",
        "rule",
      ]);
    }
  });

  it("collects delivery stats across sent, failed, and system skipped email results", async () => {
    evaluateNotificationRule.mockResolvedValue({
      status: "triggered",
      message: {
        type: "threshold",
        severity: "warning",
        requiresAttention: true,
        title: "Traffic threshold",
        summary: "Visitors reached the threshold",
        bodyText: "Body",
      },
    });
    resolveNotificationRecipients.mockResolvedValue([
      { id: "sent", email: "sent@example.test", preferencesJson: "{}" },
      { id: "failed", email: "failed@example.test", preferencesJson: "{}" },
      { id: "system", email: "system@example.test", preferencesJson: "{}" },
      { id: "none", email: "none@example.test", preferencesJson: "{}" },
    ]);
    createNotificationMessage.mockImplementation((_env, input) =>
      Promise.resolve(
        message({ id: `msg-${input.userId}`, userId: input.userId }),
      ),
    );
    deliverNotificationMessage
      .mockResolvedValueOnce(
        message({
          deliveryResults: { email: { status: "sent" } },
        }),
      )
      .mockResolvedValueOnce(
        message({
          deliveryResults: { email: { status: "failed" } },
        }),
      )
      .mockResolvedValueOnce(
        message({
          deliveryResults: {
            email: { status: "skipped", reason: "system_email_unconfigured" },
          },
        }),
      )
      .mockResolvedValueOnce(message({ deliveryResults: {} }));

    const outcome = await runNotificationRuleManually({
      env: {} as never,
      context: context(),
      rule: rule(),
    });

    expect(outcome.summary).toMatchObject({
      messagesCreated: 4,
      inAppCreated: 4,
      emailAttempted: 2,
      emailSent: 1,
      emailFailed: 1,
      emailSkipped: 1,
      emailSkippedBySystem: 1,
    });
  });

  it("localizes triggered rule messages per recipient while sharing a batch", async () => {
    evaluateNotificationRule.mockResolvedValue({
      status: "triggered",
      message: {
        type: "report",
        severity: "info",
        requiresAttention: false,
        title: "Daily traffic report",
        summary: "Traffic report summary",
        bodyText: "Traffic report body",
        data: {
          siteDomain: "example.com",
          range: { label: "Yesterday" },
          metrics: { views: 1200, visitors: 450, sessions: 620 },
          topPages: [{ path: "/", views: 500 }],
          topReferrers: [{ source: "Direct", views: 300 }],
        },
      },
    });
    resolveNotificationRecipients.mockResolvedValue([
      {
        id: "user-en",
        email: "en@example.test",
        preferencesJson: "{}",
        preferredLocale: "en",
      },
      {
        id: "user-zh",
        email: "zh@example.test",
        preferencesJson: "{}",
        preferredLocale: "zh",
      },
    ]);
    createNotificationMessage.mockImplementation((_env, input) =>
      Promise.resolve(
        message({
          id: `msg-${input.userId}`,
          userId: input.userId,
          batchId: input.batchId,
          title: input.title,
          bodyText: input.bodyText,
          data: input.data,
        }),
      ),
    );
    deliverNotificationMessage.mockImplementation((_env, msg) =>
      Promise.resolve(msg),
    );

    await runNotificationRuleManually({
      env: {} as never,
      context: context(),
      rule: rule({ type: "report" }),
    });

    expect(createNotificationMessage).toHaveBeenCalledTimes(2);
    const [, enInput] = createNotificationMessage.mock.calls[0];
    const [, zhInput] = createNotificationMessage.mock.calls[1];
    expect(enInput.batchId).toBe(zhInput.batchId);
    expect(enInput.title).toContain("daily traffic report");
    expect(zhInput.title).toContain("每日访问报告");
    expect(enInput.bodyText).toContain("Core metrics");
    expect(zhInput.bodyText).toContain("核心指标");
    expect(enInput.data.locale).toBe("en");
    expect(zhInput.data.locale).toBe("zh");
  });

  it("summarizes a report once per language, and sends it either way", async () => {
    evaluateNotificationRule.mockResolvedValue({
      status: "triggered",
      message: {
        type: "report",
        severity: "info",
        requiresAttention: false,
        title: "Report",
        summary: "Summary",
        bodyText: "Body",
        data: { siteDomain: "example.com" },
      },
    });
    resolveNotificationRecipients.mockResolvedValue(
      ["en", "zh", "en"].map((preferredLocale, index) => ({
        id: `user-${index}`,
        email: `${index}@example.test`,
        preferencesJson: "{}",
        preferredLocale,
      })),
    );
    createNotificationMessage.mockResolvedValue(message());
    deliverNotificationMessage.mockResolvedValue(message());
    summarizeReport.mockImplementation((_env, locale) =>
      Promise.resolve(
        locale === "en"
          ? { ok: true, sentences: ["More visitors."] }
          : { ok: false, reason: "timeout" },
      ),
    );
    const run = context();
    const send = (condition: Record<string, unknown>) =>
      runNotificationRuleManually({
        env: {} as never,
        context: run,
        rule: rule({ type: "report", condition }),
      });
    const created = () =>
      createNotificationMessage.mock.calls.map(([, input]) => input);

    await send({ reportType: "daily" });
    expect(summarizeReport).not.toHaveBeenCalled();
    createNotificationMessage.mockClear();

    await send({ reportType: "daily", aiSummary: true });
    expect(summarizeReport.mock.calls.map(([, locale]) => locale)).toEqual([
      "en",
      "zh",
    ]);
    expect(created().map(({ data }) => data.overview)).toEqual([
      ["More visitors."],
      undefined,
      ["More visitors."],
    ]);
    expect(created()[0].bodyText).toContain("- More visitors.");
    expect(run.events).toContain("notification_report_summary_skipped");
    createNotificationMessage.mockClear();

    summarizeReport.mockRejectedValue(new Error("ledger is away"));
    await send({ reportType: "daily", aiSummary: true });
    expect(created()).toHaveLength(3);
  });

  it("creates manual test notifications and handles missing test recipients", async () => {
    type TestRecipientRow = {
      id: string;
      email: string;
      preferencesJson: string;
      preferredLocale?: string | null;
      timeZone?: string | null;
    };
    const first = vi.fn<() => Promise<TestRecipientRow | null>>(() =>
      Promise.resolve({
        id: "user-1",
        email: "user@example.test",
        preferencesJson: "{}",
      }),
    );
    const env = {
      DB: {
        prepare: vi.fn(() => ({
          bind: vi.fn(() => ({ first })),
        })),
      },
    };
    createNotificationMessage.mockResolvedValue(message({ type: "test" }));
    deliverNotificationMessage.mockResolvedValue(
      message({
        type: "test",
        deliveryResults: {
          email: { status: "skipped", reason: "secret_decryption_failed" },
        },
      }),
    );

    const created = await createManualTestNotification({
      env: env as never,
      context: context(),
      teamId: "team-1",
      siteId: null,
      userId: "user-1",
    });

    expect(created.summary).toMatchObject({
      messagesCreated: 1,
      inAppCreated: 1,
      emailSkipped: 1,
      emailSkippedBySystem: 1,
    });
    expect(createNotificationMessage).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        type: "test",
        severity: "info",
        requiresAttention: false,
        data: { source: "manual_test", locale: "en" },
      }),
    );

    first.mockResolvedValueOnce(null);
    const missing = await createManualTestNotification({
      env: env as never,
      context: context(),
      teamId: "team-1",
      userId: "missing",
    });

    expect(missing).toMatchObject({
      message: null,
      summary: { messagesCreated: 0 },
    });
  });

  it("localizes manual test notifications from recipient preference", async () => {
    type TestRecipientRow = {
      id: string;
      email: string;
      preferencesJson: string;
      preferredLocale?: string | null;
      timeZone?: string | null;
    };
    const first = vi
      .fn<() => Promise<TestRecipientRow | null>>()
      .mockResolvedValueOnce({
        id: "user-zh",
        email: "zh@example.test",
        preferencesJson: "{}",
        preferredLocale: "zh",
      })
      .mockResolvedValueOnce({
        id: "user-en",
        email: "en@example.test",
        preferencesJson: "{}",
        preferredLocale: "en",
      })
      .mockResolvedValueOnce({
        id: "user-default",
        email: "default@example.test",
        preferencesJson: "{}",
        preferredLocale: "",
      });
    const env = {
      DB: {
        prepare: vi.fn(() => ({
          bind: vi.fn(() => ({ first })),
        })),
      },
    };
    createNotificationMessage.mockImplementation((_env, input) =>
      Promise.resolve(
        message({
          id: `msg-${input.userId}`,
          userId: input.userId,
          type: "test",
          title: input.title,
          bodyText: input.bodyText,
          data: input.data,
        }),
      ),
    );
    deliverNotificationMessage.mockImplementation((_env, msg) =>
      Promise.resolve(msg),
    );

    await createManualTestNotification({
      env: env as never,
      context: context(),
      teamId: "team-1",
      userId: "user-zh",
    });
    await createManualTestNotification({
      env: env as never,
      context: context(),
      teamId: "team-1",
      userId: "user-en",
    });
    await createManualTestNotification({
      env: env as never,
      context: context(),
      teamId: "team-1",
      userId: "user-default",
    });

    const zhInput = createNotificationMessage.mock.calls[0][1];
    const enInput = createNotificationMessage.mock.calls[1][1];
    const defaultInput = createNotificationMessage.mock.calls[2][1];
    expect(zhInput.title).toContain("通知测试");
    expect(zhInput.data.locale).toBe("zh");
    expect(enInput.title).toContain("notification test");
    expect(enInput.data.locale).toBe("en");
    expect(defaultInput.title).toContain("notification test");
    expect(defaultInput.data.locale).toBe("en");
  });

  it("adds the course to a message, which is sent even without it", async () => {
    listDueNotificationRules.mockResolvedValue([rule()]);
    evaluateNotificationRule.mockResolvedValue({
      status: "triggered",
      message: {
        type: "threshold",
        severity: "warning",
        requiresAttention: true,
        title: "Traffic threshold",
        summary: "Summary",
        bodyText: "Body",
        data: { value: 5 },
      },
    });
    resolveNotificationRecipients.mockResolvedValue([
      { id: "user-1", email: "user@example.test", preferencesJson: "{}" },
      { id: "user-2", email: "other@example.test", preferencesJson: "{}" },
    ]);
    createNotificationMessage.mockResolvedValue(message());
    deliverNotificationMessage.mockResolvedValue(message());
    const chart = { kind: "bars", values: [1, 5] };
    loadNotificationChart.mockResolvedValueOnce(chart);

    await runNotificationTick(context());
    expect(loadNotificationChart).toHaveBeenCalledTimes(1);
    const saved = createNotificationMessage.mock.calls.map(
      ([, input]) => input.data,
    );
    expect(saved).toHaveLength(2);
    for (const data of saved) expect(data).toMatchObject({ value: 5, chart });

    createNotificationMessage.mockClear();
    loadNotificationChart.mockRejectedValueOnce(new Error("busy"));
    const ctx = context();
    const outcome = await runNotificationTick(ctx);
    expect(outcome.summary).toMatchObject({ messagesCreated: 2 });
    expect(ctx.events).toContain("notification_chart_failed");
    expect(createNotificationMessage.mock.calls[0]![1].data).not.toHaveProperty(
      "chart",
    );
  });

  it("bounds live insight rule reads across 40 rules and advances cursor over zero-item rules", async () => {
    const nowSec = Math.floor(Date.parse("2026-12-10T10:00:00Z") / 1000);
    setE2eClock(nowSec * 1000);
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(readFileSync("docs/schema.sql", "utf8"));
      db.exec(`
        PRAGMA foreign_keys = ON;
        INSERT INTO users (id, username, email) VALUES ('user-1', 'u1', 'u1@example.test');
        INSERT INTO teams (id, name, slug, owner_user_id) VALUES ('team-1', 'Team', 'team', 'user-1');
        INSERT INTO sites (id, team_id, name, domain) VALUES ('site-1', 'team-1', 'Site', 'example.com');
        INSERT INTO site_insights (id, site_id, family, direction, status, important, start_day, last_day, time_zone, data_json, created_at, updated_at)
        VALUES (
          'ins-1', 'site-1', 'traffic', 'up', 'open', 1, 20432, 20432, 'UTC',
          '{"signals":[{"metric":"visitors","name":"","window":"hours","hours":1,"value":50,"expected":10,"change":4,"strong":true}],"peak":4,"automated":false,"weekly":false,"rebased":false,"live":{"toldAt":1}}',
          ${nowSec * 1000 - 60_000}, ${nowSec * 1000 - 60_000}
        );
        INSERT INTO site_insight_changes (insight_id, site_id, kind, day, notifiable, data_json, created_at)
        VALUES (
          'ins-1', 'site-1', 'live', 20432, 1,
          '{"lead":{"metric":"visitors","name":"","window":"hours","hours":1,"value":50,"expected":10,"change":4,"strong":true}}',
          ${nowSec * 1000 - 30_000}
        );
      `);
      const baseEnv = {
        DB: createSqliteD1Database(db),
        MAIN_SECRET: "test-secret",
      };

      const rules40 = Array.from({ length: 40 }, (_, index) =>
        rule({
          id: `rule-${String(index + 1).padStart(2, "0")}`,
          type: "health",
          condition: {
            check: "insight",
            categories: ["traffic"],
            direction: "both",
            importantOnly: false,
            moments: ["live"],
          },
          createdAt: nowSec - 3600,
        }),
      );
      listEnabledHealthRules.mockImplementation(async () => rules40);
      resolveNotificationRecipients.mockResolvedValue([
        {
          id: "user-1",
          email: "u1@example.test",
          preferencesJson: "{}",
          siteIds: ["site-1"],
        },
      ]);
      const deliveredRules: string[] = [];
      createNotificationMessage.mockImplementation(async (_env, input) => {
        deliveredRules.push(input.ruleId);
        return message({
          id: `msg-${input.ruleId}-${input.userId}`,
          ruleId: input.ruleId,
          userId: input.userId,
        });
      });
      deliverNotificationMessage.mockImplementation(async (_env, msg) => msg);
      loadNotificationChart.mockResolvedValue(null);

      // Run with 50/14 budget (36 active): must make progress on invocation 1
      // instead of reading all 40 rules with 0 sends.
      let afterRuleId: string | undefined;
      let activeRuleId: string | undefined;
      let afterUserId: string | undefined;
      let invocations = 0;
      for (; invocations < 20; invocations += 1) {
        const budget = createSubrequestBudget(50, 14);
        const trackedEnv = withSubrequestBudget(baseEnv as never, budget);
        listEnabledHealthRules.mockImplementationOnce(async () => {
          budget.consume(1);
          return rules40;
        });
        createNotificationMessage.mockImplementation(async (_env, input) => {
          budget.consume(2);
          deliveredRules.push(input.ruleId);
          return message({
            id: `msg-${input.ruleId}-${input.userId}`,
            ruleId: input.ruleId,
            userId: input.userId,
          });
        });
        deliverNotificationMessage.mockImplementation(async (_env, msg) => {
          budget.consume(2);
          return msg;
        });
        const ctx = {
          ...context(),
          env: trackedEnv,
          subrequestBudget: budget,
          shouldStop: () => (budget.exhausted() ? "subrequest_limit" : null),
        };
        const res = await sendLiveInsightsWithProgress(ctx, {
          afterRuleId,
          activeRuleId,
          afterUserId,
        });
        expect(budget.used()).toBeLessThanOrEqual(36);
        if (invocations === 0) {
          expect(res.done).toBe(false);
          expect(res.lastRuleId).toBeDefined();
          expect(deliveredRules.length).toBeGreaterThan(0);
        }
        afterRuleId = res.lastRuleId;
        activeRuleId = res.activeRuleId;
        afterUserId = res.lastUserId;
        if (res.done) break;
      }
      expect(deliveredRules).toHaveLength(40);
      expect(new Set(deliveredRules).size).toBe(40);

      // 40 rules with zero matching items (direction: 'down' while change is 'up')
      // must also advance cursor and complete cleanly across continuations.
      const zeroItemRules = rules40.map((item) => ({
        ...item,
        condition: {
          check: "insight",
          categories: ["traffic"],
          direction: "down",
          importantOnly: false,
          moments: ["live"],
        },
      }));
      let zeroCursor: string | undefined;
      let zeroDone = false;
      for (let step = 0; step < 5; step += 1) {
        const budget = createSubrequestBudget(50, 14);
        const trackedEnv = withSubrequestBudget(baseEnv as never, budget);
        listEnabledHealthRules.mockImplementationOnce(async () => {
          budget.consume(1);
          return zeroItemRules;
        });
        const res = await sendLiveInsightsWithProgress(
          {
            ...context(),
            env: trackedEnv,
            subrequestBudget: budget,
            shouldStop: () => (budget.exhausted() ? "subrequest_limit" : null),
          },
          { afterRuleId: zeroCursor },
        );
        expect(budget.used()).toBeLessThanOrEqual(36);
        if (!res.done) {
          expect(res.lastRuleId).toBeDefined();
          if (zeroCursor) expect(res.lastRuleId! > zeroCursor).toBe(true);
        }
        zeroCursor = res.lastRuleId;
        if (res.done) {
          zeroDone = true;
          break;
        }
      }
      expect(zeroDone).toBe(true);
      expect(zeroCursor).toBe("rule-40");
    } finally {
      db.close();
    }
  });

  it("stops mid-recipients within budget and resumes without duplicates or skipped messages for 20 recipients", async () => {
    const nowSec = Math.floor(Date.parse("2026-12-10T10:00:00Z") / 1000);
    setE2eClock(nowSec * 1000);
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(readFileSync("docs/schema.sql", "utf8"));
      db.exec(`
        PRAGMA foreign_keys = ON;
        INSERT INTO users (id, username, email) VALUES ('user-01', 'u1', 'u1@example.test');
        INSERT INTO teams (id, name, slug, owner_user_id) VALUES ('team-1', 'Team', 'team', 'user-01');
        INSERT INTO sites (id, team_id, name, domain) VALUES ('site-1', 'team-1', 'Site', 'example.com');
        INSERT INTO site_insights (id, site_id, family, direction, status, important, start_day, last_day, time_zone, data_json, created_at, updated_at)
        VALUES (
          'ins-1', 'site-1', 'traffic', 'up', 'open', 1, 20432, 20432, 'UTC',
          '{"signals":[{"metric":"visitors","name":"","window":"hours","hours":1,"value":50,"expected":10,"change":4,"strong":true}],"peak":4,"automated":false,"weekly":false,"rebased":false,"live":{"toldAt":1}}',
          ${nowSec * 1000 - 60_000}, ${nowSec * 1000 - 60_000}
        );
        INSERT INTO site_insight_changes (insight_id, site_id, kind, day, notifiable, data_json, created_at)
        VALUES (
          'ins-1', 'site-1', 'live', 20432, 1,
          '{"lead":{"metric":"visitors","name":"","window":"hours","hours":1,"value":50,"expected":10,"change":4,"strong":true}}',
          ${nowSec * 1000 - 30_000}
        );
      `);
      const baseEnv = {
        DB: createSqliteD1Database(db),
        MAIN_SECRET: "test-secret",
      };
      const healthRule = rule({
        id: "rule-20-recipients",
        type: "health",
        condition: {
          check: "insight",
          categories: ["traffic"],
          direction: "both",
          importantOnly: false,
          moments: ["live"],
        },
        createdAt: nowSec - 3600,
      });
      const recipients20 = Array.from({ length: 20 }, (_, i) => ({
        id: `user-${String(i + 1).padStart(2, "0")}`,
        email: `u${i + 1}@example.test`,
        preferencesJson: "{}",
        siteIds: ["site-1"],
      }));
      loadNotificationChart.mockResolvedValue(null);

      const deliveredUsers: string[] = [];
      let afterRuleId: string | undefined;
      let activeRuleId: string | undefined;
      let afterUserId: string | undefined;
      let rounds = 0;

      for (; rounds < 10; rounds += 1) {
        const budget = createSubrequestBudget(50, 14); // 36 active
        const trackedEnv = withSubrequestBudget(baseEnv as never, budget);
        listEnabledHealthRules.mockImplementationOnce(async () => {
          budget.consume(1);
          return [healthRule];
        });
        resolveNotificationRecipients.mockImplementationOnce(async () => {
          budget.consume(1);
          return recipients20;
        });
        createNotificationMessage.mockImplementation(async (_env, input) => {
          budget.consume(2);
          deliveredUsers.push(input.userId);
          return message({
            id: `msg-${input.userId}`,
            ruleId: input.ruleId,
            userId: input.userId,
          });
        });
        deliverNotificationMessage.mockImplementation(async (_env, msg) => {
          budget.consume(2);
          return msg;
        });

        const res = await sendLiveInsightsWithProgress(
          {
            ...context(),
            env: trackedEnv,
            subrequestBudget: budget,
            shouldStop: () => (budget.exhausted() ? "subrequest_limit" : null),
          },
          { afterRuleId, activeRuleId, afterUserId },
        );
        // Never consumes 80 ops in one invocation; stays strictly within 36 active.
        expect(budget.used()).toBeLessThanOrEqual(36);
        if (rounds === 0) {
          expect(res.done).toBe(false);
          expect(res.activeRuleId).toBe("rule-20-recipients");
          expect(res.lastUserId).toBeDefined();
          expect(deliveredUsers.length).toBeGreaterThan(0);
          expect(deliveredUsers.length).toBeLessThan(20);
        }
        afterRuleId = res.lastRuleId;
        activeRuleId = res.activeRuleId;
        afterUserId = res.lastUserId;
        if (res.done) break;
      }

      expect(rounds).toBeGreaterThan(0);
      expect(deliveredUsers).toHaveLength(20);
      expect(new Set(deliveredUsers).size).toBe(20);
      expect(deliveredUsers).toEqual(recipients20.map((user) => user.id));
    } finally {
      db.close();
    }
  });

  it("checkpoints ordinary runNotificationTick mid-recipients without advancing the rule and resumes remaining recipients only", async () => {
    const ordinaryRule = rule({
      id: "rule-ordinary-3-recipients",
      type: "threshold",
    });
    const triggeredEvaluation = {
      status: "triggered" as const,
      cooldownUntil: 1_700_003_600,
      state: { lastBucket: 42 },
      message: {
        type: "threshold" as const,
        severity: "warning" as const,
        requiresAttention: true,
        title: "Traffic threshold",
        summary: "Summary",
        bodyText: "Body",
        data: { value: 10 },
      },
    };
    const threeRecipients = [
      { id: "c", email: "c@example.test", preferencesJson: "{}" },
      { id: "a", email: "a@example.test", preferencesJson: "{}" },
      { id: "b", email: "b@example.test", preferencesJson: "{}" },
    ];
    listDueNotificationRules.mockResolvedValue([ordinaryRule]);
    evaluateNotificationRule.mockResolvedValue(triggeredEvaluation);
    resolveNotificationRecipients.mockResolvedValue(threeRecipients);
    loadNotificationChart.mockResolvedValue(null);

    // Control: full run delivers all three [a, b, c] and advances the rule once.
    const fullDelivered: string[] = [];
    createNotificationMessage.mockImplementation(async (_env, input) => {
      fullDelivered.push(input.userId);
      return message({
        id: `full-${input.userId}`,
        ruleId: input.ruleId,
        userId: input.userId,
      });
    });
    deliverNotificationMessage.mockImplementation(async (_env, msg) => msg);

    const fullOutcome = await runNotificationTick(context());
    expect(fullOutcome.status).toBe("success");
    expect(fullOutcome.stopped).toBeUndefined();
    expect(fullOutcome.checkpoint).toBeUndefined();
    expect(fullDelivered).toEqual(["a", "b", "c"]);
    expect(advanceNotificationRuleSchedule).toHaveBeenCalledTimes(1);

    // Deadline-stopped run: stop immediately after recipient [a].
    advanceNotificationRuleSchedule.mockClear();
    const pausedDelivered: string[] = [];
    let stopNow = false;
    createNotificationMessage.mockImplementation(async (_env, input) => {
      pausedDelivered.push(input.userId);
      return message({
        id: `paused-${input.userId}`,
        ruleId: input.ruleId,
        userId: input.userId,
      });
    });
    deliverNotificationMessage.mockImplementation(async (_env, msg) => {
      if (msg.userId === "a") stopNow = true;
      return msg;
    });

    const firstOutcome = await runNotificationTick({
      ...context(),
      shouldStop: () => (stopNow ? "time_limit" : null),
    });
    expect(firstOutcome.status).toBe("success");
    expect(firstOutcome.stopped).toBe("time_limit");
    expect(firstOutcome.checkpoint).toEqual({
      activeRuleId: ordinaryRule.id,
      afterUserId: "a",
    });
    expect(pausedDelivered).toEqual(["a"]);
    // Rule must NOT be advanced until remaining recipients [b, c] are delivered.
    expect(advanceNotificationRuleSchedule).not.toHaveBeenCalled();

    // Continuation run: resume from checkpoint; only [b, c] are delivered, then rule advances once.
    stopNow = false;
    const secondOutcome = await runNotificationTick({
      ...context(),
      checkpoint: firstOutcome.checkpoint,
      shouldStop: () => null,
    });
    expect(secondOutcome.status).toBe("success");
    expect(secondOutcome.stopped).toBeUndefined();
    expect(secondOutcome.checkpoint).toBeUndefined();
    expect(pausedDelivered).toEqual(["a", "b", "c"]);
    expect(advanceNotificationRuleSchedule).toHaveBeenCalledTimes(1);
    expect(advanceNotificationRuleSchedule).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        rule: ordinaryRule,
        triggeredAt: expect.any(Number),
        cooldownUntil: 1_700_003_600,
        state: { lastBucket: 42 },
      }),
    );
  });
});
