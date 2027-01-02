import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setE2eClock } from "@/lib/edge/runtime/e2e-clock";
import type { ScheduledTaskContext } from "@/lib/edge/scheduled-tasks/runner";
import { queuePersonalDeliveries } from "@/lib/notifications/edge/channel-deliveries";
import { sendDueDeliveries } from "@/lib/notifications/edge/delivery-sender";
import {
  createManualTestNotification,
  createNotificationRulePreview,
  runNotificationRuleManually,
  runNotificationTick,
} from "@/lib/notifications/edge/notification-task";
import type { NotificationRule } from "@/lib/notifications/edge/rule-store";
import type { NotificationMessage } from "@/lib/notifications/message";
const listDueNotificationRules = vi.hoisted(() => vi.fn());
const resolveNotificationRecipients = vi.hoisted(() => vi.fn());
const advanceNotificationRuleSchedule = vi.hoisted(() => vi.fn());
const applyNotificationRuleManualRunResult = vi.hoisted(() => vi.fn());
const evaluateNotificationRule = vi.hoisted(() => vi.fn());
const createNotificationMessage = vi.hoisted(() => vi.fn());
const deliverNotificationMessage = vi.hoisted(() => vi.fn());
const getNotificationMessage = vi.hoisted(() => vi.fn());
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
  getNotificationMessage,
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
  deliveryKey: (eventKey: string) => eventKey,
  queueChannelDeliveries: vi.fn(async () => 0),
  queuePersonalDeliveries: vi.fn(async () => 0),
}));
vi.mock("@/lib/notifications/edge/delivery-sender", () => ({
  sendDueDeliveries: vi.fn(async () => ({
    sent: 0,
    failed: 0,
    email: { sent: 0, failed: 0, skipped: [] },
    more: false,
  })),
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
      rulesFailed: 1,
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

  describe("a run that could not finish", () => {
    const due = () => Math.floor(Date.now() / 1000) - 60;
    const people = [
      { id: "user-1", email: "one@example.test", preferencesJson: "{}" },
      { id: "user-2", email: "two@example.test", preferencesJson: "{}" },
    ];
    beforeEach(() => {
      evaluateNotificationRule.mockResolvedValue({
        status: "triggered",
        message: {
          type: "threshold",
          severity: "warning",
          requiresAttention: true,
          title: "Traffic threshold",
          summary: "Summary",
          bodyText: "Body",
        },
      });
      resolveNotificationRecipients.mockResolvedValue(people);
      createNotificationMessage.mockResolvedValue(message());
      deliverNotificationMessage.mockResolvedValue(message());
    });

    it("keeps its time, so that it is done again", async () => {
      listDueNotificationRules.mockResolvedValue([rule({ nextRunAt: due() })]);
      createNotificationMessage.mockRejectedValueOnce(new Error("D1 is away"));

      const outcome = await runNotificationTick(context());

      expect(outcome.status).toBe("partial");
      expect(outcome.summary).toMatchObject({ rulesFailed: 1 });
      expect(advanceNotificationRuleSchedule).not.toHaveBeenCalled();
    });

    it("does not tell again who was told before", async () => {
      listDueNotificationRules.mockResolvedValue([rule({ nextRunAt: due() })]);
      await runNotificationTick(context());
      const ids = createNotificationMessage.mock.calls.map(
        ([, input]) => input.id,
      );
      createNotificationMessage.mockClear();
      deliverNotificationMessage.mockClear();
      getNotificationMessage.mockImplementation((_env, id) =>
        Promise.resolve(id === ids[0] ? message({ id }) : null),
      );

      const outcome = await runNotificationTick(context());

      expect(ids[0]).not.toBe(ids[1]);
      expect(createNotificationMessage.mock.calls.map(([, i]) => i.id)).toEqual(
        [ids[1]],
      );
      expect(deliverNotificationMessage).toHaveBeenCalledTimes(1);
      expect(outcome.summary).toMatchObject({ messagesCreated: 1 });
    });

    it("queues again at once what could not be queued", async () => {
      listDueNotificationRules.mockResolvedValue([rule({ nextRunAt: due() })]);
      vi.mocked(queuePersonalDeliveries).mockRejectedValueOnce(
        new Error("busy"),
      );

      const outcome = await runNotificationTick(context());

      expect(outcome.status).toBe("success");
      expect(outcome.summary).toMatchObject({ recipientsFailed: 0 });
      expect(queuePersonalDeliveries).toHaveBeenCalledTimes(3);
    });

    it.each([
      ["keeps its time", () => rule({ nextRunAt: due() }), 0],
      [
        "counts from the end of a cooldown",
        () => rule({ cooldownUntil: due() }),
        0,
      ],
      ["gives up once no run is left", () => rule(), 1],
    ])(
      "tells in the app when channels stay unqueued, and %s",
      async (_name, dueRule, advanced) => {
        listDueNotificationRules.mockResolvedValue([dueRule()]);
        vi.mocked(queuePersonalDeliveries).mockRejectedValue(new Error("busy"));

        const outcome = await runNotificationTick(context());

        expect(outcome.status).toBe("partial");
        expect(outcome.summary).toMatchObject({
          recipientsFailed: 2,
          messagesCreated: 2,
        });
        expect(advanceNotificationRuleSchedule).toHaveBeenCalledTimes(advanced);
      },
    );

    it("does not give up a cooldown to queue a channel again", async () => {
      listDueNotificationRules.mockResolvedValue([rule({ nextRunAt: due() })]);
      evaluateNotificationRule.mockResolvedValue({
        status: "triggered",
        cooldownUntil: 9_000_000_000,
        message: {
          type: "threshold",
          severity: "warning",
          requiresAttention: true,
          title: "Traffic threshold",
          summary: "Summary",
          bodyText: "Body",
        },
      });
      vi.mocked(queuePersonalDeliveries).mockRejectedValue(new Error("busy"));

      await runNotificationTick(context());

      expect(advanceNotificationRuleSchedule).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ cooldownUntil: 9_000_000_000 }),
      );
    });

    it("queues, but does not mail, for a message already there", async () => {
      listDueNotificationRules.mockResolvedValue([rule({ nextRunAt: due() })]);
      getNotificationMessage.mockResolvedValue(message());

      await runNotificationTick(context());

      expect(queuePersonalDeliveries).toHaveBeenCalledTimes(2);
      expect(createNotificationMessage).not.toHaveBeenCalled();
      expect(deliverNotificationMessage).not.toHaveBeenCalled();
      expect(advanceNotificationRuleSchedule).toHaveBeenCalled();
    });

    it("queues the mail a run before did not get to", async () => {
      listDueNotificationRules.mockResolvedValue([rule({ nextRunAt: due() })]);
      getNotificationMessage.mockResolvedValue(
        message({ deliveryResults: { email: { status: "pending" } } }),
      );

      await runNotificationTick(context());

      expect(createNotificationMessage).not.toHaveBeenCalled();
      expect(deliverNotificationMessage).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.objectContaining({
          queue: { ruleId: "rule-1", eventKey: expect.any(String) },
        }),
      );
    });

    it("only sends when it carries on with what was left over", async () => {
      vi.mocked(sendDueDeliveries).mockResolvedValue({
        sent: 0,
        failed: 1,
        email: { sent: 2, failed: 0, skipped: ["address_changed"] },
        more: true,
      });

      const outcome = await runNotificationTick({
        ...context(),
        continuation: true,
      });

      expect(listDueNotificationRules).not.toHaveBeenCalled();
      expect(outcome).toMatchObject({
        more: true,
        summary: { channelsFailed: 1, emailSent: 2, emailSkipped: 1 },
      });
    });
  });
});
