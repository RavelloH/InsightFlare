import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it, vi } from "vitest";

import { runDatabaseMaintenance } from "@/lib/edge/scheduled-tasks/database-maintenance";
import { readConfig } from "@/lib/edge/system-config";
import { cleanupOAuth } from "@/lib/oauth/maintenance";
import { DEFAULT_RETENTION_CONFIG } from "@/lib/retention";

vi.mock("@/lib/edge/system-config", () => ({
  readConfig: vi.fn(),
  upsertConfig: vi.fn(),
}));

class FakeD1Database {
  readonly db = new DatabaseSync(":memory:");

  prepare(sql: string) {
    return {
      bind: (...bindings: Array<string | number | null>) => ({
        run: async () => ({
          meta: {
            changes: Number(this.db.prepare(sql).run(...bindings).changes),
          },
        }),
      }),
      run: async () => ({
        meta: { changes: Number(this.db.prepare(sql).run().changes) },
      }),
    };
  }

  close() {
    this.db.close();
  }
}

function context(d1: FakeD1Database, prune?: (days: number) => unknown) {
  const logger = {
    debug: async () => undefined,
    info: async () => undefined,
    warn: async () => undefined,
    error: async () => undefined,
  };
  return {
    env: {
      DB: d1 as unknown as D1Database,
      ...(prune
        ? { AI_LEDGER_DO: { idFromName: String, get: () => ({ prune }) } }
        : {}),
    },
    retention: DEFAULT_RETENTION_CONFIG,
    runId: "maintenance-run",
    invocationId: "maintenance-invocation",
    scheduledTime: Date.now(),
    startedAt: Date.now(),
    logger,
    externalFetch: fetch,
  } as never;
}

describe("database maintenance", () => {
  it("deletes expired records in batches and preserves null/future records", async () => {
    const d1 = new FakeD1Database();
    d1.db.exec(`
      CREATE TABLE users(id TEXT PRIMARY KEY);
CREATE TABLE team_members(team_id TEXT,user_id TEXT, PRIMARY KEY(team_id,user_id));
CREATE TABLE sites(id TEXT PRIMARY KEY);
CREATE TABLE scheduled_task_run_logs (id TEXT PRIMARY KEY, expires_at INTEGER);
      CREATE TABLE scheduled_task_runs (
        id TEXT PRIMARY KEY,
        expires_at INTEGER,
        status TEXT NOT NULL,
        started_at_ms INTEGER NOT NULL,
        finished_at_ms INTEGER,
        duration_ms INTEGER,
        error_name TEXT,
        error_message TEXT
      );
      CREATE TABLE notification_messages (id TEXT PRIMARY KEY, expires_at INTEGER);
      CREATE TABLE notification_deliveries (id TEXT PRIMARY KEY, expires_at INTEGER);
      CREATE TABLE notification_account_emails (id TEXT PRIMARY KEY, expires_at INTEGER);
      CREATE TABLE account_action_tokens (id TEXT PRIMARY KEY, expires_at INTEGER);
    `);
    d1.db.exec(readFileSync("migrations/0053_oauth.sql", "utf8"));
    d1.db.exec(
      readFileSync("migrations/0054_oauth_login_requests.sql", "utf8"),
    );
    d1.db.exec("INSERT INTO oauth_limits VALUES ('expired',1,0)");
    const now = Math.floor(Date.now() / 1000);
    for (let index = 0; index < 105; index += 1) {
      d1.db
        .prepare(
          "INSERT INTO scheduled_task_run_logs (id, expires_at) VALUES (?, ?)",
        )
        .run(`expired-log-${index}`, now - 1);
    }
    d1.db
      .prepare(
        "INSERT INTO scheduled_task_run_logs (id, expires_at) VALUES (?, ?)",
      )
      .run("future-log", now + 100);
    d1.db
      .prepare(
        "INSERT INTO scheduled_task_run_logs (id, expires_at) VALUES (?, NULL)",
      )
      .run("null-log");
    d1.db
      .prepare(
        "INSERT INTO scheduled_task_runs (id, expires_at, status, started_at_ms) VALUES (?, ?, ?, ?)",
      )
      .run("stale-run", now + 100, "running", Date.now() - 7 * 60 * 60 * 1000);
    d1.db
      .prepare(
        "INSERT INTO notification_messages (id, expires_at) VALUES (?, ?)",
      )
      .run("expired-notification", now - 1);

    const result = await runDatabaseMaintenance(context(d1));

    expect(result).toMatchObject({
      status: "success",
      summary: {
        logsDeleted: 105,
        runsDeleted: 0,
        notificationsDeleted: 1,
        deliveriesDeleted: 0,
        accountEmailsDeleted: 0,
        accountActionTokensDeleted: 0,
        oauthDeleted: 1,
        staleRunsMarkedFailed: 1,
      },
    });
    expect(
      d1.db
        .prepare("SELECT COUNT(*) AS count FROM scheduled_task_run_logs")
        .get(),
    ).toEqual({
      count: 2,
    });
    expect(
      d1.db
        .prepare(
          "SELECT status, error_name AS errorName FROM scheduled_task_runs WHERE id = ?",
        )
        .get("stale-run"),
    ).toMatchObject({ status: "failed", errorName: "StaleRun" });
    expect(
      d1.db
        .prepare("SELECT COUNT(*) AS count FROM notification_messages")
        .get(),
    ).toEqual({ count: 0 });

    expect(result.summary).not.toHaveProperty("aiUsageDaysDeleted");
    const prune = vi.fn().mockResolvedValue(3);
    // The defaults must not delete what a longer retention keeps.
    vi.mocked(readConfig).mockRejectedValueOnce(new Error("offline"));
    const skipped = await runDatabaseMaintenance(context(d1, prune));
    expect(skipped.status).toBe("success");
    expect(prune).not.toHaveBeenCalled();
    vi.mocked(readConfig).mockResolvedValue({ aiUsageDays: 7 });
    expect(await runDatabaseMaintenance(context(d1, prune))).toMatchObject({
      status: "success",
      summary: { aiUsageDaysDeleted: 3 },
    });
    expect(prune).toHaveBeenCalledWith(7);
    // An unreachable ledger does not fail the database maintenance.
    prune.mockRejectedValue(new Error("offline"));
    const failed = await runDatabaseMaintenance(context(d1, prune));
    expect(failed.status).toBe("success");
    expect(failed.summary).not.toHaveProperty("aiUsageDaysDeleted");
    d1.close();
  });

  it("deletes old insights with their course, but not the open ones", async () => {
    const d1 = new FakeD1Database();
    d1.db.exec(readFileSync("docs/schema.sql", "utf8"));
    d1.db.exec(`
      INSERT INTO users (id, email) VALUES ('u', 'u@example.test');
      INSERT INTO teams (id, name, slug, owner_user_id)
        VALUES ('t', 'T', 't', 'u');
      INSERT INTO sites (id, team_id, name, domain)
        VALUES ('s', 't', 'S', 's.example');
    `);
    const today = Math.floor(Date.now() / 86_400_000);
    const insight = d1.db.prepare(`INSERT INTO site_insights (id, site_id,
      family, direction, status, start_day, last_day, time_zone, data_json,
      created_at, updated_at)
      VALUES (?, 's', 'traffic', 'up', ?, 1, ?, 'UTC', '{}', 1, 1)`);
    insight.run("open", "open", today - 140);
    insight.run("kept", "recovered", today - 99);
    for (let index = 0; index < 101; index += 1) {
      insight.run(`old-${index}`, "level", today - 101);
      d1.db
        .prepare(
          `INSERT INTO site_insight_changes (insight_id, site_id, kind,
          day, notifiable, created_at) VALUES (?, 's', 'new', 1, 0, 1)`,
        )
        .run(`old-${index}`);
    }
    // Fewer days than the analysis needs.
    vi.mocked(readConfig).mockResolvedValue({ insightDays: 30 });
    const left = () =>
      Number(d1.db.prepare("SELECT COUNT(*) AS n FROM site_insights").get()!.n);
    // Stopped only after the last batch.
    expect(
      await runDatabaseMaintenance({
        ...(context(d1) as object),
        shouldStop: () => (left() === 2 ? "time_limit" : null),
      } as never),
    ).toMatchObject({
      status: "success",
      stopped: "time_limit",
      summary: { insightsDeleted: 101 },
    });
    expect(
      d1.db.prepare("SELECT id FROM site_insights ORDER BY id").all(),
    ).toEqual([{ id: "kept" }, { id: "open" }]);
    expect(
      d1.db.prepare("SELECT COUNT(*) AS n FROM site_insight_changes").get(),
    ).toEqual({ n: 0 });
    d1.close();
  });

  it("stops between batches without starting the later steps", async () => {
    const d1 = new FakeD1Database();
    d1.db.exec(`
      CREATE TABLE scheduled_task_run_logs (id TEXT PRIMARY KEY, expires_at INTEGER);
      CREATE TABLE scheduled_task_runs (id TEXT PRIMARY KEY, expires_at INTEGER);
      CREATE TABLE notification_messages (id TEXT PRIMARY KEY, expires_at INTEGER);
      CREATE TABLE notification_deliveries (id TEXT PRIMARY KEY, expires_at INTEGER);
      CREATE TABLE notification_account_emails (id TEXT PRIMARY KEY, expires_at INTEGER);
      CREATE TABLE account_action_tokens (id TEXT PRIMARY KEY, expires_at INTEGER);
    `);
    for (let index = 0; index < 105; index += 1)
      d1.db
        .prepare("INSERT INTO scheduled_task_run_logs VALUES (?, 1)")
        .run(`log-${index}`);
    const shouldStop = vi
      .fn()
      .mockReturnValueOnce(null)
      .mockReturnValue("requested");
    const result = await runDatabaseMaintenance(
      Object.assign(context(d1), { shouldStop }),
    );
    expect(result).toEqual({
      status: "success",
      summary: {
        logsDeleted: 100,
        runsDeleted: 0,
        notificationsDeleted: 0,
        deliveriesDeleted: 0,
        accountEmailsDeleted: 0,
        accountActionTokensDeleted: 0,
      },
      stopped: "requested",
    });
    d1.close();
  });

  it("deletes expired account_action_tokens in batches and preserves active invites", async () => {
    const d1 = new FakeD1Database();
    d1.db.exec(`
      CREATE TABLE users(id TEXT PRIMARY KEY);
      CREATE TABLE team_members(team_id TEXT, user_id TEXT, PRIMARY KEY(team_id, user_id));
      CREATE TABLE sites(id TEXT PRIMARY KEY);
      CREATE TABLE scheduled_task_run_logs (id TEXT PRIMARY KEY, expires_at INTEGER);
      CREATE TABLE scheduled_task_runs (
        id TEXT PRIMARY KEY,
        expires_at INTEGER,
        status TEXT NOT NULL,
        started_at_ms INTEGER NOT NULL,
        finished_at_ms INTEGER,
        duration_ms INTEGER,
        error_name TEXT,
        error_message TEXT
      );
      CREATE TABLE notification_messages (id TEXT PRIMARY KEY, expires_at INTEGER);
      CREATE TABLE notification_deliveries (id TEXT PRIMARY KEY, expires_at INTEGER);
      CREATE TABLE notification_account_emails (id TEXT PRIMARY KEY, expires_at INTEGER);
      CREATE TABLE account_action_tokens (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        email TEXT,
        expires_at INTEGER NOT NULL
      );
    `);
    d1.db.exec(readFileSync("migrations/0053_oauth.sql", "utf8"));
    d1.db.exec(
      readFileSync("migrations/0054_oauth_login_requests.sql", "utf8"),
    );

    const now = Math.floor(Date.now() / 1000);
    const insertToken = d1.db.prepare(
      "INSERT INTO account_action_tokens (id, type, email, expires_at) VALUES (?, 'team_invite', ?, ?)",
    );
    for (let index = 0; index < 105; index += 1) {
      insertToken.run(
        `expired-invite-${index}`,
        `expired-${index}@example.test`,
        now - 1,
      );
    }
    insertToken.run("active-invite", "active@example.test", now + 3600);

    const result = await runDatabaseMaintenance(context(d1));

    expect(result).toMatchObject({
      status: "success",
      summary: {
        accountActionTokensDeleted: 105,
      },
    });
    expect(
      d1.db
        .prepare("SELECT id, email FROM account_action_tokens ORDER BY id")
        .all(),
    ).toEqual([{ id: "active-invite", email: "active@example.test" }]);
    d1.close();
  });

  it("does not start another OAuth batch after a stop", async () => {
    const run = vi.fn(async () => ({ meta: { changes: 250 } }));
    const shouldStop = vi.fn().mockReturnValueOnce(null).mockReturnValue(true);
    expect(await cleanupOAuth({ run } as never, undefined, shouldStop)).toBe(
      250,
    );
    expect(run).toHaveBeenCalledOnce();
  });
});
