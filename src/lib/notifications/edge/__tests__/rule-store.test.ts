import type { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it, vi } from "vitest";

import { createMigratedDatabase } from "@/../scripts/schema/database";
import {
  createSqliteD1Database,
  type SqliteD1Trace,
} from "@/lib/db/__tests__/sqlite-d1";
import { createSessionToken } from "@/lib/edge/auth/session-auth";
import type { ScheduledTaskContext } from "@/lib/edge/scheduled-tasks/runner";
import type { Env } from "@/lib/edge/types";
import { apiApp } from "@/lib/hono/app";
import { runNotificationTick } from "@/lib/notifications/edge/notification-task";
import type { NotificationRule } from "@/lib/notifications/edge/rule-store";
import {
  advanceNotificationRuleSchedule,
  applyNotificationRuleManualRunResult,
  backfillInsightRuleType,
  createNotificationRule,
  deleteNotificationRule,
  listDueNotificationRules,
  listEnabledInsightRules,
  listNotificationRules,
  mapNotificationRule,
  normalizeNotificationRecipientConfig,
  resolveNotificationRecipients,
  updateNotificationRule,
} from "@/lib/notifications/edge/rule-store";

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
    nextRunAt: 100,
    cooldownUntil: null,
    createdByUserId: "user-1",
    createdAt: 1,
    updatedAt: 1,
    ...input,
  };
}

const toCamelCase = (column: string) =>
  column.replace(/_(\w)/g, (_, letter: string) => letter.toUpperCase());

/**
 * The values a rule has after an update: what was bound, or the value of the
 * row where the statement keeps the column as it is.
 */
function savedValues(
  sql: string,
  args: readonly unknown[],
  row: Record<string, unknown>,
): unknown[] {
  const set = /\bSET\b([\s\S]*?)\bWHERE\b/i.exec(sql)?.[1] ?? "";
  const bound = [...args];
  return set.split(",").map((assignment) => {
    const [column = "", value = ""] = assignment
      .split("=")
      .map((part) => part.replace(/[\s"]/g, ""));
    return value.endsWith(column) ? row[toCamelCase(column)] : bound.shift();
  });
}

describe("notification rule store", () => {
  it("normalizes recipient configs and maps nullable rule rows", () => {
    expect(
      normalizeNotificationRecipientConfig({
        mode: "users",
        userIds: [" user-1 ", "user-1", "", 42, "x".repeat(200)],
      }),
    ).toEqual({
      mode: "users",
      userIds: ["user-1", "x".repeat(120)],
    });
    expect(
      normalizeNotificationRecipientConfig({ mode: "team_admins" }),
    ).toEqual({ mode: "team_admins" });
    expect(normalizeNotificationRecipientConfig("not-json")).toEqual({
      mode: "creator",
    });
    for (const unknown of [
      { mode: "channels" },
      { version: 3, members: { mode: "team_admins" }, channels: [] },
    ]) {
      expect(normalizeNotificationRecipientConfig(unknown)).toEqual({
        mode: "unsupported",
      });
    }

    expect(
      mapNotificationRule({
        id: 1,
        teamId: 2,
        siteId: undefined,
        name: null,
        description: null,
        type: "unknown",
        enabled: 0,
        scheduleJson: "{",
        conditionJson: JSON.stringify({ metric: "visitors" }),
        recipientJson: JSON.stringify({ mode: "all_team_members" }),
        stateJson: JSON.stringify({
          milestone: { visitors: { lastBucket: 1000 } },
        }),
        lastCheckedAt: undefined,
        lastTriggeredAt: 3,
        nextRunAt: null,
        cooldownUntil: 4,
        createdByUserId: undefined,
        createdAt: undefined,
        updatedAt: 5,
      } as never),
    ).toMatchObject({
      id: "1",
      teamId: "2",
      siteId: null,
      name: "",
      type: "unsupported",
      enabled: false,
      condition: { metric: "visitors" },
      recipient: { mode: "all_team_members" },
      state: { milestone: { visitors: { lastBucket: 1000 } } },
      lastCheckedAt: null,
      lastTriggeredAt: 3,
      nextRunAt: null,
      cooldownUntil: 4,
      createdByUserId: null,
      createdAt: 0,
      updatedAt: 5,
    });
  });

  it("creates rules with normalized defaults and creator attribution", async () => {
    vi.spyOn(crypto, "randomUUID").mockReturnValue(
      "rule-new" as ReturnType<Crypto["randomUUID"]>,
    );
    vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
    const inserted: unknown[][] = [];
    const env = {
      DB: {
        batch: vi.fn((statements: Array<{ run?: () => unknown }>) =>
          Promise.all(statements.map((statement) => statement.run?.())),
        ),
        prepare: vi.fn((sql: string) => {
          if (/INSERT\s+INTO\s+"?notification_rules"?/i.test(sql)) {
            return {
              bind: vi.fn((...args: unknown[]) => {
                inserted.push(args);
                return { run: vi.fn(() => Promise.resolve()) };
              }),
            };
          }
          if (sql.includes('FROM "sites"') && sql.includes('"team_id"')) {
            return {
              bind: vi.fn(() => ({
                first: vi.fn(() => Promise.resolve({ team_id: "team-1" })),
              })),
            };
          }
          return {
            bind: vi.fn(() => ({
              first: vi.fn(() =>
                Promise.resolve({
                  id: "rule-new",
                  teamId: "team-1",
                  siteId: null,
                  name: "Notification rule",
                  description: "",
                  type: "test",
                  enabled: 1,
                  scheduleJson: JSON.stringify({
                    kind: "interval",
                    everyMinutes: 60,
                  }),
                  conditionJson: "{}",
                  recipientJson: JSON.stringify({ mode: "creator" }),
                  stateJson: "{}",
                  lastCheckedAt: null,
                  lastTriggeredAt: null,
                  nextRunAt: 1_800_003_600,
                  cooldownUntil: null,
                  createdByUserId: "user-1",
                  createdAt: 1_800_000_000,
                  updatedAt: 1_800_000_000,
                }),
              ),
            })),
          };
        }),
      },
    };

    const created = await createNotificationRule(
      env as never,
      { user: { id: "user-1" }, isAdmin: true } as never,
      { teamId: "team-1", name: "   ", schedule: "bad" },
    );

    expect(created.id).toBe("rule-new");
    expect(inserted[0]).toEqual([
      "rule-new",
      "team-1",
      null,
      "Notification rule",
      "",
      "test",
      1,
      JSON.stringify({ kind: "interval", everyMinutes: 60 }),
      "{}",
      JSON.stringify({ mode: "creator" }),
      1_800_003_600,
      "user-1",
      1_800_000_000,
      1_800_000_000,
      "{}",
    ]);
  });

  it("excludes test rules and active cooldowns from due rule queries", async () => {
    let sql = "";
    let bindings: unknown[] = [];
    const env = {
      DB: {
        batch: vi.fn((statements: Array<{ run?: () => unknown }>) =>
          Promise.all(statements.map((statement) => statement.run?.())),
        ),
        prepare: vi.fn((nextSql: string) => {
          sql = nextSql;
          return {
            bind: vi.fn((...nextBindings: unknown[]) => {
              bindings = nextBindings;
              return {
                all: vi.fn(() => Promise.resolve({ results: [] })),
              };
            }),
          };
        }),
      },
    };

    await listDueNotificationRules(env as never, 1000);

    expect(sql).toContain('"notification_rules"');
    expect(sql).toMatch(/<>\s*\?/);
    expect(sql).toMatch(/IS NULL/);
    expect(sql).toMatch(/ORDER BY[\s\S]*ASC/i);
    expect(sql).toMatch(/LIMIT/i);
    expect(bindings).toEqual(expect.arrayContaining([1, "test", 1000]));
  });

  it("writes cooldown when advancing a triggered rule", async () => {
    const bind = vi.fn(() => ({ run: vi.fn(() => Promise.resolve()) }));
    const env = {
      DB: {
        batch: vi.fn((statements: Array<{ run?: () => unknown }>) =>
          Promise.all(statements.map((statement) => statement.run?.())),
        ),
        prepare: vi.fn(() => ({ bind })),
      },
    };

    await advanceNotificationRuleSchedule(env as never, {
      rule: rule(),
      checkedAt: 1000,
      triggeredAt: 1000,
      cooldownUntil: 2000,
    });

    // The time of the check is also compared with that of the last one.
    expect(bind).toHaveBeenCalledWith(
      1000,
      1000,
      1000,
      1000,
      1,
      JSON.stringify({ kind: "interval", everyMinutes: 60 }),
      expect.any(Number),
      2000,
      1000,
      1,
      "threshold",
      "site-1",
      "{}",
      2000,
      1000,
      null,
      1000,
      "rule-1",
    );
  });

  it("applies manual run state and advances only due next run", async () => {
    const bind = vi.fn(() => ({ run: vi.fn(() => Promise.resolve()) }));
    const env = {
      DB: {
        batch: vi.fn((statements: Array<{ run?: () => unknown }>) =>
          Promise.all(statements.map((statement) => statement.run?.())),
        ),
        prepare: vi.fn(() => ({ bind })),
      },
    };

    await applyNotificationRuleManualRunResult(env as never, {
      rule: rule({ nextRunAt: 900 }),
      checkedAt: 1000,
      triggeredAt: 1000,
      cooldownUntil: 2000,
      state: { threshold: { lastTriggerKey: "key-1" } },
    });
    await applyNotificationRuleManualRunResult(env as never, {
      rule: rule({ id: "rule-future", nextRunAt: 3000 }),
      checkedAt: 1000,
    });

    expect(bind).toHaveBeenNthCalledWith(
      1,
      1000,
      1000,
      1000,
      1000,
      1,
      JSON.stringify({ kind: "interval", everyMinutes: 60 }),
      expect.any(Number),
      1000,
      1,
      "threshold",
      "site-1",
      "{}",
      JSON.stringify({ threshold: { lastTriggerKey: "key-1" } }),
      2000,
      1000,
      1,
      "threshold",
      "site-1",
      "{}",
      2000,
      1000,
      null,
      1000,
      "rule-1",
    );
    const calls = bind.mock.calls as unknown[][];
    expect(calls[0][6]).toBeGreaterThan(1000);
    expect(bind).toHaveBeenNthCalledWith(
      2,
      1000,
      1000,
      null,
      1000,
      1,
      JSON.stringify({ kind: "interval", everyMinutes: 60 }),
      3000,
      null,
      1000,
      1,
      "threshold",
      "site-1",
      "{}",
      null,
      1000,
      null,
      1000,
      "rule-future",
    );
  });

  it("lists only manageable rules with actor-scoped filters for non-admins", async () => {
    const bind = vi.fn(() => ({
      all: vi.fn(() =>
        Promise.resolve({
          results: [
            {
              id: "rule-1",
              teamId: "team-1",
              siteId: null,
              name: "Rule",
              description: null,
              type: "report",
              enabled: 1,
              scheduleJson: "{}",
              conditionJson: "{}",
              recipientJson: "{}",
              stateJson: "{}",
              lastCheckedAt: null,
              lastTriggeredAt: null,
              nextRunAt: null,
              cooldownUntil: null,
              createdByUserId: null,
              createdAt: 1,
              updatedAt: 2,
            },
          ],
        }),
      ),
    }));
    const env = {
      DB: {
        batch: vi.fn((statements: Array<{ run?: () => unknown }>) =>
          Promise.all(statements.map((statement) => statement.run?.())),
        ),
        prepare: vi.fn(() => ({ bind })),
      },
    };

    const rules = await listNotificationRules(
      env as never,
      { user: { id: "user-1" }, isAdmin: false } as never,
    );

    expect(rules).toHaveLength(1);
    expect(bind.mock.calls[0]).toEqual(
      expect.arrayContaining(["user-1", "owner", "admin"]),
    );
    const prepareCalls = env.DB.prepare.mock.calls as unknown as Array<
      [string]
    >;
    const sql = String(prepareCalls[0]?.[0] ?? "");
    expect(sql).toContain("LEFT JOIN");
    expect(sql).toContain('"team_members"');
    expect(sql).toContain('"owner_user_id"');
  });

  it("requires manage permission when listing rules by team", async () => {
    const preparedSql: string[] = [];
    const env = {
      DB: {
        batch: vi.fn((statements: Array<{ run?: () => unknown }>) =>
          Promise.all(statements.map((statement) => statement.run?.())),
        ),
        prepare: vi.fn((sql: string) => {
          preparedSql.push(sql);
          if (sql.includes('FROM "teams"') && sql.includes('"owner_user_id"')) {
            return {
              bind: vi.fn(() => ({
                first: vi.fn(() =>
                  Promise.resolve({ id: "team-1", ownerUserId: "owner-1" }),
                ),
              })),
            };
          }
          if (
            sql.includes('FROM "team_members"') &&
            sql.includes('"site_ids_json"')
          ) {
            return {
              bind: vi.fn(() => ({
                first: vi.fn(() =>
                  Promise.resolve({ role: "member", siteIdsJson: "[]" }),
                ),
              })),
            };
          }
          return {
            bind: vi.fn(() => ({
              all: vi.fn(() => Promise.resolve({ results: [] })),
            })),
          };
        }),
      },
    };

    await expect(
      listNotificationRules(
        env as never,
        { user: { id: "member-1" }, isAdmin: false } as never,
        { teamId: "team-1" },
      ),
    ).rejects.toThrow("Forbidden");
    expect(preparedSql.join("\n")).not.toContain("FROM notification_rules");
  });

  it("deletes manageable rules and returns false for missing rules", async () => {
    const run = vi.fn(() => Promise.resolve());
    const env = {
      DB: {
        batch: vi.fn((statements: Array<{ run?: () => unknown }>) =>
          Promise.all(statements.map((statement) => statement.run?.())),
        ),
        prepare: vi.fn((sql: string) => {
          if (/DELETE\s+FROM\s+"?notification_rules"?/i.test(sql)) {
            return { bind: vi.fn(() => ({ run })) };
          }
          if (sql.includes('FROM "sites"') && sql.includes('"team_id"')) {
            return {
              bind: vi.fn(() => ({
                first: vi.fn(() => Promise.resolve({ team_id: "team-1" })),
              })),
            };
          }
          return {
            bind: vi.fn((id: string) => ({
              first: vi.fn(() =>
                Promise.resolve(
                  id === "missing"
                    ? null
                    : {
                        id,
                        teamId: "team-1",
                        siteId: null,
                        name: "Rule",
                        description: "",
                        type: "report",
                        enabled: 1,
                        scheduleJson: "{}",
                        conditionJson: "{}",
                        recipientJson: "{}",
                        stateJson: "{}",
                        lastCheckedAt: null,
                        lastTriggeredAt: null,
                        nextRunAt: null,
                        cooldownUntil: null,
                        createdByUserId: null,
                        createdAt: 1,
                        updatedAt: 1,
                      },
                ),
              ),
            })),
          };
        }),
      },
    };
    const actor = { user: { id: "admin-1" }, isAdmin: true } as never;

    await expect(
      deleteNotificationRule(env as never, actor, "rule-1"),
    ).resolves.toBe(true);
    await expect(
      deleteNotificationRule(env as never, actor, "missing"),
    ).resolves.toBe(false);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("resolves recipients for creator, explicit users, and team roles", async () => {
    const preparedSql: string[] = [];
    const env = {
      DB: {
        batch: vi.fn((statements: Array<{ run?: () => unknown }>) =>
          Promise.all(statements.map((statement) => statement.run?.())),
        ),
        prepare: vi.fn((sql: string) => {
          preparedSql.push(sql);
          return {
            bind: vi.fn(() => ({
              first: vi.fn(() =>
                Promise.resolve({
                  id: "creator",
                  email: "creator@example.test",
                  preferencesJson: "{}",
                  preferredLocale: "en",
                  timeZone: "UTC",
                }),
              ),
              all: vi.fn(() =>
                Promise.resolve({
                  results: [
                    {
                      id: "user-1",
                      email: "user@example.test",
                      preferencesJson: "{}",
                      preferredLocale: "en",
                      timeZone: "UTC",
                    },
                  ],
                }),
              ),
            })),
          };
        }),
      },
    };

    await expect(
      resolveNotificationRecipients(
        env as never,
        rule({ recipient: { mode: "creator" } }),
      ),
    ).resolves.toHaveLength(1);
    await expect(
      resolveNotificationRecipients(
        env as never,
        rule({ recipient: { mode: "users", userIds: ["user-1", "user-2"] } }),
      ),
    ).resolves.toHaveLength(1);
    await expect(
      resolveNotificationRecipients(
        env as never,
        rule({ recipient: { mode: "team_admins" } }),
      ),
    ).resolves.toHaveLength(1);
    await expect(
      resolveNotificationRecipients(
        env as never,
        rule({ recipient: { mode: "creator" }, createdByUserId: null }),
      ),
    ).resolves.toEqual([]);

    expect(preparedSql).toHaveLength(3);
    expect(preparedSql[1]).toContain("IN (?, ?)");
    expect(preparedSql[2]).toContain('"team_members"');
    expect(preparedSql[2]).toContain('"teams"');
    expect(preparedSql[2]).toContain('"owner_user_id"');
  });

  it("preserves omitted fields when partially updating rule state", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
    const currentRow = {
      id: "rule-1",
      teamId: "team-1",
      siteId: "site-1",
      name: "Daily report",
      description: "Original",
      type: "report",
      enabled: 1,
      scheduleJson: JSON.stringify({
        kind: "daily",
        time: "08:00",
        timezone: "UTC",
      }),
      conditionJson: JSON.stringify({ reportType: "daily" }),
      recipientJson: JSON.stringify({ mode: "team_admins" }),
      stateJson: "{}",
      lastCheckedAt: null,
      lastTriggeredAt: null,
      nextRunAt: 1_800_010_000,
      cooldownUntil: null,
      createdByUserId: "user-1",
      createdAt: 1,
      updatedAt: 1,
    };
    const updateBind = vi.fn(() => ({
      run: vi.fn(() => Promise.resolve()),
    }));
    const env = {
      DB: {
        batch: vi.fn((statements: Array<{ run?: () => unknown }>) =>
          Promise.all(statements.map((statement) => statement.run?.())),
        ),
        prepare: vi.fn((sql: string) => {
          if (/UPDATE\s+"?notification_rules"?/i.test(sql)) {
            return { bind: updateBind };
          }
          if (sql.includes('FROM "sites"') && sql.includes('"team_id"')) {
            return {
              bind: vi.fn(() => ({
                first: vi.fn(() => Promise.resolve({ team_id: "team-1" })),
              })),
            };
          }
          return {
            bind: vi.fn(() => ({
              first: vi.fn(() => Promise.resolve(currentRow)),
            })),
          };
        }),
      },
    };

    await updateNotificationRule(
      env as never,
      { user: { id: "admin-1" }, isAdmin: true } as never,
      { ruleId: "rule-1", enabled: false },
    );

    // Everything else stays as it is in the row.
    expect(updateBind).toHaveBeenCalledWith(
      0,
      1_800_000_000,
      "rule-1",
      "team-1",
    );
  });

  it("only recalculates schedule and recipient fields when those fields are provided", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
    const currentRow = {
      id: "rule-1",
      teamId: "team-1",
      siteId: "site-1",
      name: "Threshold",
      description: "",
      type: "threshold",
      enabled: 1,
      scheduleJson: JSON.stringify({ kind: "interval", everyMinutes: 60 }),
      conditionJson: JSON.stringify({ metric: "visitors" }),
      recipientJson: JSON.stringify({ mode: "team_admins" }),
      stateJson: "{}",
      lastCheckedAt: null,
      lastTriggeredAt: null,
      nextRunAt: 1_800_010_000,
      cooldownUntil: null,
      createdByUserId: "user-1",
      createdAt: 1,
      updatedAt: 1,
    };
    const calls: unknown[][] = [];
    const env = {
      DB: {
        batch: vi.fn((statements: Array<{ run?: () => unknown }>) =>
          Promise.all(statements.map((statement) => statement.run?.())),
        ),
        prepare: vi.fn((sql: string) => {
          if (/UPDATE\s+"?notification_rules"?/i.test(sql)) {
            return {
              bind: vi.fn((...args: unknown[]) => {
                calls.push(savedValues(sql, args, currentRow));
                return { run: vi.fn(() => Promise.resolve()) };
              }),
            };
          }
          if (sql.includes('FROM "sites"') && sql.includes('"team_id"')) {
            return {
              bind: vi.fn(() => ({
                first: vi.fn(() => Promise.resolve({ team_id: "team-1" })),
              })),
            };
          }
          return {
            bind: vi.fn(() => ({
              first: vi.fn(() => Promise.resolve(currentRow)),
            })),
          };
        }),
      },
    };
    const actor = { user: { id: "admin-1" }, isAdmin: true } as never;

    await updateNotificationRule(env as never, actor, {
      ruleId: "rule-1",
      name: "Renamed",
    });
    await updateNotificationRule(env as never, actor, {
      ruleId: "rule-1",
      schedule: { kind: "interval", everyMinutes: 120 },
    });
    await updateNotificationRule(env as never, actor, {
      ruleId: "rule-1",
      recipient: { mode: "creator" },
    });

    expect(calls[0][4]).toBe("threshold");
    expect(calls[0][6]).toBe(currentRow.scheduleJson);
    expect(calls[0][8]).toBe(currentRow.recipientJson);
    expect(calls[0][9]).toBe("{}");
    expect(calls[0][10]).toBeNull();
    expect(calls[0][11]).toBe(1_800_010_000);
    expect(calls[1][6]).toBe(
      JSON.stringify({ kind: "interval", everyMinutes: 120 }),
    );
    expect(calls[1][9]).toBe("{}");
    expect(calls[1][10]).toBeNull();
    expect(calls[1][11]).not.toBe(1_800_010_000);
    expect(calls[2][8]).toBe(JSON.stringify({ mode: "creator" }));
    expect(calls[2][6]).toBe(currentRow.scheduleJson);
  });

  it("resets state and cooldown when condition, type, or site changes", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
    const condition = {
      metric: "visitors",
      window: "last_1h",
      operator: ">=",
      value: 10,
      mode: "percent",
    };
    const currentRow = {
      id: "rule-1",
      teamId: "team-1",
      siteId: "site-1",
      name: "Threshold",
      description: "",
      type: "threshold",
      enabled: 1,
      scheduleJson: JSON.stringify({ kind: "interval", everyMinutes: 60 }),
      conditionJson: JSON.stringify(condition),
      recipientJson: JSON.stringify({ mode: "team_admins" }),
      stateJson: JSON.stringify({ threshold: { lastTriggerKey: "old" } }),
      lastCheckedAt: 10,
      lastTriggeredAt: 20,
      nextRunAt: 1_800_010_000,
      cooldownUntil: 1_800_020_000,
      createdByUserId: "user-1",
      createdAt: 1,
      updatedAt: 1,
    };
    const calls: unknown[][] = [];
    const env = {
      DB: {
        batch: vi.fn((statements: Array<{ run?: () => unknown }>) =>
          Promise.all(statements.map((statement) => statement.run?.())),
        ),
        prepare: vi.fn((sql: string) => {
          if (/UPDATE\s+"?notification_rules"?/i.test(sql)) {
            return {
              bind: vi.fn((...args: unknown[]) => {
                calls.push(savedValues(sql, args, currentRow));
                return { run: vi.fn(() => Promise.resolve()) };
              }),
            };
          }
          if (sql.includes('FROM "sites"') && sql.includes('"team_id"')) {
            return {
              bind: vi.fn(() => ({
                first: vi.fn(() => Promise.resolve({ team_id: "team-1" })),
              })),
            };
          }
          return {
            bind: vi.fn(() => ({
              first: vi.fn(() => Promise.resolve(currentRow)),
            })),
          };
        }),
      },
    };
    const actor = { user: { id: "admin-1" }, isAdmin: true } as never;

    await updateNotificationRule(env as never, actor, {
      ruleId: "rule-1",
      condition: { ...condition, value: 20 },
    });
    await updateNotificationRule(env as never, actor, {
      ruleId: "rule-1",
      type: "change",
    });
    await updateNotificationRule(env as never, actor, {
      ruleId: "rule-1",
      siteId: "site-2",
    });

    // Saving the same condition again only rewrites it in the new version.
    await updateNotificationRule(env as never, actor, {
      ruleId: "rule-1",
      condition,
    });
    const same = calls.pop()!;
    expect(same[7]).toContain('"version":2');
    expect(same[9]).toBe(currentRow.stateJson);
    expect(same[10]).toBe(1_800_020_000);

    expect(calls).toHaveLength(3);
    for (const call of calls) {
      expect(call[9]).toBe("{}");
      expect(call[10]).toBeNull();
    }
  });

  it("refuses a condition that cannot run", async () => {
    const filtered = {
      version: 2,
      timezone: "UTC",
      combinator: "all",
      conditions: [
        {
          metric: "views",
          window: { kind: "rolling", hours: 1 },
          compare: "value",
          operator: ">",
          value: 1,
          filter: { filterDslVersion: 1, filterDsl: 'page.path eq "/a"' },
        },
      ],
    };
    const run = vi.fn(() => Promise.resolve());
    const env = {
      DB: {
        batch: vi.fn((statements: Array<{ run?: () => unknown }>) =>
          Promise.all(statements.map((statement) => statement.run?.())),
        ),
        prepare: vi.fn((sql: string) => ({
          bind: vi.fn(() => ({
            run,
            first: vi.fn(() =>
              Promise.resolve(
                sql.includes('FROM "notification_rules"')
                  ? {
                      id: "rule-1",
                      teamId: "team-1",
                      siteId: null,
                      name: "Filtered",
                      type: "threshold",
                      enabled: 1,
                      scheduleJson: '{"kind":"interval","everyMinutes":60}',
                      conditionJson: JSON.stringify(filtered),
                      recipientJson: '{"mode":"creator"}',
                      stateJson: "{}",
                    }
                  : { id: "team-1", team_id: "team-1" },
              ),
            ),
          })),
        })),
      },
    };
    const actor = { user: { id: "admin-1" }, isAdmin: true } as never;
    const create = (condition: Record<string, unknown>) =>
      createNotificationRule(env as never, actor, {
        teamId: "team-1",
        name: "Rule",
        type: "threshold",
        schedule: { kind: "interval", everyMinutes: 30 },
        condition,
      });
    await expect(create({ metric: "revenue" })).rejects.toThrow(
      "Invalid notification condition: invalid_metric",
    );
    await expect(create(filtered)).rejects.toThrow("filter_interval_too_short");
    const bad = structuredClone(filtered);
    bad.conditions[0]!.filter.filterDsl = "nothing eq";
    await expect(create(bad)).rejects.toThrow("invalid_filter");
    await expect(
      updateNotificationRule(env as never, actor, {
        ruleId: "rule-1",
        schedule: { kind: "interval", everyMinutes: 30 },
      }),
    ).rejects.toThrow("filter_interval_too_short");
    expect(run).not.toHaveBeenCalled();
  });

  it("preserves state and cooldown for metadata and schedule-only updates", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
    const stateJson = JSON.stringify({
      threshold: { lastTriggerKey: "old" },
    });
    const currentRow = {
      id: "rule-1",
      teamId: "team-1",
      siteId: "site-1",
      name: "Threshold",
      description: "",
      type: "threshold",
      enabled: 1,
      scheduleJson: JSON.stringify({ kind: "interval", everyMinutes: 60 }),
      conditionJson: JSON.stringify({ metric: "visitors", value: 10 }),
      recipientJson: JSON.stringify({ mode: "team_admins" }),
      stateJson,
      lastCheckedAt: 10,
      lastTriggeredAt: 20,
      nextRunAt: 1_800_010_000,
      cooldownUntil: 1_800_020_000,
      createdByUserId: "user-1",
      createdAt: 1,
      updatedAt: 1,
    };
    const calls: unknown[][] = [];
    const env = {
      DB: {
        batch: vi.fn((statements: Array<{ run?: () => unknown }>) =>
          Promise.all(statements.map((statement) => statement.run?.())),
        ),
        prepare: vi.fn((sql: string) => {
          if (/UPDATE\s+"?notification_rules"?/i.test(sql)) {
            return {
              bind: vi.fn((...args: unknown[]) => {
                calls.push(savedValues(sql, args, currentRow));
                return { run: vi.fn(() => Promise.resolve()) };
              }),
            };
          }
          if (sql.includes('FROM "sites"') && sql.includes('"team_id"')) {
            return {
              bind: vi.fn(() => ({
                first: vi.fn(() => Promise.resolve({ team_id: "team-1" })),
              })),
            };
          }
          return {
            bind: vi.fn(() => ({
              first: vi.fn(() => Promise.resolve(currentRow)),
            })),
          };
        }),
      },
    };
    const actor = { user: { id: "admin-1" }, isAdmin: true } as never;

    await updateNotificationRule(env as never, actor, {
      ruleId: "rule-1",
      name: "Renamed",
      description: "Updated",
      enabled: false,
      recipient: { mode: "creator" },
    });
    await updateNotificationRule(env as never, actor, {
      ruleId: "rule-1",
      schedule: { kind: "interval", everyMinutes: 120 },
    });

    expect(calls[0][9]).toBe(stateJson);
    expect(calls[0][10]).toBe(1_800_020_000);
    expect(calls[0][11]).toBe(1_800_010_000);
    expect(calls[1][9]).toBe(stateJson);
    expect(calls[1][10]).toBe(1_800_020_000);
    expect(calls[1][11]).not.toBe(1_800_010_000);

    // A time zone moves calendar windows, but not the last 24 hours.
    const daily = (timezone: string) => ({
      kind: "daily" as const,
      time: "08:00",
      timezone,
    });
    for (const [window, state] of [
      ["last_24h", stateJson],
      ["yesterday", "{}"],
    ]) {
      Object.assign(currentRow, {
        scheduleJson: JSON.stringify(daily("UTC")),
        conditionJson: JSON.stringify({
          metric: "visitors",
          operator: ">",
          value: 10,
          window,
        }),
      });
      await updateNotificationRule(env as never, actor, {
        ruleId: "rule-1",
        schedule: daily("Asia/Tokyo"),
      });
      expect(calls.at(-1)?.[9]).toBe(state);
    }
  });
});

describe("notification rule scope, site ownership, and recipient authorization", () => {
  const databases = new Set<DatabaseSync>();

  afterEach(() => {
    vi.restoreAllMocks();
    for (const database of databases) database.close();
    databases.clear();
  });

  async function createAuthFixture() {
    const database = createMigratedDatabase();
    databases.add(database);
    const now = Math.floor(Date.now() / 1000);

    const insertUser = database.prepare(
      `INSERT INTO users (
         id, email, name, username, system_role,
         notification_preferences_json, preferences_json,
         created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insertUser.run(
      "user-victim",
      "victim@example.test",
      "Victim Owner",
      "victim",
      "user",
      JSON.stringify({ email: true }),
      JSON.stringify({ preferredLocale: "zh", timeZone: "Asia/Shanghai" }),
      now,
      now,
    );
    insertUser.run(
      "user-other",
      "other@example.test",
      "Other Owner",
      "other",
      "user",
      JSON.stringify({ email: true }),
      JSON.stringify({ preferredLocale: "en", timeZone: "UTC" }),
      now,
      now,
    );
    insertUser.run(
      "member-other",
      "member-other@example.test",
      "Other Member",
      "member-other",
      "user",
      JSON.stringify({ email: false }),
      JSON.stringify({ preferredLocale: "en", timeZone: "UTC" }),
      now,
      now,
    );
    insertUser.run(
      "user-admin",
      "admin@example.test",
      "System Admin",
      "sysadmin",
      "admin",
      JSON.stringify({ email: true }),
      JSON.stringify({ preferredLocale: "en", timeZone: "UTC" }),
      now,
      now,
    );

    const insertTeam = database.prepare(
      "INSERT INTO teams (id, name, slug, owner_user_id, created_at) VALUES (?, ?, ?, ?, ?)",
    );
    insertTeam.run(
      "team-victim",
      "Victim Team",
      "team-victim",
      "user-victim",
      now,
    );
    insertTeam.run("team-other", "Other Team", "team-other", "user-other", now);
    insertTeam.run(
      "team-second",
      "Second Team",
      "team-second",
      "user-other",
      now,
    );

    const insertMember = database.prepare(
      "INSERT INTO team_members (team_id, user_id, role, site_ids_json) VALUES (?, ?, ?, ?)",
    );
    insertMember.run("team-victim", "user-victim", "owner", "[]");
    insertMember.run("team-other", "user-other", "owner", "[]");
    insertMember.run("team-other", "member-other", "member", "[]");
    insertMember.run("team-second", "user-other", "owner", "[]");

    const insertSite = database.prepare(
      "INSERT INTO sites (id, team_id, name, domain) VALUES (?, ?, ?, ?)",
    );
    insertSite.run("site-victim", "team-victim", "Victim Site", "victim.test");
    insertSite.run("site-other", "team-other", "Other Site", "other.test");
    insertSite.run("site-second", "team-second", "Second Site", "second.test");

    database
      .prepare(
        `INSERT INTO notification_rules (
           id, team_id, site_id, name, description, type, enabled,
           schedule_json, condition_json, recipient_json, state_json,
           next_run_at, cooldown_until, created_by_user_id, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "rule-victim-1",
        "team-victim",
        "site-victim",
        "Victim Rule",
        "Private rule",
        "threshold",
        1,
        JSON.stringify({ kind: "interval", everyMinutes: 60 }),
        JSON.stringify({ metric: "visitors", operator: ">", value: 100 }),
        JSON.stringify({ mode: "creator" }),
        "{}",
        now + 3600,
        null,
        "user-victim",
        now,
        now,
      );

    database
      .prepare(
        `INSERT INTO notification_rules (
           id, team_id, site_id, name, description, type, enabled,
           schedule_json, condition_json, recipient_json, state_json,
           next_run_at, cooldown_until, created_by_user_id, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "rule-other-1",
        "team-other",
        "site-other",
        "Other Rule",
        "Owned by other",
        "threshold",
        1,
        JSON.stringify({ kind: "interval", everyMinutes: 60 }),
        JSON.stringify({ metric: "visitors", operator: ">", value: 10 }),
        JSON.stringify({ mode: "users", userIds: ["member-other"] }),
        "{}",
        now + 3600,
        null,
        "user-other",
        now,
        now,
      );

    const trace: SqliteD1Trace = { preparedSql: [], bindings: [] };
    const env = {
      DB: createSqliteD1Database(database, trace),
      MAIN_SECRET: "test-main-secret-at-least-32-chars-long",
    } as unknown as Env;
    const ctx = {
      waitUntil: vi.fn(),
      passThroughOnException: vi.fn(),
    } as unknown as ExecutionContext;

    const otherToken = await createSessionToken(env, {
      id: "user-other",
      name: "Other Owner",
      username: "other",
      systemRole: "user",
      passwordHash: null,
    });
    const memberToken = await createSessionToken(env, {
      id: "member-other",
      name: "Other Member",
      username: "member-other",
      systemRole: "user",
      passwordHash: null,
    });
    const victimToken = await createSessionToken(env, {
      id: "user-victim",
      name: "Victim Owner",
      username: "victim",
      systemRole: "user",
      passwordHash: null,
    });
    const adminToken = await createSessionToken(env, {
      id: "user-admin",
      name: "System Admin",
      username: "sysadmin",
      systemRole: "admin",
      passwordHash: null,
    });

    return {
      database,
      env,
      ctx,
      trace,
      now,
      otherToken,
      memberToken,
      victimToken,
      adminToken,
    };
  }

  it("blocks cross-team rule takeover via PATCH and preserves source rule ownership", async () => {
    const { database, env, ctx, otherToken } = await createAuthFixture();

    const getRes = await apiApp.fetch(
      new Request(
        "https://app.test/api/private/admin/notification-rules?teamId=team-victim",
        {
          headers: { cookie: `if_session=${otherToken}` },
        },
      ),
      env,
      ctx,
    );
    expect(getRes.status).toBe(403);

    const patchRes = await apiApp.fetch(
      new Request("https://app.test/api/private/admin/notification-rules", {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          cookie: `if_session=${otherToken}`,
        },
        body: JSON.stringify({
          ruleId: "rule-victim-1",
          teamId: "team-other",
          siteId: null,
        }),
      }),
      env,
      ctx,
    );
    expect(patchRes.status).toBe(403);

    const persisted = database
      .prepare(
        "SELECT team_id, site_id, name FROM notification_rules WHERE id = ?",
      )
      .get("rule-victim-1") as {
      team_id: string;
      site_id: string | null;
      name: string;
    };
    expect(persisted).toEqual({
      team_id: "team-victim",
      site_id: "site-victim",
      name: "Victim Rule",
    });
  });

  it("enforces site-to-team ownership on create, update, and cross-team transfer", async () => {
    const { env, ctx, otherToken, adminToken } = await createAuthFixture();

    // Even when managing both team-other and team-second, attaching site-second to team-other fails.
    const crossSiteCreate = await apiApp.fetch(
      new Request("https://app.test/api/private/admin/notification-rules", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: `if_session=${otherToken}`,
        },
        body: JSON.stringify({
          teamId: "team-other",
          siteId: "site-second",
          name: "Mismatched site",
        }),
      }),
      env,
      ctx,
    );
    expect(crossSiteCreate.status).toBe(403);

    // Even system admins cannot attach a site from another team to a rule.
    const adminCrossSitePatch = await apiApp.fetch(
      new Request("https://app.test/api/private/admin/notification-rules", {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          cookie: `if_session=${adminToken}`,
        },
        body: JSON.stringify({
          ruleId: "rule-other-1",
          siteId: "site-victim",
        }),
      }),
      env,
      ctx,
    );
    expect(adminCrossSitePatch.status).toBe(403);

    // Moving team-other's rule to team-second without clearing/updating site-other fails.
    const moveWithoutSiteUpdate = await apiApp.fetch(
      new Request("https://app.test/api/private/admin/notification-rules", {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          cookie: `if_session=${otherToken}`,
        },
        body: JSON.stringify({
          ruleId: "rule-other-1",
          teamId: "team-second",
          recipient: { mode: "creator" },
        }),
      }),
      env,
      ctx,
    );
    expect(moveWithoutSiteUpdate.status).toBe(403);

    // Authorized same-team update (including clearing siteId to null) succeeds.
    const clearSitePatch = await apiApp.fetch(
      new Request("https://app.test/api/private/admin/notification-rules", {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          cookie: `if_session=${otherToken}`,
        },
        body: JSON.stringify({
          ruleId: "rule-other-1",
          siteId: null,
          name: "Other Rule Cleared",
        }),
      }),
      env,
      ctx,
    );
    expect(clearSitePatch.status).toBe(200);
    const clearedBody = (await clearSitePatch.json()) as {
      data: NotificationRule;
    };
    expect(clearedBody.data.teamId).toBe("team-other");
    expect(clearedBody.data.siteId).toBeNull();
    expect(clearedBody.data.name).toBe("Other Rule Cleared");

    // Authorized cross-team transfer succeeds when actor manages both teams,
    // destination site belongs to destination team, and recipients belong to destination team.
    const transferRes = await apiApp.fetch(
      new Request("https://app.test/api/private/admin/notification-rules", {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          cookie: `if_session=${otherToken}`,
        },
        body: JSON.stringify({
          ruleId: "rule-other-1",
          teamId: "team-second",
          siteId: "site-second",
          recipient: { mode: "users", userIds: ["user-other"] },
        }),
      }),
      env,
      ctx,
    );
    expect(transferRes.status).toBe(200);
    const transferredBody = (await transferRes.json()) as {
      data: NotificationRule;
    };
    expect(transferredBody.data.teamId).toBe("team-second");
    expect(transferredBody.data.siteId).toBe("site-second");
  });

  it("blocks cross-tenant recipient targeting and probing on rules and recipient resolution", async () => {
    const { database, env, ctx, otherToken } = await createAuthFixture();

    const targetVictimCreate = await apiApp.fetch(
      new Request("https://app.test/api/private/admin/notification-rules", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: `if_session=${otherToken}`,
        },
        body: JSON.stringify({
          teamId: "team-other",
          name: "Cross-tenant recipient",
          recipient: { mode: "users", userIds: ["user-victim"] },
        }),
      }),
      env,
      ctx,
    );
    const targetMissingCreate = await apiApp.fetch(
      new Request("https://app.test/api/private/admin/notification-rules", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: `if_session=${otherToken}`,
        },
        body: JSON.stringify({
          teamId: "team-other",
          name: "Missing recipient",
          recipient: { mode: "users", userIds: ["user-does-not-exist"] },
        }),
      }),
      env,
      ctx,
    );
    expect(targetVictimCreate.status).toBe(403);
    expect(targetMissingCreate.status).toBe(403);

    // Moving rule-other-1 (which targets member-other) to team-second where member-other is not a member fails.
    const transferWithStaleRecipient = await apiApp.fetch(
      new Request("https://app.test/api/private/admin/notification-rules", {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          cookie: `if_session=${otherToken}`,
        },
        body: JSON.stringify({
          ruleId: "rule-other-1",
          teamId: "team-second",
          siteId: null,
        }),
      }),
      env,
      ctx,
    );
    expect(transferWithStaleRecipient.status).toBe(403);

    // Even if a stored rule references an out-of-team user or removed creator,
    // resolveNotificationRecipients excludes them at delivery time.
    const resolvedUsers = await resolveNotificationRecipients(
      env,
      rule({
        teamId: "team-other",
        recipient: {
          mode: "users",
          userIds: ["member-other", "user-victim", "user-admin"],
        },
      }),
    );
    expect(resolvedUsers.map((r) => r.id)).toEqual(["member-other"]);

    const removedCreatorResolved = await resolveNotificationRecipients(
      env,
      rule({
        teamId: "team-second",
        recipient: { mode: "creator" },
        createdByUserId: "member-other",
      }),
    );
    expect(removedCreatorResolved).toEqual([]);

    const adminCreatorResolved = await resolveNotificationRecipients(
      env,
      rule({
        teamId: "team-second",
        recipient: { mode: "creator" },
        createdByUserId: "user-admin",
      }),
    );
    expect(adminCreatorResolved.map((r) => r.id)).toEqual(["user-admin"]);

    // Verify no rule targeting user-victim was inserted.
    const victimRecipientRules = database
      .prepare(
        "SELECT id FROM notification_rules WHERE recipient_json LIKE '%user-victim%'",
      )
      .all();
    expect(victimRecipientRules).toEqual([]);
  });

  it("blocks cross-tenant recipient targeting, probing, and site spoofing in manual test notifications", async () => {
    const { database, env, ctx, otherToken } = await createAuthFixture();

    const targetVictim = await apiApp.fetch(
      new Request("https://app.test/api/private/admin/notification-test", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: `if_session=${otherToken}`,
        },
        body: JSON.stringify({
          teamId: "team-other",
          userId: "user-victim",
        }),
      }),
      env,
      ctx,
    );
    const targetMissing = await apiApp.fetch(
      new Request("https://app.test/api/private/admin/notification-test", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: `if_session=${otherToken}`,
        },
        body: JSON.stringify({
          teamId: "team-other",
          userId: "user-does-not-exist",
        }),
      }),
      env,
      ctx,
    );
    const spoofedSite = await apiApp.fetch(
      new Request("https://app.test/api/private/admin/notification-test", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: `if_session=${otherToken}`,
        },
        body: JSON.stringify({
          teamId: "team-other",
          siteId: "site-victim",
        }),
      }),
      env,
      ctx,
    );

    expect(targetVictim.status).toBe(403);
    expect(targetMissing.status).toBe(403);
    expect(spoofedSite.status).toBe(403);

    const messagesBeforeValid = database
      .prepare("SELECT COUNT(*) AS count FROM notification_messages")
      .get() as { count: number };
    expect(messagesBeforeValid.count).toBe(0);

    // Authorized manual test to a legitimate team member with a team-owned site succeeds.
    const validTest = await apiApp.fetch(
      new Request("https://app.test/api/private/admin/notification-test", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: `if_session=${otherToken}`,
        },
        body: JSON.stringify({
          teamId: "team-other",
          siteId: "site-other",
          userId: "member-other",
        }),
      }),
      env,
      ctx,
    );
    expect(validTest.status).toBe(200);
    const validBody = (await validTest.json()) as {
      ok: boolean;
      data: { message: { userId: string; siteId: string } | null };
    };
    expect(validBody.ok).toBe(true);
    expect(validBody.data.message?.userId).toBe("member-other");
    expect(validBody.data.message?.siteId).toBe("site-other");
  });

  it("enforces team/site ownership in scheduled notification execution before loading site data or delivering messages", async () => {
    const { database, env, trace, now } = await createAuthFixture();

    const insertRule = database.prepare(
      `INSERT INTO notification_rules (
         id, team_id, site_id, name, description, type, enabled,
         schedule_json, condition_json, recipient_json, state_json,
         next_run_at, cooldown_until, created_by_user_id, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    // Previously saved due rule whose site belongs to team-victim instead of team-other.
    insertRule.run(
      "rule-due-mismatched",
      "team-other",
      "site-victim",
      "Legacy mismatched health rule",
      "",
      "health",
      1,
      JSON.stringify({ kind: "interval", everyMinutes: 60 }),
      JSON.stringify({ check: "no_data", hours: 1 }),
      JSON.stringify({ mode: "users", userIds: ["member-other"] }),
      "{}",
      now - 60,
      null,
      "user-other",
      now - 3600,
      now - 3600,
    );

    // Valid due site-scoped rule owned by team-other.
    insertRule.run(
      "rule-due-valid",
      "team-other",
      "site-other",
      "Valid health rule",
      "",
      "health",
      1,
      JSON.stringify({ kind: "interval", everyMinutes: 60 }),
      JSON.stringify({ check: "no_data", hours: 1 }),
      JSON.stringify({ mode: "users", userIds: ["member-other"] }),
      "{}",
      now - 30,
      null,
      "user-other",
      now - 3600,
      now - 3600,
    );

    const logEntries: Array<{
      level: string;
      event: string;
      data?: Record<string, unknown>;
    }> = [];
    const taskContext: ScheduledTaskContext = {
      env,
      runId: "run-scheduled-ownership",
      invocationId: "inv-scheduled-ownership",
      scheduledTime: now * 1000,
      startedAt: Date.now(),
      externalFetch: vi.fn() as unknown as typeof fetch,
      logger: {
        debug: (event, _msg, data) => {
          logEntries.push({ level: "debug", event, data });
          return Promise.resolve();
        },
        info: (event, _msg, data) => {
          logEntries.push({ level: "info", event, data });
          return Promise.resolve();
        },
        warn: (event, _msg, data) => {
          logEntries.push({ level: "warn", event, data });
          return Promise.resolve();
        },
        error: (event, _msg, data) => {
          logEntries.push({ level: "error", event, data });
          return Promise.resolve();
        },
      },
    };

    trace.preparedSql.length = 0;
    trace.bindings.length = 0;

    const outcome = await runNotificationTick(taskContext);

    expect(outcome.status).toBe("success");
    expect(outcome.summary).toMatchObject({
      rulesScanned: 2,
      rulesChecked: 2,
      rulesSkipped: 1,
      rulesTriggered: 1,
      messagesCreated: 1,
    });

    // Mismatched rule was skipped with site_team_mismatch and never queried visits/analytics for site-victim.
    expect(logEntries).toContainEqual(
      expect.objectContaining({
        event: "notification_rule_skipped",
        data: expect.objectContaining({
          ruleId: "rule-due-mismatched",
          reason: "site_team_mismatch",
        }),
      }),
    );
    const victimVisitQueries = trace.preparedSql.filter(
      (sql, index) =>
        sql.includes('"visits"') &&
        trace.bindings[index]?.includes("site-victim"),
    );
    expect(victimVisitQueries).toEqual([]);

    // Only the valid site-scoped rule delivered a message.
    const messages = database
      .prepare(
        "SELECT rule_id, team_id, site_id, user_id FROM notification_messages",
      )
      .all() as Array<{
      rule_id: string;
      team_id: string;
      site_id: string | null;
      user_id: string;
    }>;
    expect(messages).toEqual([
      {
        rule_id: "rule-due-valid",
        team_id: "team-other",
        site_id: "site-other",
        user_id: "member-other",
      },
    ]);

    // Mismatched rule's schedule was still advanced so it does not spin on subsequent ticks.
    const mismatchedRow = database
      .prepare("SELECT next_run_at FROM notification_rules WHERE id = ?")
      .get("rule-due-mismatched") as { next_run_at: number };
    expect(mismatchedRow.next_run_at).toBeGreaterThan(now);
  });

  it("allows authorized disable, repair, or deletion of previously saved mismatched rules without granting site data access", async () => {
    const {
      database,
      env,
      ctx,
      now,
      otherToken,
      memberToken,
      victimToken,
      adminToken,
    } = await createAuthFixture();

    const insertRule = database.prepare(
      `INSERT INTO notification_rules (
         id, team_id, site_id, name, description, type, enabled,
         schedule_json, condition_json, recipient_json, state_json,
         next_run_at, cooldown_until, created_by_user_id, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    insertRule.run(
      "rule-legacy-mismatch",
      "team-other",
      "site-victim",
      "Legacy cross-team rule",
      "",
      "health",
      1,
      JSON.stringify({ kind: "interval", everyMinutes: 60 }),
      JSON.stringify({ check: "no_data", hours: 1 }),
      JSON.stringify({ mode: "users", userIds: ["member-other"] }),
      "{}",
      now + 3600,
      null,
      "user-other",
      now,
      now,
    );
    insertRule.run(
      "rule-legacy-delete",
      "team-other",
      "site-victim",
      "Legacy cross-team rule to delete",
      "",
      "threshold",
      1,
      JSON.stringify({ kind: "interval", everyMinutes: 60 }),
      JSON.stringify({ metric: "visitors", operator: ">", value: 10 }),
      JSON.stringify({ mode: "creator" }),
      "{}",
      now + 3600,
      null,
      "user-other",
      now,
      now,
    );
    insertRule.run(
      "rule-legacy-moved-site",
      "team-other",
      "site-second",
      "Legacy moved-site rule",
      "",
      "threshold",
      1,
      JSON.stringify({ kind: "interval", everyMinutes: 60 }),
      JSON.stringify({ metric: "visitors", operator: ">", value: 10 }),
      JSON.stringify({ mode: "creator" }),
      "{}",
      now + 3600,
      null,
      "user-other",
      now,
      now,
    );

    // Preview and manual run remain blocked even for team managers and system admins.
    for (const token of [otherToken, adminToken]) {
      const previewRes = await apiApp.fetch(
        new Request(
          "https://app.test/api/private/admin/notification-rules/preview",
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              cookie: `if_session=${token}`,
            },
            body: JSON.stringify({ ruleId: "rule-legacy-mismatch" }),
          },
        ),
        env,
        ctx,
      );
      const runRes = await apiApp.fetch(
        new Request(
          "https://app.test/api/private/admin/notification-rules/run",
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              cookie: `if_session=${token}`,
            },
            body: JSON.stringify({ ruleId: "rule-legacy-mismatch" }),
          },
        ),
        env,
        ctx,
      );
      expect(previewRes.status).toBe(403);
      expect(runRes.status).toBe(403);
    }

    // Unauthorized actors (regular team member and victim site owner) cannot disable or delete team-other's rule.
    for (const token of [memberToken, victimToken]) {
      const disableRes = await apiApp.fetch(
        new Request("https://app.test/api/private/admin/notification-rules", {
          method: "PATCH",
          headers: {
            "content-type": "application/json",
            cookie: `if_session=${token}`,
          },
          body: JSON.stringify({
            ruleId: "rule-legacy-mismatch",
            enabled: false,
          }),
        }),
        env,
        ctx,
      );
      const deleteRes = await apiApp.fetch(
        new Request(
          "https://app.test/api/private/admin/notification-rules?id=rule-legacy-delete",
          {
            method: "DELETE",
            headers: { cookie: `if_session=${token}` },
          },
        ),
        env,
        ctx,
      );
      expect(disableRes.status).toBe(403);
      expect(deleteRes.status).toBe(403);
    }

    // In-place non-disable edits on a mismatched rule remain forbidden.
    const renameMismatched = await apiApp.fetch(
      new Request("https://app.test/api/private/admin/notification-rules", {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          cookie: `if_session=${otherToken}`,
        },
        body: JSON.stringify({
          ruleId: "rule-legacy-mismatch",
          name: "Renamed while still mismatched",
        }),
      }),
      env,
      ctx,
    );
    expect(renameMismatched.status).toBe(403);

    // Authorized team manager can disable the mismatched rule via PATCH { enabled: false }.
    const disableMismatched = await apiApp.fetch(
      new Request("https://app.test/api/private/admin/notification-rules", {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          cookie: `if_session=${otherToken}`,
        },
        body: JSON.stringify({
          ruleId: "rule-legacy-mismatch",
          enabled: false,
        }),
      }),
      env,
      ctx,
    );
    expect(disableMismatched.status).toBe(200);
    const disabledBody = (await disableMismatched.json()) as {
      data: NotificationRule;
    };
    expect(disabledBody.data.enabled).toBe(false);
    expect(disabledBody.data.siteId).toBe("site-victim");

    // Re-enabling without fixing siteId remains forbidden.
    const reenableMismatched = await apiApp.fetch(
      new Request("https://app.test/api/private/admin/notification-rules", {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          cookie: `if_session=${otherToken}`,
        },
        body: JSON.stringify({
          ruleId: "rule-legacy-mismatch",
          enabled: true,
        }),
      }),
      env,
      ctx,
    );
    expect(reenableMismatched.status).toBe(403);

    // Authorized team manager can repair the mismatched rule by re-scoping to null or an own-team site.
    const repairToTeamScoped = await apiApp.fetch(
      new Request("https://app.test/api/private/admin/notification-rules", {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          cookie: `if_session=${otherToken}`,
        },
        body: JSON.stringify({
          ruleId: "rule-legacy-mismatch",
          siteId: null,
          type: "test",
          enabled: true,
        }),
      }),
      env,
      ctx,
    );
    expect(repairToTeamScoped.status).toBe(200);
    const repairedBody = (await repairToTeamScoped.json()) as {
      data: NotificationRule;
    };
    expect(repairedBody.data.teamId).toBe("team-other");
    expect(repairedBody.data.siteId).toBeNull();
    expect(repairedBody.data.enabled).toBe(true);

    // Valid team-scoped rule (siteId: null) continues to preview normally.
    const teamScopedPreview = await apiApp.fetch(
      new Request(
        "https://app.test/api/private/admin/notification-rules/preview",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            cookie: `if_session=${otherToken}`,
          },
          body: JSON.stringify({ ruleId: "rule-legacy-mismatch" }),
        },
      ),
      env,
      ctx,
    );
    expect(teamScopedPreview.status).toBe(200);

    // Authorized team manager can delete previously saved mismatched rules.
    for (const ruleId of ["rule-legacy-delete", "rule-legacy-moved-site"]) {
      const deleteRes = await apiApp.fetch(
        new Request(
          `https://app.test/api/private/admin/notification-rules?id=${ruleId}`,
          {
            method: "DELETE",
            headers: { cookie: `if_session=${otherToken}` },
          },
        ),
        env,
        ctx,
      );
      expect(deleteRes.status).toBe(200);
      const deleteBody = (await deleteRes.json()) as {
        data: { id: string; removed: boolean };
      };
      expect(deleteBody.data).toEqual({ id: ruleId, removed: true });
    }

    const remainingLegacy = database
      .prepare(
        "SELECT id FROM notification_rules WHERE id IN ('rule-legacy-delete', 'rule-legacy-moved-site')",
      )
      .all();
    expect(remainingLegacy).toEqual([]);

    // No messages were ever delivered during cleanup attempts.
    const messageCount = database
      .prepare("SELECT COUNT(*) AS count FROM notification_messages")
      .get() as { count: number };
    expect(messageCount.count).toBe(0);
  });
});

describe("notification rule types saved by other versions", () => {
  const insight = JSON.stringify({ check: "insight" });

  it("gives old insight rules their own type and leaves the rest alone", async () => {
    const database = createMigratedDatabase();
    const env = { DB: createSqliteD1Database(database) } as unknown as Env;
    database.exec(
      "INSERT INTO users (id, username, email, password_hash, created_at, updated_at) VALUES ('u', 'u', 'u@example.com', 'x', 1, 1);" +
        "INSERT INTO teams (id, name, slug, owner_user_id, created_at, updated_at) VALUES ('t', 'T', 't', 'u', 1, 1);",
    );
    const add = database.prepare(
      "INSERT INTO notification_rules (id, team_id, name, type, condition_json, state_json, created_at, updated_at) VALUES (?, 't', 'r', ?, ?, ?, 1, 1)",
    );
    add.run("a", "health", insight, '{"insight":{"cursor":3}}');
    add.run("b", "health", '{"check":"no_data"}', "{}");
    add.run("c", "health", "{broken", "{}");
    add.run("d", "insight", insight, "{}");
    add.run("e", "later", "{}", "{}");

    const listed = async () =>
      (await listEnabledInsightRules(env)).map(({ id, type }) => [id, type]);
    const both = [
      ["a", "insight"],
      ["d", "insight"],
    ];
    expect(await listed()).toEqual(both);

    await backfillInsightRuleType(env);
    await backfillInsightRuleType(env);

    expect(
      database
        .prepare(
          "SELECT id, type, state_json, updated_at FROM notification_rules ORDER BY id",
        )
        .all()
        .map((row) => ({ ...row })),
    ).toEqual([
      {
        id: "a",
        type: "insight",
        state_json: '{"insight":{"cursor":3}}',
        updated_at: 1,
      },
      { id: "b", type: "health", state_json: "{}", updated_at: 1 },
      { id: "c", type: "health", state_json: "{}", updated_at: 1 },
      { id: "d", type: "insight", state_json: "{}", updated_at: 1 },
      { id: "e", type: "later", state_json: "{}", updated_at: 1 },
    ]);
    expect(await listed()).toEqual(both);
    database.close();
  });
});

describe("notification rule writes from other versions", () => {
  it("takes the old form of an insight rule and refuses unknown values", async () => {
    const database = createMigratedDatabase();
    const env = { DB: createSqliteD1Database(database) } as unknown as Env;
    database.exec(
      "INSERT INTO users (id, username, email, password_hash, created_at, updated_at) VALUES ('u', 'u', 'u@example.com', 'x', 1, 1);" +
        "INSERT INTO teams (id, name, slug, owner_user_id, created_at, updated_at) VALUES ('t', 'T', 't', 'u', 1, 1);",
    );
    const actor = { user: { id: "u" }, isAdmin: true } as never;
    const input = { teamId: "t", name: "Rule" };

    const saved = await createNotificationRule(env, actor, {
      ...input,
      type: "health",
      condition: {
        check: "insight",
        categories: ["traffic"],
        direction: "both",
        moments: ["new"],
      },
    });
    expect(saved.type).toBe("insight");
    await expect(
      createNotificationRule(env, actor, {
        ...input,
        type: "later" as never,
      }),
    ).rejects.toThrow("Invalid notification rule type");
    await expect(
      createNotificationRule(env, actor, {
        ...input,
        recipient: { mode: "channels" } as never,
      }),
    ).rejects.toThrow("Invalid notification recipient");

    database.exec("UPDATE notification_rules SET type = 'later'");
    const disabled = await updateNotificationRule(env, actor, {
      ruleId: saved.id,
      enabled: false,
    });
    expect(disabled).toMatchObject({ type: "unsupported", enabled: false });
    await expect(
      updateNotificationRule(env, actor, { ruleId: saved.id, condition: {} }),
    ).rejects.toThrow("Invalid notification rule type");
    expect(
      database.prepare("SELECT type FROM notification_rules").get(),
    ).toMatchObject({ type: "later" });
    database.close();
  });
});
