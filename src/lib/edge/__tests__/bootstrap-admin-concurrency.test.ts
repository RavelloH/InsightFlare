import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import { afterEach, describe, expect, it, vi } from "vitest";

import { ensureDefaultTeam, hashPassword } from "@/lib/edge/admin/auth";
import { handleAuthLoginAdmin } from "@/lib/edge/admin/users/handlers";
import type { Env } from "@/lib/edge/types";

vi.mock("@noble/hashes/argon2.js", () => ({
  argon2id: vi.fn(
    (
      password: Uint8Array,
      nonce: Uint8Array,
      options: { dkLen?: number } = {},
    ) => {
      const out = new Uint8Array(options.dkLen ?? 32);
      for (let i = 0; i < out.length; i += 1) {
        const passwordByte =
          password.length > 0 ? password[i % password.length]! : 0;
        const nonceByte = nonce.length > 0 ? nonce[i % nonce.length]! : 0;
        out[i] = (passwordByte + nonceByte + i * 17) & 255;
      }
      return out;
    },
  ),
}));

const SCHEMA_SQL = readFileSync(
  resolve(process.cwd(), "docs/schema.sql"),
  "utf8",
);
const databases = new Set<DatabaseSync>();

function tick(delayMs: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, delayMs));
}

function createDelayedSqliteD1Database(
  database: DatabaseSync,
  delayMs: number,
  onPrepare?: (sql: string) => void,
): D1Database {
  return {
    prepare(sql: string) {
      onPrepare?.(sql);
      const statement = database.prepare(sql);
      let bindings: SQLInputValue[] = [];
      const prepared = {
        bind(...values: SQLInputValue[]) {
          bindings = values;
          return prepared;
        },
        async first<Row>() {
          if (delayMs > 0) await tick(delayMs);
          return (statement.get(...bindings) as Row | undefined) ?? null;
        },
        async all<Row>() {
          if (delayMs > 0) await tick(delayMs);
          return {
            success: true,
            results: statement.all(...bindings) as Row[],
          } as D1Result<Row>;
        },
        async run() {
          if (delayMs > 0) await tick(delayMs);
          if (statement.columns().length) {
            const results = statement.all(...bindings);
            return {
              success: true,
              results,
              meta: { changes: results.length },
            } as D1Result;
          }
          const result = statement.run(...bindings);
          return {
            success: true,
            meta: { changes: Number(result.changes) },
          } as D1Result;
        },
      };
      return prepared as unknown as D1PreparedStatement;
    },
    async batch(statements: D1PreparedStatement[]) {
      const results: D1Result[] = [];
      for (const stmt of statements) {
        results.push(await stmt.run());
      }
      return results;
    },
  } as D1Database;
}

function createFixture(options: { delayMs?: number } = {}) {
  const database = new DatabaseSync(":memory:");
  database.exec("PRAGMA foreign_keys = ON;");
  database.exec(SCHEMA_SQL);
  databases.add(database);

  const preparedSql: string[] = [];
  const env = {
    MAIN_SECRET: "bootstrap-concurrency-test-secret",
    BOOTSTRAP_ADMIN_PASSWORD: "bootstrap-secret-password",
    DB: createDelayedSqliteD1Database(database, options.delayMs ?? 10, (sql) =>
      preparedSql.push(sql),
    ),
  } as Env;

  return { database, env, preparedSql };
}

function loginRequest(body: unknown): Request {
  return new Request("https://edge.test/api/admin/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

afterEach(() => {
  for (const database of databases) {
    database.close();
  }
  databases.clear();
  vi.restoreAllMocks();
});

describe("bootstrap admin concurrency and collision safety", () => {
  it("handles two concurrent first-run logins with HTTP 200 and one admin + one owned team", async () => {
    const { database, env } = createFixture({ delayMs: 12 });

    const [firstResponse, secondResponse] = await Promise.all([
      handleAuthLoginAdmin(
        loginRequest({
          username: "admin",
          password: "bootstrap-secret-password",
        }),
        env,
      ),
      handleAuthLoginAdmin(
        loginRequest({
          username: "admin",
          password: "bootstrap-secret-password",
        }),
        env,
      ),
    ]);

    expect(firstResponse.status).toBe(200);
    expect(secondResponse.status).toBe(200);

    const firstPayload = (await firstResponse.json()) as {
      ok: boolean;
      data: {
        user: { id: string; username: string; systemRole: string };
        teams: Array<{ id: string }>;
      };
    };
    const secondPayload = (await secondResponse.json()) as {
      ok: boolean;
      data: {
        user: { id: string; username: string; systemRole: string };
        teams: Array<{ id: string }>;
      };
    };

    expect(firstPayload.ok).toBe(true);
    expect(secondPayload.ok).toBe(true);
    expect(firstPayload.data.user.id).toBe(secondPayload.data.user.id);
    expect(firstPayload.data.user.username).toBe("admin");
    expect(firstPayload.data.user.systemRole).toBe("admin");
    expect(firstPayload.data.teams).toHaveLength(1);
    expect(secondPayload.data.teams).toHaveLength(1);
    expect(firstPayload.data.teams[0]?.id).toBe(
      secondPayload.data.teams[0]?.id,
    );

    const admins = database
      .prepare(
        "SELECT id, username, email, system_role FROM users WHERE system_role = 'admin'",
      )
      .all() as Array<{
      id: string;
      username: string;
      email: string;
      system_role: string;
    }>;
    expect(admins).toHaveLength(1);
    expect(admins[0]).toMatchObject({
      username: "admin",
      email: "admin@insightflare.local",
      system_role: "admin",
    });

    const teams = database
      .prepare(
        "SELECT id, slug, owner_user_id FROM teams WHERE owner_user_id = ?",
      )
      .all(admins[0]!.id) as Array<{
      id: string;
      slug: string;
      owner_user_id: string;
    }>;
    expect(teams).toHaveLength(1);

    const memberships = database
      .prepare(
        "SELECT team_id, user_id, role FROM team_members WHERE team_id = ?",
      )
      .all(teams[0]!.id) as Array<{
      team_id: string;
      user_id: string;
      role: string;
    }>;
    expect(memberships).toEqual([
      { team_id: teams[0]!.id, user_id: admins[0]!.id, role: "owner" },
    ]);
  });

  it("allows both ops and admin logins when non-admin ops holds admin@insightflare.local with zero admins", async () => {
    const { database, env } = createFixture({ delayMs: 5 });
    const opsHash = await hashPassword("ops-password");

    database
      .prepare(
        "INSERT INTO users (id, username, email, name, password_hash, system_role, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        "ops-user-1",
        "ops",
        "admin@insightflare.local",
        "Operations",
        opsHash,
        "user",
        100,
        100,
      );

    const opsLogin = await handleAuthLoginAdmin(
      loginRequest({
        username: "ops",
        password: "ops-password",
      }),
      env,
    );
    expect(opsLogin.status).toBe(200);
    const opsPayload = (await opsLogin.json()) as {
      ok: boolean;
      data: {
        user: {
          id: string;
          username: string;
          email: string;
          systemRole: string;
        };
      };
    };
    expect(opsPayload.ok).toBe(true);
    expect(opsPayload.data.user).toMatchObject({
      id: "ops-user-1",
      username: "ops",
      email: "admin@insightflare.local",
      systemRole: "user",
    });

    const adminLogin = await handleAuthLoginAdmin(
      loginRequest({
        username: "admin",
        password: "bootstrap-secret-password",
      }),
      env,
    );
    expect(adminLogin.status).toBe(200);
    const adminPayload = (await adminLogin.json()) as {
      ok: boolean;
      data: {
        user: {
          id: string;
          username: string;
          email: string;
          systemRole: string;
        };
        teams: Array<{ id: string }>;
      };
    };
    expect(adminPayload.ok).toBe(true);
    expect(adminPayload.data.user.username).toBe("admin");
    expect(adminPayload.data.user.systemRole).toBe("admin");
    expect(adminPayload.data.user.email).toMatch(
      /^admin\+[a-f0-9]{8}@insightflare\.local$/,
    );
    expect(adminPayload.data.teams).toHaveLength(1);

    const opsRow = database
      .prepare(
        "SELECT id, username, email, name, password_hash, system_role FROM users WHERE id = 'ops-user-1'",
      )
      .get() as Record<string, unknown>;
    expect(opsRow).toEqual({
      id: "ops-user-1",
      username: "ops",
      email: "admin@insightflare.local",
      name: "Operations",
      password_hash: opsHash,
      system_role: "user",
    });
  });

  it("promotes existing admin user without email collision during a split collision", async () => {
    const { database, env } = createFixture({ delayMs: 5 });
    const oldAdminHash = await hashPassword("old-admin-password");
    const opsHash = await hashPassword("ops-password");

    database
      .prepare(
        "INSERT INTO users (id, username, email, name, password_hash, system_role, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        "demoted-admin",
        "admin",
        "admin-legacy@example.test",
        "Legacy Admin",
        oldAdminHash,
        "user",
        100,
        100,
      );
    database
      .prepare(
        "INSERT INTO users (id, username, email, name, password_hash, system_role, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        "ops-user-2",
        "ops",
        "admin@insightflare.local",
        "Operations",
        opsHash,
        "user",
        110,
        110,
      );

    const adminLogin = await handleAuthLoginAdmin(
      loginRequest({
        username: "admin",
        password: "bootstrap-secret-password",
      }),
      env,
    );
    expect(adminLogin.status).toBe(200);
    const adminPayload = (await adminLogin.json()) as {
      ok: boolean;
      data: {
        user: {
          id: string;
          username: string;
          email: string;
          systemRole: string;
        };
      };
    };
    expect(adminPayload.ok).toBe(true);
    expect(adminPayload.data.user).toMatchObject({
      id: "demoted-admin",
      username: "admin",
      email: "admin-legacy@example.test",
      systemRole: "admin",
    });

    const opsRow = database
      .prepare(
        "SELECT id, username, email, password_hash, system_role FROM users WHERE id = 'ops-user-2'",
      )
      .get() as Record<string, unknown>;
    expect(opsRow).toEqual({
      id: "ops-user-2",
      username: "ops",
      email: "admin@insightflare.local",
      password_hash: opsHash,
      system_role: "user",
    });
  });

  it("returns HTTP 400 before running bootstrap for malformed payloads and HTTP 500 on genuine DB errors", async () => {
    const { database, env, preparedSql } = createFixture({ delayMs: 0 });

    const invalidJson = await handleAuthLoginAdmin(
      loginRequest("not-valid-json"),
      env,
    );
    expect(invalidJson.status).toBe(400);

    const shortIdentifier = await handleAuthLoginAdmin(
      loginRequest({ username: "ab", password: "secret" }),
      env,
    );
    expect(shortIdentifier.status).toBe(400);

    const missingPassword = await handleAuthLoginAdmin(
      loginRequest({ username: "admin", password: "" }),
      env,
    );
    expect(missingPassword.status).toBe(400);

    expect(preparedSql).toHaveLength(0);
    const userCount = database
      .prepare("SELECT COUNT(*) AS count FROM users")
      .get() as { count: number };
    expect(userCount.count).toBe(0);

    const brokenEnv = {
      MAIN_SECRET: "bootstrap-concurrency-test-secret",
      BOOTSTRAP_ADMIN_PASSWORD: "bootstrap-secret-password",
      DB: {
        prepare: () => {
          throw new Error("database unavailable");
        },
        batch: vi.fn(),
      } as unknown as D1Database,
    } as Env;

    const dbFailure = await handleAuthLoginAdmin(
      loginRequest({
        username: "admin",
        password: "bootstrap-secret-password",
      }),
      brokenEnv,
    );
    expect(dbFailure.status).toBe(500);
    await expect(dbFailure.json()).resolves.toMatchObject({
      ok: false,
      error: "bootstrap_admin_failed",
    });
  });

  it("converges on one owned team when concurrent ensureDefaultTeam calls collide on teams.slug", async () => {
    const { database, env } = createFixture({ delayMs: 12 });
    const adminHash = await hashPassword("bootstrap-secret-password");
    database
      .prepare(
        "INSERT INTO users (id, username, email, name, password_hash, system_role, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        "admin-race-1",
        "admin",
        "admin@insightflare.local",
        "Administrator",
        adminHash,
        "admin",
        100,
        100,
      );

    const user = {
      id: "admin-race-1",
      username: "admin",
      email: "admin@insightflare.local",
      name: "Administrator",
      password_hash: adminHash,
      system_role: "admin",
      preferences_json: "{}",
      created_at: 100,
      updated_at: 100,
    };

    await Promise.all([
      ensureDefaultTeam(env, user),
      ensureDefaultTeam(env, user),
    ]);

    const teams = database
      .prepare(
        "SELECT id, slug, owner_user_id FROM teams WHERE owner_user_id = ?",
      )
      .all("admin-race-1") as Array<{
      id: string;
      slug: string;
      owner_user_id: string;
    }>;
    expect(teams).toHaveLength(1);
    expect(teams[0]?.slug).toBe("admin-team");

    const memberships = database
      .prepare(
        "SELECT team_id, user_id, role FROM team_members WHERE team_id = ?",
      )
      .all(teams[0]!.id) as Array<{
      team_id: string;
      user_id: string;
      role: string;
    }>;
    expect(memberships).toEqual([
      { team_id: teams[0]!.id, user_id: "admin-race-1", role: "owner" },
    ]);
  });
});
