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
import type * as MessageStoreModule from "@/lib/notifications/edge/message-store";
import {
  createManualTestNotification,
  createNotificationRulePreview,
  runNotificationRuleManually,
  runNotificationTick,
  sendLiveInsightsWithProgress,
} from "@/lib/notifications/edge/notification-task";
import type * as RuleStoreModule from "@/lib/notifications/edge/rule-store";
import type { NotificationRule } from "@/lib/notifications/edge/rule-store";
import type { NotificationMessage } from "@/lib/notifications/message";
const listDueNotificationRules = vi.hoisted(() => vi.fn());
const listEnabledInsightRules = vi.hoisted(() => vi.fn());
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
  backfillInsightRuleType: vi.fn(),
  listDueNotificationRules,
  listEnabledInsightRules,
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
// Channels have tests of their own, against a real database.
vi.mock("@/lib/notifications/edge/channel-store", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  listPersonalSendingChannels: vi.fn(async () => new Map()),
}));
vi.mock("@/lib/notifications/edge/channel-deliveries", () => ({
  queueChannelDeliveries: vi.fn(async () => 0),
  queuePersonalDeliveries: vi.fn(async () => 0),
}));
vi.mock("@/lib/notifications/edge/delivery-sender", () => ({
  sendDueDeliveries: vi.fn(async () => ({ sent: 0, failed: 0 })),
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
      listEnabledInsightRules.mockImplementation(async () => rules40);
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
        listEnabledInsightRules.mockImplementationOnce(async () => {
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
        listEnabledInsightRules.mockImplementationOnce(async () => {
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
        listEnabledInsightRules.mockImplementationOnce(async () => {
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
    expect(firstOutcome.checkpoint).toMatchObject({
      activeRuleId: ordinaryRule.id,
      afterUserId: "a",
      deliveredAny: true,
      evaluation: triggeredEvaluation,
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

  it("persists the triggered evaluation across resumption even if the condition dissipates after 30s while still re-checking recipient authorization", async () => {
    const startSec = 1_700_000_000;
    setE2eClock(startSec * 1000);
    const ordinaryRule = rule({
      id: "rule-dissipating-condition",
      type: "threshold",
    });
    const triggeredEvaluation = {
      status: "triggered" as const,
      cooldownUntil: startSec + 3600,
      state: { lastBucket: 99 },
      message: {
        type: "threshold" as const,
        severity: "warning" as const,
        requiresAttention: true,
        title: "Spike detected",
        summary: "Visitors spiked",
        bodyText: "Visitors crossed threshold",
        data: { value: 500 },
      },
    };
    const allThree = [
      { id: "a", email: "a@example.test", preferencesJson: "{}" },
      { id: "b", email: "b@example.test", preferencesJson: "{}" },
      { id: "c", email: "c@example.test", preferencesJson: "{}" },
    ];
    listDueNotificationRules.mockResolvedValue([ordinaryRule]);
    evaluateNotificationRule.mockResolvedValueOnce(triggeredEvaluation);
    resolveNotificationRecipients.mockResolvedValue(allThree);
    loadNotificationChart.mockResolvedValue(null);

    const created: string[] = [];
    const delivered: string[] = [];
    let stopNow = false;
    createNotificationMessage.mockImplementation(async (_env, input) => {
      created.push(input.userId);
      return message({
        id: input.id ?? `msg-${input.userId}`,
        ruleId: input.ruleId,
        userId: input.userId,
      });
    });
    deliverNotificationMessage.mockImplementation(async (_env, msg) => {
      delivered.push(msg.userId);
      if (msg.userId === "a") stopNow = true;
      return msg;
    });

    const first = await runNotificationTick({
      ...context(),
      shouldStop: () => (stopNow ? "time_limit" : null),
    });
    expect(first.stopped).toBe("time_limit");
    expect(created).toEqual(["a"]);
    expect(delivered).toEqual(["a"]);
    expect(advanceNotificationRuleSchedule).not.toHaveBeenCalled();

    // Advance clock 30s and simulate condition dissipating (checked / not triggered).
    setE2eClock((startSec + 30) * 1000);
    evaluateNotificationRule.mockResolvedValue({
      status: "checked",
      triggered: false,
      summary: "Condition dissipated",
    });
    stopNow = false;

    const roundTrippedCheckpoint = JSON.parse(
      JSON.stringify(first.checkpoint),
    ) as Record<string, unknown>;
    const second = await runNotificationTick({
      ...context(),
      checkpoint: roundTrippedCheckpoint,
      shouldStop: () => null,
    });
    expect(second.status).toBe("success");
    expect(second.stopped).toBeUndefined();
    expect(second.checkpoint).toBeUndefined();
    // Original evaluation was persisted: evaluateNotificationRule was NOT re-run,
    // and [b, c] still received messages for the original trigger.
    expect(evaluateNotificationRule).toHaveBeenCalledTimes(1);
    expect(created).toEqual(["a", "b", "c"]);
    expect(delivered).toEqual(["a", "b", "c"]);
    expect(advanceNotificationRuleSchedule).toHaveBeenCalledTimes(1);
    expect(advanceNotificationRuleSchedule).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        rule: ordinaryRule,
        triggeredAt: startSec,
        cooldownUntil: startSec + 3600,
        state: { lastBucket: 99 },
      }),
    );

    // Authorization re-check: if recipient `b` is revoked before resumption,
    // only `c` receives the resumed notification (not `b`).
    advanceNotificationRuleSchedule.mockClear();
    const authDelivered: string[] = [];
    resolveNotificationRecipients.mockResolvedValueOnce([
      { id: "a", email: "a@example.test", preferencesJson: "{}" },
      { id: "c", email: "c@example.test", preferencesJson: "{}" },
    ]);
    deliverNotificationMessage.mockImplementation(async (_env, msg) => {
      authDelivered.push(msg.userId);
      return msg;
    });
    const revokedResumption = await runNotificationTick({
      ...context(),
      checkpoint: roundTrippedCheckpoint,
      shouldStop: () => null,
    });
    expect(revokedResumption.stopped).toBeUndefined();
    expect(authDelivered).toEqual(["c"]);
  });

  it("resumes pending delivery without duplicate message creation when delivery throws a subrequest-limit error after insert", async () => {
    const startSec = 1_700_000_000;
    setE2eClock(startSec * 1000);
    const ordinaryRule = rule({
      id: "rule-delivery-subrequest-limit",
      type: "threshold",
    });
    const triggeredEvaluation = {
      status: "triggered" as const,
      cooldownUntil: startSec + 1800,
      state: { cursor: 7 },
      message: {
        type: "threshold" as const,
        severity: "warning" as const,
        requiresAttention: true,
        title: "Alert",
        summary: "Summary",
        bodyText: "Body",
        data: { value: 42 },
      },
    };
    const threeRecipients = [
      { id: "a", email: "a@example.test", preferencesJson: "{}" },
      { id: "b", email: "b@example.test", preferencesJson: "{}" },
      { id: "c", email: "c@example.test", preferencesJson: "{}" },
    ];
    listDueNotificationRules.mockResolvedValue([ordinaryRule]);
    evaluateNotificationRule.mockResolvedValueOnce(triggeredEvaluation);
    resolveNotificationRecipients.mockResolvedValue(threeRecipients);
    loadNotificationChart.mockResolvedValue(null);

    const created: string[] = [];
    const delivered: string[] = [];
    let failBDeliveryOnce = true;
    createNotificationMessage.mockImplementation(async (_env, input) => {
      created.push(input.userId);
      return message({
        id: input.id ?? `msg-${input.userId}`,
        ruleId: input.ruleId,
        userId: input.userId,
        batchId: input.batchId ?? null,
        deliveryStatus: "created",
      });
    });
    deliverNotificationMessage.mockImplementation(async (_env, msg) => {
      if (msg.userId === "b" && failBDeliveryOnce) {
        failBDeliveryOnce = false;
        throw new Error("Too many subrequests");
      }
      delivered.push(msg.userId);
      return { ...msg, deliveryStatus: "sent" };
    });

    const first = await runNotificationTick(context());
    expect(first.stopped).toBe("subrequest_limit");
    expect(created).toEqual(["a", "b"]);
    expect(delivered).toEqual(["a"]);
    expect(advanceNotificationRuleSchedule).not.toHaveBeenCalled();
    expect(first.checkpoint).toMatchObject({
      activeRuleId: ordinaryRule.id,
      afterUserId: "a",
      pendingDelivery: {
        userId: "b",
      },
    });

    // Resume from JSON-serialized checkpoint: b's existing message is delivered
    // without calling createNotificationMessage for b again, then c is created & delivered.
    const second = await runNotificationTick({
      ...context(),
      checkpoint: JSON.parse(JSON.stringify(first.checkpoint)) as Record<
        string,
        unknown
      >,
    });
    expect(second.status).toBe("success");
    expect(second.stopped).toBeUndefined();
    expect(second.checkpoint).toBeUndefined();
    expect(created).toEqual(["a", "b", "c"]);
    expect(delivered).toEqual(["a", "b", "c"]);
    expect(advanceNotificationRuleSchedule).toHaveBeenCalledTimes(1);
  });

  it("reuses an already-inserted D1 row on resumption after an insertion-before-transport subrequest-limit error", async () => {
    const startSec = 1_700_000_000;
    setE2eClock(startSec * 1000);
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(readFileSync("docs/schema.sql", "utf8"));
      db.exec(`
        PRAGMA foreign_keys = ON;
        INSERT INTO users (id, username, email) VALUES
          ('a', 'ua', 'a@example.test'),
          ('b', 'ub', 'b@example.test'),
          ('c', 'uc', 'c@example.test');
        INSERT INTO teams (id, name, slug, owner_user_id) VALUES ('team-1', 'Team', 'team', 'a');
        INSERT INTO sites (id, team_id, name, domain) VALUES ('site-1', 'team-1', 'Site', 'example.com');
        INSERT INTO notification_rules (id, team_id, site_id, name, type, enabled, schedule_json, condition_json, recipient_json, state_json, created_at, updated_at)
        VALUES ('rule-real-d1', 'team-1', 'site-1', 'Rule', 'threshold', 1, '{}', '{}', '{}', '{}', ${startSec}, ${startSec});
      `);
      const realEnv = {
        DB: createSqliteD1Database(db),
        MAIN_SECRET: "test-secret",
      } as never;

      const actualMessageStore = await vi.importActual<
        typeof MessageStoreModule
      >("@/lib/notifications/edge/message-store");

      const ordinaryRule = rule({
        id: "rule-real-d1",
        type: "threshold",
      });
      listDueNotificationRules.mockResolvedValue([ordinaryRule]);
      evaluateNotificationRule.mockResolvedValueOnce({
        status: "triggered",
        cooldownUntil: startSec + 600,
        state: { step: 1 },
        message: {
          type: "threshold",
          severity: "warning",
          requiresAttention: true,
          title: "D1 idempotence alert",
          summary: "Summary",
          bodyText: "Body",
          data: { value: 99 },
        },
      });
      resolveNotificationRecipients.mockResolvedValue([
        { id: "a", email: "a@example.test", preferencesJson: "{}" },
        { id: "b", email: "b@example.test", preferencesJson: "{}" },
        { id: "c", email: "c@example.test", preferencesJson: "{}" },
      ]);
      loadNotificationChart.mockResolvedValue(null);

      // Simulate insertion-before-transport failure for `b`: the INSERT commits
      // in SQLite, then createNotificationMessage throws `Too many subrequests`
      // before returning the row (e.g. on its follow-up read).
      let failBAfterInsertOnce = true;
      createNotificationMessage.mockImplementation(async (envArg, input) => {
        const created = await actualMessageStore.createNotificationMessage(
          envArg,
          input,
        );
        if (input.userId === "b" && failBAfterInsertOnce) {
          failBAfterInsertOnce = false;
          throw new Error("Too many subrequests");
        }
        return created;
      });
      const delivered: string[] = [];
      deliverNotificationMessage.mockImplementation(async (_env, msg) => {
        delivered.push(msg.userId);
        return { ...msg, deliveryStatus: "sent" };
      });

      const first = await runNotificationTick({ ...context(), env: realEnv });
      expect(first.stopped).toBe("subrequest_limit");
      expect(delivered).toEqual(["a"]);
      expect(first.checkpoint).toMatchObject({
        activeRuleId: "rule-real-d1",
        afterUserId: "a",
        pendingDelivery: {
          userId: "b",
          messageId: expect.any(String),
        },
      });

      // Resumption loads the already-inserted row for `b` from SQLite via
      // getNotificationMessage, delivers [b, c], and leaves exactly 3 rows.
      const second = await runNotificationTick({
        ...context(),
        env: realEnv,
        checkpoint: JSON.parse(JSON.stringify(first.checkpoint)) as Record<
          string,
          unknown
        >,
      });
      expect(second.status).toBe("success");
      expect(second.stopped).toBeUndefined();
      expect(second.checkpoint).toBeUndefined();
      expect(delivered).toEqual(["a", "b", "c"]);

      const rows = db
        .prepare(
          "SELECT user_id FROM notification_messages WHERE rule_id = 'rule-real-d1' ORDER BY user_id",
        )
        .all() as { user_id: string }[];
      expect(rows.map((row) => row.user_id)).toEqual(["a", "b", "c"]);
    } finally {
      db.close();
    }
  });

  it("resumes pending live-insight delivery idempotently on real SQLite without filtering out the pending row while preserving reauthorization", async () => {
    const startSec = 1_700_000_000;
    const yesterday = Math.floor(startSec / 86_400) - 1;
    setE2eClock(startSec * 1000);
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(readFileSync("docs/schema.sql", "utf8"));
      const seedDatabase = (ruleId: string, insightId: string) => {
        db.exec(`
          PRAGMA foreign_keys = ON;
          INSERT OR IGNORE INTO users (id, username, email) VALUES
            ('a', 'ua', 'a@example.test'),
            ('b', 'ub', 'b@example.test'),
            ('c', 'uc', 'c@example.test');
          INSERT OR IGNORE INTO teams (id, name, slug, owner_user_id)
            VALUES ('team-1', 'Team', 'team', 'a');
          INSERT OR IGNORE INTO sites (id, team_id, name, domain)
            VALUES ('site-1', 'team-1', 'Site', 'example.com');
          INSERT OR REPLACE INTO team_members (team_id, user_id, role, site_ids_json) VALUES
            ('team-1', 'a', 'owner', '["site-1"]'),
            ('team-1', 'b', 'member', '["site-1"]'),
            ('team-1', 'c', 'member', '["site-1"]');
          INSERT OR IGNORE INTO site_insight_settings (
            site_id, enabled, time_zone, run_slot, first_day, last_day, updated_at
          ) VALUES ('site-1', 1, 'UTC', 6, 0, ${yesterday}, 0);
          INSERT INTO notification_rules (
            id, team_id, site_id, name, type, enabled, schedule_json,
            condition_json, recipient_json, state_json, created_at, updated_at
          ) VALUES (
            '${ruleId}', 'team-1', 'site-1', 'Live Insights', 'health', 1,
            '{"kind":"daily","time":"09:00","timezone":"UTC"}',
            '{"check":"insight","categories":["traffic"],"direction":"both","importantOnly":false,"moments":["live"]}',
            '{"mode":"all_team_members"}',
            '{"insight":{"cursor":0}}',
            ${startSec - 600}, ${startSec - 600}
          );
          INSERT INTO site_insights (
            id, site_id, family, direction, status, important,
            start_day, last_day, time_zone, data_json, created_at, updated_at
          ) VALUES (
            '${insightId}', 'site-1', 'traffic', 'up', 'open', 1,
            ${yesterday}, ${yesterday}, 'UTC',
            '${JSON.stringify({
              signals: [
                {
                  metric: "visitors",
                  name: "",
                  window: "hours",
                  value: 300,
                  expected: 100,
                  change: 2,
                  strong: true,
                  day: yesterday,
                },
              ],
              live: {
                toldAt: startSec * 1000,
                hourly: { at: startSec * 1000, now: 300, usual: 100 },
              },
              peak: 200,
              automated: false,
            })}',
            ${startSec * 1000}, ${startSec * 1000}
          );
          INSERT INTO site_insight_changes (
            insight_id, site_id, kind, day, notifiable, data_json, created_at
          ) VALUES (
            '${insightId}', 'site-1', 'live', ${yesterday}, 1,
            '${JSON.stringify({
              lead: {
                metric: "visitors",
                name: "",
                window: "hours",
                value: 300,
                expected: 100,
                change: 2,
                strong: true,
                day: yesterday,
              },
              live: 1,
            })}',
            ${startSec * 1000}
          );
        `);
      };

      const realEnv = {
        DB: createSqliteD1Database(db),
        MAIN_SECRET: "test-secret",
      } as never;

      const actualMessageStore = await vi.importActual<
        typeof MessageStoreModule
      >("@/lib/notifications/edge/message-store");
      const actualRuleStore = await vi.importActual<typeof RuleStoreModule>(
        "@/lib/notifications/edge/rule-store",
      );

      listEnabledInsightRules.mockImplementation((envArg) =>
        actualRuleStore.listEnabledInsightRules(envArg),
      );
      resolveNotificationRecipients.mockImplementation((envArg, ruleArg) =>
        actualRuleStore.resolveNotificationRecipients(envArg, ruleArg),
      );
      createNotificationMessage.mockImplementation((envArg, input) =>
        actualMessageStore.createNotificationMessage(envArg, input),
      );
      loadNotificationChart.mockResolvedValue(null);

      // Case 1: Same rights & window — b's pending durable row must be resumed,
      // not filtered out by readToldInsights as a prior live receipt.
      seedDatabase("rule-live-1", "ins-live-1");
      let failBTransportOnce = true;
      const delivered: string[] = [];
      deliverNotificationMessage.mockImplementation(async (envArg, msg) => {
        if (msg.userId === "b" && failBTransportOnce) {
          failBTransportOnce = false;
          throw new Error("Too many subrequests");
        }
        delivered.push(msg.userId);
        return actualMessageStore.updateNotificationDeliveryResult(envArg, {
          messageId: msg.id,
          status: "sent",
          channels: { inApp: true, email: true },
          deliveryResults: {
            inApp: { status: "sent" },
            email: { status: "sent" },
          },
        });
      });

      const first = await sendLiveInsightsWithProgress({
        ...context(),
        env: realEnv,
      });
      expect(first.done).toBe(false);
      expect(first.failed).toBe(0);
      expect(first.activeRuleId).toBe("rule-live-1");
      expect(first.lastUserId).toBe("a");
      expect(first.pendingDelivery).toMatchObject({
        userId: "b",
        messageId: expect.any(String),
      });
      expect(delivered).toEqual(["a"]);

      const afterFirst = db
        .prepare(
          "SELECT user_id, delivery_status FROM notification_messages WHERE rule_id = 'rule-live-1' ORDER BY user_id",
        )
        .all() as { user_id: string; delivery_status: string }[];
      expect(afterFirst).toEqual([
        { user_id: "a", delivery_status: "sent" },
        { user_id: "b", delivery_status: "created" },
      ]);

      const serialized = JSON.parse(JSON.stringify(first)) as {
        lastRuleId?: string;
        activeRuleId?: string;
        lastUserId?: string;
        batchId?: string;
        pendingDelivery?: { userId: string; messageId: string };
      };
      const resumed = await sendLiveInsightsWithProgress(
        { ...context(), env: realEnv },
        {
          afterRuleId: serialized.lastRuleId,
          activeRuleId: serialized.activeRuleId,
          afterUserId: serialized.lastUserId,
          batchId: serialized.batchId,
          pendingDelivery: serialized.pendingDelivery,
        },
      );
      expect(resumed).toMatchObject({ done: true, failed: 0 });
      expect(delivered).toEqual(["a", "b", "c"]);

      const afterResume = db
        .prepare(
          "SELECT user_id, delivery_status FROM notification_messages WHERE rule_id = 'rule-live-1' ORDER BY user_id",
        )
        .all() as { user_id: string; delivery_status: string }[];
      expect(afterResume).toEqual([
        { user_id: "a", delivery_status: "sent" },
        { user_id: "b", delivery_status: "sent" },
        { user_id: "c", delivery_status: "sent" },
      ]);

      // Case 2: Reauthorization preserved — if b loses site access before resume,
      // b's pending row must NOT be delivered on continuation.
      db.exec(
        "UPDATE notification_rules SET enabled = 0 WHERE id = 'rule-live-1'",
      );
      seedDatabase("rule-live-2", "ins-live-2");
      let failBTransportCase2 = true;
      const delivered2: string[] = [];
      deliverNotificationMessage.mockImplementation(async (envArg, msg) => {
        if (msg.userId === "b" && failBTransportCase2) {
          failBTransportCase2 = false;
          throw new Error("Too many subrequests");
        }
        delivered2.push(msg.userId);
        return actualMessageStore.updateNotificationDeliveryResult(envArg, {
          messageId: msg.id,
          status: "sent",
          channels: { inApp: true, email: true },
          deliveryResults: {
            inApp: { status: "sent" },
            email: { status: "sent" },
          },
        });
      });

      const first2 = await sendLiveInsightsWithProgress({
        ...context(),
        env: realEnv,
      });
      expect(first2.done).toBe(false);
      expect(first2.pendingDelivery?.userId).toBe("b");

      // Revoke b's access to site-1 before continuation (restrict b to another site).
      db.exec(
        "UPDATE team_members SET site_ids_json = '[\"other-site\"]' WHERE team_id = 'team-1' AND user_id = 'b'",
      );

      const serialized2 = JSON.parse(JSON.stringify(first2)) as {
        lastRuleId?: string;
        activeRuleId?: string;
        lastUserId?: string;
        batchId?: string;
        pendingDelivery?: { userId: string; messageId: string };
      };
      const resumed2 = await sendLiveInsightsWithProgress(
        { ...context(), env: realEnv },
        {
          afterRuleId: serialized2.lastRuleId,
          activeRuleId: serialized2.activeRuleId,
          afterUserId: serialized2.lastUserId,
          batchId: serialized2.batchId,
          pendingDelivery: serialized2.pendingDelivery,
        },
      );
      expect(resumed2).toMatchObject({ done: true, failed: 0 });
      expect(delivered2).toEqual(["a", "c"]);
    } finally {
      db.close();
    }
  });

  it("re-scopes persisted pending content and resumed delivery on partial site-access revocation for team-scoped rules", async () => {
    const startSec = 1_700_000_000;
    const yesterday = Math.floor(startSec / 86_400) - 1;
    setE2eClock(startSec * 1000);
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(readFileSync("docs/schema.sql", "utf8"));
      const insightData = JSON.stringify({
        signals: [
          {
            metric: "visitors",
            name: "",
            window: "hours",
            value: 300,
            expected: 100,
            change: 2,
            strong: true,
            day: yesterday,
          },
        ],
        live: {
          toldAt: startSec * 1000,
          hourly: { at: startSec * 1000, now: 300, usual: 100 },
        },
        peak: 200,
        automated: false,
      });
      const changeData = JSON.stringify({
        lead: {
          metric: "visitors",
          name: "",
          window: "hours",
          value: 300,
          expected: 100,
          change: 2,
          strong: true,
          day: yesterday,
        },
        live: 1,
      });
      db.exec(`
        PRAGMA foreign_keys = ON;
        INSERT INTO users (id, username, email) VALUES
          ('a', 'ua', 'a@example.test'),
          ('b', 'ub', 'b@example.test'),
          ('c', 'uc', 'c@example.test');
        INSERT INTO teams (id, name, slug, owner_user_id)
          VALUES ('team-1', 'Team', 'team', 'a');
        INSERT INTO sites (id, team_id, name, domain) VALUES
          ('site-a', 'team-1', 'Alpha Site', 'alpha.example.com'),
          ('site-b', 'team-1', 'Beta Site', 'beta.example.com');
        INSERT INTO team_members (team_id, user_id, role, site_ids_json) VALUES
          ('team-1', 'a', 'owner', '["site-a","site-b"]'),
          ('team-1', 'b', 'member', '["site-a","site-b"]'),
          ('team-1', 'c', 'member', '["site-a","site-b"]');
        INSERT INTO site_insight_settings (
          site_id, enabled, time_zone, run_slot, first_day, last_day, updated_at
        ) VALUES
          ('site-a', 1, 'UTC', 6, 0, ${yesterday}, 0),
          ('site-b', 1, 'UTC', 6, 0, ${yesterday}, 0);
        INSERT INTO notification_rules (
          id, team_id, site_id, name, type, enabled, schedule_json,
          condition_json, recipient_json, state_json, created_at, updated_at
        ) VALUES (
          'rule-team-live', 'team-1', NULL, 'Team Live Insights', 'insight', 1,
          '{"kind":"daily","time":"09:00","timezone":"UTC"}',
          '{"check":"insight","categories":["traffic"],"direction":"both","importantOnly":false,"moments":["live"]}',
          '{"mode":"all_team_members"}',
          '{"insight":{"cursor":0}}',
          ${startSec - 600}, ${startSec - 600}
        );
        INSERT INTO site_insights (
          id, site_id, family, direction, status, important,
          start_day, last_day, time_zone, data_json, created_at, updated_at
        ) VALUES
          ('ins-a', 'site-a', 'traffic', 'up', 'open', 1, ${yesterday}, ${yesterday}, 'UTC', '${insightData}', ${startSec * 1000}, ${startSec * 1000}),
          ('ins-b', 'site-b', 'traffic', 'up', 'open', 0, ${yesterday}, ${yesterday}, 'UTC', '${insightData}', ${startSec * 1000}, ${startSec * 1000});
        INSERT INTO site_insight_changes (
          insight_id, site_id, kind, day, notifiable, data_json, created_at
        ) VALUES
          ('ins-a', 'site-a', 'live', ${yesterday}, 1, '${changeData}', ${startSec * 1000}),
          ('ins-b', 'site-b', 'live', ${yesterday}, 1, '${changeData}', ${startSec * 1000});
      `);

      const realEnv = {
        DB: createSqliteD1Database(db),
        MAIN_SECRET: "test-secret",
      } as never;

      const actualMessageStore = await vi.importActual<
        typeof MessageStoreModule
      >("@/lib/notifications/edge/message-store");
      const actualRuleStore = await vi.importActual<typeof RuleStoreModule>(
        "@/lib/notifications/edge/rule-store",
      );

      listEnabledInsightRules.mockImplementation((envArg) =>
        actualRuleStore.listEnabledInsightRules(envArg),
      );
      resolveNotificationRecipients.mockImplementation((envArg, ruleArg) =>
        actualRuleStore.resolveNotificationRecipients(envArg, ruleArg),
      );
      createNotificationMessage.mockImplementation((envArg, input) =>
        actualMessageStore.createNotificationMessage(envArg, input),
      );
      loadNotificationChart.mockResolvedValue(null);

      let failBTransportOnce = true;
      const deliveredMessages: NotificationMessage[] = [];
      deliverNotificationMessage.mockImplementation(async (envArg, msg) => {
        if (msg.userId === "b" && failBTransportOnce) {
          failBTransportOnce = false;
          throw new Error("Too many subrequests");
        }
        deliveredMessages.push(msg);
        return actualMessageStore.updateNotificationDeliveryResult(envArg, {
          messageId: msg.id,
          status: "sent",
          channels: { inApp: true, email: true },
          deliveryResults: {
            inApp: { status: "sent" },
            email: { status: "sent" },
          },
        });
      });

      const first = await sendLiveInsightsWithProgress({
        ...context(),
        env: realEnv,
      });
      expect(first.done).toBe(false);
      expect(first.failed).toBe(0);
      expect(first.activeRuleId).toBe("rule-team-live");
      expect(first.lastUserId).toBe("a");
      expect(first.pendingDelivery?.userId).toBe("b");
      const pendingMessageId = first.pendingDelivery!.messageId;
      expect(pendingMessageId).toBeTruthy();

      // Before revocation, b's persisted pending row contains both site-a and site-b.
      const bBefore = db
        .prepare(
          "SELECT id, delivery_status, data_json FROM notification_messages WHERE id = ?",
        )
        .get(pendingMessageId) as {
        id: string;
        delivery_status: string;
        data_json: string;
      };
      expect(bBefore.delivery_status).toBe("created");
      const bBeforeInsights = (
        JSON.parse(bBefore.data_json) as {
          insights: { siteId: string; insightId: string }[];
        }
      ).insights;
      expect(bBeforeInsights.map((item) => item.siteId).sort()).toEqual([
        "site-a",
        "site-b",
      ]);

      // Partially revoke b's access: remove site-a, retain site-b.
      db.exec(
        "UPDATE team_members SET site_ids_json = '[\"site-b\"]' WHERE team_id = 'team-1' AND user_id = 'b'",
      );

      const serialized = JSON.parse(JSON.stringify(first)) as {
        lastRuleId?: string;
        activeRuleId?: string;
        lastUserId?: string;
        batchId?: string;
        pendingDelivery?: {
          userId: string;
          messageId: string;
          message?: NotificationMessage;
        };
      };
      const resumed = await sendLiveInsightsWithProgress(
        { ...context(), env: realEnv },
        {
          afterRuleId: serialized.lastRuleId,
          activeRuleId: serialized.activeRuleId,
          afterUserId: serialized.lastUserId,
          batchId: serialized.batchId,
          pendingDelivery: serialized.pendingDelivery,
        },
      );
      expect(resumed).toMatchObject({ done: true, failed: 0 });
      expect(deliveredMessages.map((msg) => msg.userId)).toEqual([
        "a",
        "b",
        "c",
      ]);

      // Resumed delivery for b preserves the stable message ID and scopes content to site-b only.
      const deliveredB = deliveredMessages.find((msg) => msg.userId === "b")!;
      expect(deliveredB.id).toBe(pendingMessageId);
      const deliveredBInsights = deliveredB.data.insights as {
        siteId: string;
        insightId: string;
      }[];
      expect(deliveredBInsights.map((item) => item.siteId)).toEqual(["site-b"]);
      expect(deliveredBInsights.map((item) => item.insightId)).toEqual([
        "ins-b",
      ]);
      expect(deliveredB.title).not.toContain("Alpha Site");
      expect(deliveredB.summary).not.toContain("Alpha Site");
      expect(deliveredB.bodyText).not.toContain("Alpha Site");

      // a and c still received both sites.
      for (const uid of ["a", "c"]) {
        const msg = deliveredMessages.find((entry) => entry.userId === uid)!;
        const siteIds = (msg.data.insights as { siteId: string }[])
          .map((item) => item.siteId)
          .sort();
        expect(siteIds).toEqual(["site-a", "site-b"]);
      }

      // Persisted row in D1 for b keeps the same stable ID, is marked sent, and has only site-b.
      const persistedRows = db
        .prepare(
          "SELECT id, user_id, delivery_status, title, summary, body_text, data_json FROM notification_messages WHERE rule_id = 'rule-team-live' ORDER BY user_id",
        )
        .all() as {
        id: string;
        user_id: string;
        delivery_status: string;
        title: string;
        summary: string;
        body_text: string;
        data_json: string;
      }[];
      expect(persistedRows.map((row) => row.user_id)).toEqual(["a", "b", "c"]);
      const persistedB = persistedRows.find((row) => row.user_id === "b")!;
      expect(persistedB.id).toBe(pendingMessageId);
      expect(persistedB.delivery_status).toBe("sent");
      expect(persistedB.title).not.toContain("Alpha Site");
      expect(persistedB.summary).not.toContain("Alpha Site");
      expect(persistedB.body_text).not.toContain("Alpha Site");
      const persistedBData = JSON.parse(persistedB.data_json) as {
        insights: { siteId: string; insightId: string }[];
        liveUpTo?: number;
      };
      expect(persistedBData.insights.map((item) => item.siteId)).toEqual([
        "site-b",
      ]);
      expect(persistedBData.liveUpTo).toBeGreaterThan(0);

      // Idempotency: a subsequent live check in the same window does not re-notify a, b, or c.
      const countBeforeThird = deliveredMessages.length;
      const third = await sendLiveInsightsWithProgress({
        ...context(),
        env: realEnv,
      });
      expect(third).toMatchObject({ done: true, failed: 0 });
      expect(deliveredMessages.length).toBe(countBeforeThird);
    } finally {
      db.close();
    }
  });
});
