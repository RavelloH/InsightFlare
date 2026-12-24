import type { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createMigratedDatabase } from "@/../scripts/schema/database";
import { explainQueryPlan } from "@/lib/db/__tests__/query-plan";
import {
  createSqliteD1Database,
  type SqliteD1Trace,
} from "@/lib/db/__tests__/sqlite-d1";
import {
  type AccountActionTokenType,
  hashAccountActionToken,
} from "@/lib/edge/auth/account-action-tokens";
import { handlePublicAccountLinks } from "@/lib/edge/auth/public-account-links";
import type { Env } from "@/lib/edge/types";
import { publicAccountLinkRoutes } from "@/lib/hono/routes/public/account-links";

const requireSessionMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/edge/auth/session-auth", () => ({
  requireSession: requireSessionMock,
}));
vi.mock("@noble/hashes/argon2.js", () => ({
  argon2id: vi.fn(
    (password: Uint8Array, _nonce: Uint8Array, options: { dkLen: number }) =>
      new Uint8Array(options.dkLen).fill(password[0] ?? 0),
  ),
}));

const FIXED_TIME = 1_800_000_000;
const EXPIRES_AT = 2_000_000_000;
const databases = new Set<DatabaseSync>();
const TOKEN = "typed-dal-invite-token";
const ADMIN_ID = "00000000-0000-4000-8000-000000000201";
const USER_ID = "00000000-0000-4000-8000-000000000202";
const CREATED_USER_ID = "00000000-0000-4000-8000-000000000203";

interface Fixture {
  database: DatabaseSync;
  env: Env;
  trace: SqliteD1Trace;
}

function createFixture(options: { includeUser?: boolean } = {}): Fixture {
  const database = createMigratedDatabase();
  database.function("unixepoch", () => FIXED_TIME);
  databases.add(database);
  const insertUser = database.prepare(
    "INSERT INTO users (id,email,name,username,system_role,preferences_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)",
  );
  insertUser.run(
    ADMIN_ID,
    "admin@example.test",
    "Administrator",
    "admin",
    "admin",
    JSON.stringify({ timeZone: "UTC" }),
    10,
    10,
  );
  if (options.includeUser !== false) {
    insertUser.run(
      USER_ID,
      "invitee@example.test",
      "Invitee",
      "invitee",
      "user",
      JSON.stringify({ timeZone: "UTC" }),
      20,
      20,
    );
  }
  database
    .prepare(
      "INSERT INTO teams (id,name,slug,owner_user_id,created_at,updated_at) VALUES (?,?,?,?,?,?)",
    )
    .run("team-1", "Invite Team", "invite-team", ADMIN_ID, 30, 30);
  database
    .prepare("INSERT INTO sites (id,team_id,name,domain) VALUES (?,?,?,?)")
    .run("site-1", "team-1", "Invite Site", "invite.example.test");
  const trace: SqliteD1Trace = {
    preparedSql: [],
    bindings: [],
    batchStatements: [],
  };
  return {
    database,
    env: {
      MAIN_SECRET: "public-account-links-dal-test-secret",
      DB: createSqliteD1Database(database, trace),
    } as Env,
    trace,
  };
}

async function insertToken(
  fixture: Fixture,
  input: {
    id: string;
    type: AccountActionTokenType;
    teamId?: string | null;
    userId?: string | null;
    email?: string | null;
    payload?: Record<string, unknown>;
  },
) {
  const tokenHash = await hashAccountActionToken(fixture.env, TOKEN);
  fixture.database
    .prepare(
      "INSERT INTO account_action_tokens (id,type,token_hash,team_id,user_id,email,payload_json,created_by_user_id,created_at,expires_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
    )
    .run(
      input.id,
      input.type,
      tokenHash,
      input.teamId ?? null,
      input.userId ?? null,
      input.email ?? null,
      JSON.stringify(input.payload ?? {}),
      ADMIN_ID,
      100,
      EXPIRES_AT,
    );
}

function inviteRequest(
  body: Record<string, unknown>,
  action: "inspect" | "complete" = "complete",
) {
  const path = `/api/public/account-links/${action}`;
  return new Request(`https://app.test${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function tableForStatement(sql: string): string {
  const match =
    /^(?:SELECT[\s\S]*?\bFROM|INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+["`']?([a-z_]+)/i.exec(
      sql,
    );
  return match?.[1]?.toLowerCase() ?? "unknown";
}

function expectIndexSearch(plan: readonly string[], indexName: string) {
  expect(
    plan.some(
      (detail) => detail.includes("SEARCH") && detail.includes(indexName),
    ),
    plan.join("\n"),
  ).toBe(true);
}

function memberships(database: DatabaseSync) {
  return database
    .prepare(
      "SELECT team_id,user_id,role,site_ids_json,joined_at FROM team_members WHERE team_id=? ORDER BY user_id",
    )
    .all("team-1");
}

function users(database: DatabaseSync) {
  return database
    .prepare(
      "SELECT id,username,email,name,system_role,preferences_json,created_at,updated_at FROM users ORDER BY id",
    )
    .all();
}

function legacyAcceptInvite(database: DatabaseSync, tokenId: string) {
  database
    .prepare(
      "INSERT INTO team_members (team_id,user_id,role,site_ids_json,joined_at) VALUES (?,?,?,?,unixepoch()) ON CONFLICT(team_id,user_id) DO UPDATE SET role=excluded.role, site_ids_json=excluded.site_ids_json",
    )
    .run("team-1", USER_ID, "member", '["site-1"]');
  database
    .prepare(
      "UPDATE account_action_tokens SET used_at = COALESCE(used_at, unixepoch()), used_by_user_id = COALESCE(used_by_user_id, ?) WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL",
    )
    .run(USER_ID, tokenId);
}

function legacyRegisterInvite(database: DatabaseSync, tokenId: string) {
  database.exec("BEGIN");
  try {
    database
      .prepare(
        "INSERT INTO users (id,username,email,name,password_hash,system_role,created_at,updated_at) VALUES (?,?,?,?,?,'user',unixepoch(),unixepoch())",
      )
      .run(
        CREATED_USER_ID,
        "new-user",
        "new@example.test",
        "New User",
        "legacy-password-hash",
      );
    database
      .prepare(
        "INSERT INTO team_members (team_id,user_id,role,site_ids_json,joined_at) VALUES (?,?,?,?,unixepoch())",
      )
      .run("team-1", CREATED_USER_ID, "member", '["site-1"]');
    database
      .prepare(
        "UPDATE account_action_tokens SET used_at = COALESCE(used_at, unixepoch()), used_by_user_id = COALESCE(used_by_user_id, ?) WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL",
      )
      .run(CREATED_USER_ID, tokenId);
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}

function legacyPasswordReset(database: DatabaseSync, tokenId: string) {
  database
    .prepare(
      "UPDATE users SET password_hash=?,updated_at=unixepoch() WHERE id=?",
    )
    .run("legacy-password-hash", USER_ID);
  database
    .prepare(
      "UPDATE account_action_tokens SET used_at = COALESCE(used_at, unixepoch()), used_by_user_id = COALESCE(used_by_user_id, ?) WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL",
    )
    .run(USER_ID, tokenId);
}

function mockUuid(id: string) {
  vi.spyOn(crypto, "randomUUID").mockReturnValue(
    id as ReturnType<typeof crypto.randomUUID>,
  );
}

beforeEach(() => {
  requireSessionMock.mockReset();
  requireSessionMock.mockResolvedValue(null);
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const database of databases) database.close();
  databases.clear();
});

describe("public account links Typed DAL differential checks", () => {
  it("matches existing-user invite upsert and token-use sequence", async () => {
    const typed = createFixture();
    const legacy = createFixture();
    for (const fixture of [typed, legacy]) {
      fixture.database
        .prepare(
          "INSERT INTO team_members (team_id,user_id,role,site_ids_json) VALUES (?,?,?,?)",
        )
        .run("team-1", USER_ID, "admin", "[]");
      await insertToken(fixture, {
        id: "invite-1",
        type: "team_invite",
        teamId: "team-1",
        email: "invitee@example.test",
        payload: { teamRole: "member", siteIds: ["site-1"] },
      });
    }
    requireSessionMock.mockResolvedValue({ userId: USER_ID });

    const response = await handlePublicAccountLinks(
      inviteRequest({ token: TOKEN }),
      typed.env,
      new URL("https://app.test/api/public/account-links/complete"),
    );
    legacyAcceptInvite(legacy.database, "invite-1");
    const body = (await response.json()) as {
      data: { type: string; team: { id: string; name: string; slug: string } };
    };

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(body).toMatchObject({
      ok: true,
      data: {
        type: "team_invite",
        team: { id: "team-1", name: "Invite Team", slug: "invite-team" },
      },
    });
    expect(memberships(typed.database)).toEqual(memberships(legacy.database));
    expect(
      typed.database
        .prepare(
          "SELECT used_at,used_by_user_id FROM account_action_tokens WHERE id=?",
        )
        .get("invite-1"),
    ).toEqual(
      legacy.database
        .prepare(
          "SELECT used_at,used_by_user_id FROM account_action_tokens WHERE id=?",
        )
        .get("invite-1"),
    );
    expect(typed.trace.batchStatements).toHaveLength(1);
    const batch = typed.trace.batchStatements?.[0] ?? [];
    expect(batch.map(tableForStatement)).toEqual([
      "account_action_tokens",
      "team_members",
      "account_action_tokens",
    ]);
    expect(batch[0]).toMatch(/expires_at["`]?\s*>\s*unixepoch\(\)/i);
    expect(batch[1]).not.toMatch(/>\s*unixepoch\(\)/i);
    expect(batch[2]).not.toMatch(/>\s*unixepoch\(\)/i);
    expect(typed.trace.preparedSql).toHaveLength(7);
    expect(typed.trace.preparedSql.map(tableForStatement)).toEqual([
      "account_action_tokens",
      "teams",
      "users",
      "account_action_tokens",
      "team_members",
      "account_action_tokens",
      "teams",
    ]);
    expectIndexSearch(
      explainQueryPlan(typed.database, {
        sql: typed.trace.preparedSql[1]!,
        bindings: typed.trace.bindings[1]!,
      }),
      "sqlite_autoindex_teams_1",
    );
  });

  it("matches new-user invite registration inside a single four-statement batch", async () => {
    const typed = createFixture({ includeUser: false });
    const legacy = createFixture({ includeUser: false });
    for (const fixture of [typed, legacy]) {
      await insertToken(fixture, {
        id: "invite-register",
        type: "team_invite",
        teamId: "team-1",
        payload: {
          teamRole: "member",
          siteIds: ["site-1"],
          allowRegistration: true,
        },
      });
    }
    mockUuid(CREATED_USER_ID);

    const response = await handlePublicAccountLinks(
      inviteRequest({
        token: TOKEN,
        username: "new-user",
        email: "new@example.test",
        name: "New User",
        password: "long-enough-password",
      }),
      typed.env,
      new URL("https://app.test/api/public/account-links/complete"),
    );
    legacyRegisterInvite(legacy.database, "invite-register");
    const body = (await response.json()) as {
      data: { registered: boolean; user: { id: string } };
    };

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(body).toMatchObject({
      ok: true,
      data: { registered: true, user: { id: CREATED_USER_ID } },
    });
    expect(typed.trace.batchStatements).toHaveLength(1);
    const batch = typed.trace.batchStatements?.[0] ?? [];
    expect(batch).toHaveLength(4);
    expect(batch.map(tableForStatement)).toEqual([
      "account_action_tokens",
      "users",
      "team_members",
      "account_action_tokens",
    ]);
    const claimSql = batch[0] ?? "";
    expect(tableForStatement(claimSql)).toBe("account_action_tokens");
    expect(claimSql).toMatch(/used_at["`]?\s+IS\s+NULL/i);
    expect(claimSql).toMatch(/revoked_at["`]?\s+IS\s+NULL/i);
    expect(claimSql).toMatch(/expires_at["`]?\s*>\s*unixepoch\(\)/i);
    expect(batch[1]).not.toMatch(/>\s*unixepoch\(\)/i);
    expect(batch[2]).not.toMatch(/>\s*unixepoch\(\)/i);
    expect(batch[3]).not.toMatch(/>\s*unixepoch\(\)/i);
    expect(typed.trace.preparedSql).toHaveLength(9);
    expect(users(typed.database)).toEqual(users(legacy.database));
    expect(memberships(typed.database)).toEqual(memberships(legacy.database));
    expect(
      typed.database
        .prepare(
          "SELECT used_at,used_by_user_id FROM account_action_tokens WHERE id=?",
        )
        .get("invite-register"),
    ).toEqual(
      legacy.database
        .prepare(
          "SELECT used_at,used_by_user_id FROM account_action_tokens WHERE id=?",
        )
        .get("invite-register"),
    );
  });

  it("matches password reset inside a single three-statement batch", async () => {
    const typed = createFixture();
    const legacy = createFixture();
    for (const fixture of [typed, legacy]) {
      await insertToken(fixture, {
        id: "reset-1",
        type: "password_reset",
        userId: USER_ID,
      });
    }

    const response = await handlePublicAccountLinks(
      inviteRequest({ token: TOKEN, password: "new-long-password" }),
      typed.env,
      new URL("https://app.test/api/public/account-links/complete"),
    );
    legacyPasswordReset(legacy.database, "reset-1");
    const body = (await response.json()) as { data: { reset: boolean } };

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(body).toMatchObject({ ok: true, data: { reset: true } });
    expect(typed.trace.batchStatements).toHaveLength(1);
    const batch = typed.trace.batchStatements?.[0] ?? [];
    expect(batch.map(tableForStatement)).toEqual([
      "account_action_tokens",
      "users",
      "account_action_tokens",
    ]);
    expect(batch[0]).toMatch(/expires_at["`]?\s*>\s*unixepoch\(\)/i);
    expect(batch[1]).not.toMatch(/>\s*unixepoch\(\)/i);
    expect(batch[2]).not.toMatch(/>\s*unixepoch\(\)/i);
    expect(typed.trace.preparedSql).toHaveLength(4);
    expect(typed.trace.preparedSql.map(tableForStatement)).toEqual([
      "account_action_tokens",
      "account_action_tokens",
      "users",
      "account_action_tokens",
    ]);
    expect(
      typed.database
        .prepare("SELECT updated_at FROM users WHERE id=?")
        .get(USER_ID),
    ).toEqual(
      legacy.database
        .prepare("SELECT updated_at FROM users WHERE id=?")
        .get(USER_ID),
    );
    const passwordHash = typed.database
      .prepare("SELECT password_hash FROM users WHERE id=?")
      .get(USER_ID) as { password_hash: string };
    expect(passwordHash.password_hash).toMatch(/^argon2id\$/);
    expect(
      typed.database
        .prepare(
          "SELECT used_at,used_by_user_id FROM account_action_tokens WHERE id=?",
        )
        .get("reset-1"),
    ).toEqual(
      legacy.database
        .prepare(
          "SELECT used_at,used_by_user_id FROM account_action_tokens WHERE id=?",
        )
        .get("reset-1"),
    );
  });
});

function createAsyncSqliteD1Database(
  database: DatabaseSync,
  hooks?: {
    beforeOperation?: (sql: string) => Promise<void> | void;
    afterOperation?: (sql: string) => Promise<void> | void;
    beforeBatchStatement?: (sql: string, index: number) => Promise<void> | void;
  },
): D1Database {
  const base = createSqliteD1Database(database);
  const statementSql = new WeakMap<object, string>();
  const yieldTick = () =>
    new Promise<void>((resolve) => setTimeout(resolve, 0));

  return {
    prepare(sql: string) {
      const inner = base.prepare(sql);
      const wrapped = {
        bind(...values: unknown[]) {
          inner.bind(...values);
          return wrapped;
        },
        async first<Row>() {
          await yieldTick();
          await hooks?.beforeOperation?.(sql);
          const result = await inner.first<Row>();
          await hooks?.afterOperation?.(sql);
          await yieldTick();
          return result;
        },
        async all<Row>() {
          await yieldTick();
          await hooks?.beforeOperation?.(sql);
          const result = await inner.all<Row>();
          await hooks?.afterOperation?.(sql);
          await yieldTick();
          return result;
        },
        async run() {
          await yieldTick();
          await hooks?.beforeOperation?.(sql);
          const result = await inner.run();
          await hooks?.afterOperation?.(sql);
          await yieldTick();
          return result;
        },
        _inner: inner,
      };
      statementSql.set(wrapped, sql);
      return wrapped as unknown as D1PreparedStatement;
    },
    async batch(statements: D1PreparedStatement[]) {
      await yieldTick();
      const rawStatements = statements.map(
        (stmt) =>
          (stmt as unknown as { _inner?: D1PreparedStatement })._inner ?? stmt,
      );
      const statementSqls = statements.map(
        (stmt) => statementSql.get(stmt) ?? "",
      );
      const batchSql = statementSqls.join("; ");
      await hooks?.beforeOperation?.(batchSql);
      const guardedStatements = rawStatements.map((raw, index) => {
        if (!hooks?.beforeBatchStatement) return raw;
        return {
          ...raw,
          async run() {
            await hooks.beforeBatchStatement?.(
              statementSqls[index] ?? "",
              index,
            );
            return raw.run();
          },
        } as unknown as D1PreparedStatement;
      });
      const result = await base.batch(guardedStatements);
      await hooks?.afterOperation?.(batchSql);
      await yieldTick();
      return result;
    },
  } as D1Database;
}

describe("public account links atomic claim concurrency regression tests", () => {
  it("allows only one concurrent open-email invite registration to succeed", async () => {
    const fixture = createFixture({ includeUser: false });
    const asyncEnv: Env = {
      ...fixture.env,
      DB: createAsyncSqliteD1Database(fixture.database),
    };
    await insertToken(fixture, {
      id: "invite-open-race",
      type: "team_invite",
      teamId: "team-1",
      email: null,
      payload: { teamRole: "admin", allowRegistration: true },
    });

    const makeReq = (username: string, email: string) =>
      new Request("https://app.test/complete", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          token: TOKEN,
          username,
          email,
          name: username,
          password: "long-enough-password",
        }),
      });

    const [resA, resB] = await Promise.all([
      publicAccountLinkRoutes.fetch(
        makeReq("user_a", "a@example.test"),
        asyncEnv,
      ),
      publicAccountLinkRoutes.fetch(
        makeReq("user_b", "b@example.test"),
        asyncEnv,
      ),
    ]);

    const statuses = [resA.status, resB.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 409]);

    const createdUsers = fixture.database
      .prepare("SELECT id, username, email FROM users WHERE id != ?")
      .all(ADMIN_ID) as { id: string; username: string; email: string }[];
    expect(createdUsers).toHaveLength(1);

    const teamMembers = memberships(fixture.database) as {
      user_id: string;
      role: string;
    }[];
    expect(teamMembers).toHaveLength(1);
    expect(teamMembers[0]?.user_id).toBe(createdUsers[0]?.id);
    expect(teamMembers[0]?.role).toBe("admin");

    const tokenRow = fixture.database
      .prepare(
        "SELECT used_at, used_by_user_id FROM account_action_tokens WHERE id=?",
      )
      .get("invite-open-race") as {
      used_at: number | null;
      used_by_user_id: string | null;
    };
    expect(tokenRow.used_at).toBe(FIXED_TIME);
    expect(tokenRow.used_by_user_id).toBe(createdUsers[0]?.id);
  });

  it("allows only one concurrent existing-user invite acceptance to succeed", async () => {
    const fixture = createFixture();
    const secondUserId = "00000000-0000-4000-8000-000000000204";
    fixture.database
      .prepare(
        "INSERT INTO users (id,email,name,username,system_role,preferences_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)",
      )
      .run(
        secondUserId,
        "second@example.test",
        "Second User",
        "second",
        "user",
        JSON.stringify({ timeZone: "UTC" }),
        25,
        25,
      );
    const asyncEnv: Env = {
      ...fixture.env,
      DB: createAsyncSqliteD1Database(fixture.database),
    };
    await insertToken(fixture, {
      id: "invite-existing-race",
      type: "team_invite",
      teamId: "team-1",
      email: null,
      payload: { teamRole: "admin", allowRegistration: false },
    });

    requireSessionMock
      .mockResolvedValueOnce({ userId: USER_ID })
      .mockResolvedValueOnce({ userId: secondUserId });

    const makeReq = () =>
      new Request("https://app.test/complete", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: TOKEN }),
      });

    const [resA, resB] = await Promise.all([
      publicAccountLinkRoutes.fetch(makeReq(), asyncEnv),
      publicAccountLinkRoutes.fetch(makeReq(), asyncEnv),
    ]);

    const statuses = [resA.status, resB.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 409]);

    const teamMembers = memberships(fixture.database) as {
      user_id: string;
      role: string;
    }[];
    expect(teamMembers).toHaveLength(1);

    const tokenRow = fixture.database
      .prepare(
        "SELECT used_at, used_by_user_id FROM account_action_tokens WHERE id=?",
      )
      .get("invite-existing-race") as {
      used_at: number | null;
      used_by_user_id: string | null;
    };
    expect(tokenRow.used_at).toBe(FIXED_TIME);
    expect(tokenRow.used_by_user_id).toBe(teamMembers[0]?.user_id);
  });

  it("allows only one concurrent password reset to succeed", async () => {
    const fixture = createFixture();
    const asyncEnv: Env = {
      ...fixture.env,
      DB: createAsyncSqliteD1Database(fixture.database),
    };
    await insertToken(fixture, {
      id: "reset-race",
      type: "password_reset",
      userId: USER_ID,
    });

    const makeReq = (password: string) =>
      new Request("https://app.test/complete", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: TOKEN, password }),
      });

    const [resA, resB] = await Promise.all([
      publicAccountLinkRoutes.fetch(makeReq("A-first-password"), asyncEnv),
      publicAccountLinkRoutes.fetch(makeReq("B-second-password"), asyncEnv),
    ]);

    const statuses = [resA.status, resB.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 409]);

    const tokenRow = fixture.database
      .prepare(
        "SELECT used_at, used_by_user_id FROM account_action_tokens WHERE id=?",
      )
      .get("reset-race") as {
      used_at: number | null;
      used_by_user_id: string | null;
    };
    expect(tokenRow.used_at).toBe(FIXED_TIME);
    expect(tokenRow.used_by_user_id).toBe(USER_ID);
  });

  it("rolls back the batch and returns 409 when registration hits a racing unique constraint", async () => {
    const fixture = createFixture({ includeUser: false });
    let injectedConflict = false;
    const asyncEnv: Env = {
      ...fixture.env,
      DB: createAsyncSqliteD1Database(fixture.database, {
        beforeOperation: (sql) => {
          if (
            !injectedConflict &&
            sql.includes('INSERT INTO "users"') &&
            sql.includes('UPDATE "account_action_tokens"')
          ) {
            injectedConflict = true;
            fixture.database
              .prepare(
                "INSERT INTO users (id,email,name,username,system_role,preferences_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)",
              )
              .run(
                "00000000-0000-4000-8000-000000000299",
                "racing@example.test",
                "Racing User",
                "racing-user",
                "user",
                JSON.stringify({ timeZone: "UTC" }),
                40,
                40,
              );
          }
        },
      }),
    };
    await insertToken(fixture, {
      id: "invite-conflict-rollback",
      type: "team_invite",
      teamId: "team-1",
      email: null,
      payload: { teamRole: "member", allowRegistration: true },
    });

    const conflictResponse = await publicAccountLinkRoutes.fetch(
      new Request("https://app.test/complete", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          token: TOKEN,
          username: "other-user",
          email: "racing@example.test",
          name: "Other User",
          password: "long-enough-password",
        }),
      }),
      asyncEnv,
    );

    expect(conflictResponse.status).toBe(409);
    const tokenAfterConflict = fixture.database
      .prepare(
        "SELECT used_at, used_by_user_id FROM account_action_tokens WHERE id=?",
      )
      .get("invite-conflict-rollback") as {
      used_at: number | null;
      used_by_user_id: string | null;
    };
    expect(tokenAfterConflict).toEqual({
      used_at: null,
      used_by_user_id: null,
    });
    expect(memberships(fixture.database)).toHaveLength(0);

    const retryResponse = await publicAccountLinkRoutes.fetch(
      new Request("https://app.test/complete", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          token: TOKEN,
          username: "fresh-user",
          email: "fresh@example.test",
          name: "Fresh User",
          password: "long-enough-password",
        }),
      }),
      asyncEnv,
    );
    expect(retryResponse.status).toBe(200);
    expect(memberships(fixture.database)).toHaveLength(1);
  });

  it("rejects password reset if the token expires before the transactional batch executes", async () => {
    const fixture = createFixture();
    let currentTime = FIXED_TIME;
    fixture.database.function("unixepoch", () => currentTime);
    const asyncEnv: Env = {
      ...fixture.env,
      DB: createAsyncSqliteD1Database(fixture.database, {
        beforeOperation: (sql) => {
          if (sql.includes('UPDATE "account_action_tokens"')) {
            currentTime = EXPIRES_AT + 1;
          }
        },
      }),
    };
    await insertToken(fixture, {
      id: "reset-expiring",
      type: "password_reset",
      userId: USER_ID,
    });

    const response = await publicAccountLinkRoutes.fetch(
      new Request("https://app.test/complete", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          token: TOKEN,
          password: "new-long-password",
        }),
      }),
      asyncEnv,
    );

    expect(response.status).toBe(409);
    const userRow = fixture.database
      .prepare("SELECT password_hash FROM users WHERE id=?")
      .get(USER_ID) as { password_hash: string | null };
    expect(userRow.password_hash).toBeNull();
  });

  it("rejects existing-user invite acceptance if the token is revoked before the batch executes", async () => {
    const fixture = createFixture();
    let revokedBeforeBatch = false;
    const asyncEnv: Env = {
      ...fixture.env,
      DB: createAsyncSqliteD1Database(fixture.database, {
        beforeOperation: (sql) => {
          if (
            !revokedBeforeBatch &&
            sql.includes('INSERT INTO "team_members"') &&
            sql.includes('UPDATE "account_action_tokens"')
          ) {
            revokedBeforeBatch = true;
            fixture.database
              .prepare(
                "UPDATE account_action_tokens SET revoked_at=? WHERE id=?",
              )
              .run(FIXED_TIME, "invite-revoked-before-batch");
          }
        },
      }),
    };
    await insertToken(fixture, {
      id: "invite-revoked-before-batch",
      type: "team_invite",
      teamId: "team-1",
      email: "invitee@example.test",
      payload: { teamRole: "admin", allowRegistration: false },
    });
    requireSessionMock.mockResolvedValue({ userId: USER_ID });

    const response = await publicAccountLinkRoutes.fetch(
      new Request("https://app.test/complete", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: TOKEN }),
      }),
      asyncEnv,
    );

    expect(response.status).toBe(409);
    expect(memberships(fixture.database)).toHaveLength(0);
    const tokenRow = fixture.database
      .prepare(
        "SELECT used_at, used_by_user_id, revoked_at FROM account_action_tokens WHERE id=?",
      )
      .get("invite-revoked-before-batch") as {
      used_at: number | null;
      used_by_user_id: string | null;
      revoked_at: number | null;
    };
    expect(tokenRow).toEqual({
      used_at: null,
      used_by_user_id: null,
      revoked_at: FIXED_TIME,
    });
  });

  it("atomically rolls back password reset when a mid-batch write fails so the link remains retryable", async () => {
    const fixture = createFixture();
    let injectedFailure = false;
    const asyncEnv: Env = {
      ...fixture.env,
      DB: createAsyncSqliteD1Database(fixture.database, {
        beforeBatchStatement: (sql, index) => {
          if (
            !injectedFailure &&
            index === 2 &&
            sql.startsWith('UPDATE "account_action_tokens"')
          ) {
            injectedFailure = true;
            throw new Error("SQLITE_BUSY: mid-batch write failure");
          }
        },
      }),
    };
    await insertToken(fixture, {
      id: "reset-transient-failure",
      type: "password_reset",
      userId: USER_ID,
    });

    const makeReq = (password: string) =>
      new Request("https://app.test/complete", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: TOKEN, password }),
      });

    const failedResponse = await publicAccountLinkRoutes.fetch(
      makeReq("first-attempt-password"),
      asyncEnv,
    );
    expect(failedResponse.status).toBe(500);

    const tokenAfterFailure = fixture.database
      .prepare(
        "SELECT used_at, used_by_user_id FROM account_action_tokens WHERE id=?",
      )
      .get("reset-transient-failure") as {
      used_at: number | null;
      used_by_user_id: string | null;
    };
    expect(tokenAfterFailure).toEqual({
      used_at: null,
      used_by_user_id: null,
    });

    const userAfterFailure = fixture.database
      .prepare("SELECT password_hash FROM users WHERE id=?")
      .get(USER_ID) as { password_hash: string | null };
    expect(userAfterFailure.password_hash).toBeNull();

    const retryResponse = await publicAccountLinkRoutes.fetch(
      makeReq("retry-success-password"),
      asyncEnv,
    );
    expect(retryResponse.status).toBe(200);

    const userAfterRetry = fixture.database
      .prepare("SELECT password_hash FROM users WHERE id=?")
      .get(USER_ID) as { password_hash: string | null };
    expect(userAfterRetry.password_hash).toMatch(/^argon2id\$/);

    const tokenAfterRetry = fixture.database
      .prepare(
        "SELECT used_at, used_by_user_id FROM account_action_tokens WHERE id=?",
      )
      .get("reset-transient-failure") as {
      used_at: number | null;
      used_by_user_id: string | null;
    };
    expect(tokenAfterRetry).toEqual({
      used_at: FIXED_TIME,
      used_by_user_id: USER_ID,
    });

    const reuseResponse = await publicAccountLinkRoutes.fetch(
      makeReq("third-attempt-password"),
      asyncEnv,
    );
    expect(reuseResponse.status).toBe(400);
  });

  it("atomically rolls back existing-user invite acceptance when a mid-batch write fails so the link remains retryable", async () => {
    const fixture = createFixture();
    let injectedFailure = false;
    const asyncEnv: Env = {
      ...fixture.env,
      DB: createAsyncSqliteD1Database(fixture.database, {
        beforeBatchStatement: (sql, index) => {
          if (
            !injectedFailure &&
            index === 2 &&
            sql.startsWith('UPDATE "account_action_tokens"')
          ) {
            injectedFailure = true;
            throw new Error("SQLITE_BUSY: mid-batch write failure");
          }
        },
      }),
    };
    await insertToken(fixture, {
      id: "invite-existing-transient-failure",
      type: "team_invite",
      teamId: "team-1",
      email: "invitee@example.test",
      payload: { teamRole: "admin", allowRegistration: false },
    });
    requireSessionMock.mockResolvedValue({ userId: USER_ID });

    const makeReq = () =>
      new Request("https://app.test/complete", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: TOKEN }),
      });

    const failedResponse = await publicAccountLinkRoutes.fetch(
      makeReq(),
      asyncEnv,
    );
    expect(failedResponse.status).toBe(500);

    const tokenAfterFailure = fixture.database
      .prepare(
        "SELECT used_at, used_by_user_id FROM account_action_tokens WHERE id=?",
      )
      .get("invite-existing-transient-failure") as {
      used_at: number | null;
      used_by_user_id: string | null;
    };
    expect(tokenAfterFailure).toEqual({
      used_at: null,
      used_by_user_id: null,
    });
    expect(memberships(fixture.database)).toHaveLength(0);

    const retryResponse = await publicAccountLinkRoutes.fetch(
      makeReq(),
      asyncEnv,
    );
    expect(retryResponse.status).toBe(200);

    const teamMembers = memberships(fixture.database) as {
      user_id: string;
      role: string;
    }[];
    expect(teamMembers).toHaveLength(1);
    expect(teamMembers[0]).toMatchObject({
      user_id: USER_ID,
      role: "admin",
    });

    const tokenAfterRetry = fixture.database
      .prepare(
        "SELECT used_at, used_by_user_id FROM account_action_tokens WHERE id=?",
      )
      .get("invite-existing-transient-failure") as {
      used_at: number | null;
      used_by_user_id: string | null;
    };
    expect(tokenAfterRetry).toEqual({
      used_at: FIXED_TIME,
      used_by_user_id: USER_ID,
    });

    const reuseResponse = await publicAccountLinkRoutes.fetch(
      makeReq(),
      asyncEnv,
    );
    expect(reuseResponse.status).toBe(400);
  });

  it("atomically rolls back new-user invite registration when a mid-batch write fails so the link remains retryable", async () => {
    const fixture = createFixture({ includeUser: false });
    let injectedFailure = false;
    const asyncEnv: Env = {
      ...fixture.env,
      DB: createAsyncSqliteD1Database(fixture.database, {
        beforeBatchStatement: (sql, index) => {
          if (
            !injectedFailure &&
            index === 3 &&
            sql.startsWith('UPDATE "account_action_tokens"')
          ) {
            injectedFailure = true;
            throw new Error("SQLITE_BUSY: mid-batch write failure");
          }
        },
      }),
    };
    await insertToken(fixture, {
      id: "invite-register-transient-failure",
      type: "team_invite",
      teamId: "team-1",
      email: null,
      payload: { teamRole: "member", allowRegistration: true },
    });

    const makeReq = () =>
      new Request("https://app.test/complete", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          token: TOKEN,
          username: "retry-user",
          email: "retry-user@example.test",
          name: "Retry User",
          password: "long-enough-password",
        }),
      });

    const failedResponse = await publicAccountLinkRoutes.fetch(
      makeReq(),
      asyncEnv,
    );
    expect(failedResponse.status).toBe(500);

    const tokenAfterFailure = fixture.database
      .prepare(
        "SELECT used_at, used_by_user_id FROM account_action_tokens WHERE id=?",
      )
      .get("invite-register-transient-failure") as {
      used_at: number | null;
      used_by_user_id: string | null;
    };
    expect(tokenAfterFailure).toEqual({
      used_at: null,
      used_by_user_id: null,
    });
    expect(
      fixture.database
        .prepare("SELECT id FROM users WHERE id != ?")
        .all(ADMIN_ID),
    ).toHaveLength(0);
    expect(memberships(fixture.database)).toHaveLength(0);

    const retryResponse = await publicAccountLinkRoutes.fetch(
      makeReq(),
      asyncEnv,
    );
    expect(retryResponse.status).toBe(200);

    const createdUsers = fixture.database
      .prepare("SELECT id, username, email FROM users WHERE id != ?")
      .all(ADMIN_ID) as { id: string; username: string; email: string }[];
    expect(createdUsers).toHaveLength(1);
    expect(createdUsers[0]).toMatchObject({
      username: "retry-user",
      email: "retry-user@example.test",
    });
    expect(memberships(fixture.database)).toHaveLength(1);

    const tokenAfterRetry = fixture.database
      .prepare(
        "SELECT used_at, used_by_user_id FROM account_action_tokens WHERE id=?",
      )
      .get("invite-register-transient-failure") as {
      used_at: number | null;
      used_by_user_id: string | null;
    };
    expect(tokenAfterRetry).toEqual({
      used_at: FIXED_TIME,
      used_by_user_id: createdUsers[0]?.id,
    });

    const reuseResponse = await publicAccountLinkRoutes.fetch(
      makeReq(),
      asyncEnv,
    );
    expect(reuseResponse.status).toBe(400);
  });

  it("keeps response and persisted state aligned across the in-batch expiry boundary for password reset", async () => {
    // Case 1: token is valid when the batch starts (EXPIRES_AT - 1) and unixepoch() crosses EXPIRES_AT before later statements
    const committedFixture = createFixture();
    let committedNow = EXPIRES_AT - 1;
    committedFixture.database.function("unixepoch", () => committedNow);
    const committedEnv: Env = {
      ...committedFixture.env,
      DB: createAsyncSqliteD1Database(committedFixture.database, {
        beforeBatchStatement: (_sql, index) => {
          if (index === 1) committedNow = EXPIRES_AT;
          if (index >= 2) committedNow = EXPIRES_AT + 1;
        },
      }),
    };
    await insertToken(committedFixture, {
      id: "reset-boundary-commit",
      type: "password_reset",
      userId: USER_ID,
    });

    const committedRes = await publicAccountLinkRoutes.fetch(
      new Request("https://app.test/complete", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          token: TOKEN,
          password: "boundary-valid-password",
        }),
      }),
      committedEnv,
    );
    expect(committedRes.status).toBe(200);
    const committedUser = committedFixture.database
      .prepare("SELECT password_hash FROM users WHERE id=?")
      .get(USER_ID) as { password_hash: string | null };
    expect(committedUser.password_hash).toMatch(/^argon2id\$/);
    const committedToken = committedFixture.database
      .prepare(
        "SELECT used_at, used_by_user_id FROM account_action_tokens WHERE id=?",
      )
      .get("reset-boundary-commit") as {
      used_at: number | null;
      used_by_user_id: string | null;
    };
    expect(committedToken).toEqual({
      used_at: EXPIRES_AT + 1,
      used_by_user_id: USER_ID,
    });
    const reuseRes = await publicAccountLinkRoutes.fetch(
      new Request("https://app.test/complete", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          token: TOKEN,
          password: "boundary-second-password",
        }),
      }),
      committedEnv,
    );
    expect(reuseRes.status).toBe(400);

    // Case 2: unixepoch() hits EXPIRES_AT at statement 0 -> 409, no password change, token unconsumed
    const rejectedFixture = createFixture();
    let rejectedNow = EXPIRES_AT - 1;
    rejectedFixture.database.function("unixepoch", () => rejectedNow);
    const rejectedEnv: Env = {
      ...rejectedFixture.env,
      DB: createAsyncSqliteD1Database(rejectedFixture.database, {
        beforeBatchStatement: (_sql, index) => {
          if (index === 0) rejectedNow = EXPIRES_AT;
        },
      }),
    };
    await insertToken(rejectedFixture, {
      id: "reset-boundary-reject",
      type: "password_reset",
      userId: USER_ID,
    });

    const rejectedRes = await publicAccountLinkRoutes.fetch(
      new Request("https://app.test/complete", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          token: TOKEN,
          password: "boundary-expired-password",
        }),
      }),
      rejectedEnv,
    );
    expect(rejectedRes.status).toBe(409);
    const rejectedUser = rejectedFixture.database
      .prepare("SELECT password_hash FROM users WHERE id=?")
      .get(USER_ID) as { password_hash: string | null };
    expect(rejectedUser.password_hash).toBeNull();
    const rejectedToken = rejectedFixture.database
      .prepare(
        "SELECT used_at, used_by_user_id FROM account_action_tokens WHERE id=?",
      )
      .get("reset-boundary-reject") as {
      used_at: number | null;
      used_by_user_id: string | null;
    };
    expect(rejectedToken).toEqual({ used_at: null, used_by_user_id: null });
  });

  it("keeps response and persisted state aligned across the in-batch expiry boundary for existing-user invite acceptance", async () => {
    // Case 1: valid at statement 0, clock crosses EXPIRES_AT mid-batch -> 200, membership persisted, token consumed
    const committedFixture = createFixture();
    let committedNow = EXPIRES_AT - 1;
    committedFixture.database.function("unixepoch", () => committedNow);
    const committedEnv: Env = {
      ...committedFixture.env,
      DB: createAsyncSqliteD1Database(committedFixture.database, {
        beforeBatchStatement: (_sql, index) => {
          if (index === 1) committedNow = EXPIRES_AT;
          if (index >= 2) committedNow = EXPIRES_AT + 1;
        },
      }),
    };
    await insertToken(committedFixture, {
      id: "invite-existing-boundary-commit",
      type: "team_invite",
      teamId: "team-1",
      email: "invitee@example.test",
      payload: { teamRole: "admin", allowRegistration: false },
    });
    requireSessionMock.mockResolvedValue({ userId: USER_ID });

    const committedRes = await publicAccountLinkRoutes.fetch(
      new Request("https://app.test/complete", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: TOKEN }),
      }),
      committedEnv,
    );
    expect(committedRes.status).toBe(200);
    expect(memberships(committedFixture.database)).toHaveLength(1);
    const committedToken = committedFixture.database
      .prepare(
        "SELECT used_at, used_by_user_id FROM account_action_tokens WHERE id=?",
      )
      .get("invite-existing-boundary-commit") as {
      used_at: number | null;
      used_by_user_id: string | null;
    };
    expect(committedToken).toEqual({
      used_at: EXPIRES_AT + 1,
      used_by_user_id: USER_ID,
    });
    const reuseRes = await publicAccountLinkRoutes.fetch(
      new Request("https://app.test/complete", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: TOKEN }),
      }),
      committedEnv,
    );
    expect(reuseRes.status).toBe(400);

    // Case 2: unixepoch() hits EXPIRES_AT at statement 0 -> 409, no membership, token unconsumed
    const rejectedFixture = createFixture();
    let rejectedNow = EXPIRES_AT - 1;
    rejectedFixture.database.function("unixepoch", () => rejectedNow);
    const rejectedEnv: Env = {
      ...rejectedFixture.env,
      DB: createAsyncSqliteD1Database(rejectedFixture.database, {
        beforeBatchStatement: (_sql, index) => {
          if (index === 0) rejectedNow = EXPIRES_AT;
        },
      }),
    };
    await insertToken(rejectedFixture, {
      id: "invite-existing-boundary-reject",
      type: "team_invite",
      teamId: "team-1",
      email: "invitee@example.test",
      payload: { teamRole: "admin", allowRegistration: false },
    });

    const rejectedRes = await publicAccountLinkRoutes.fetch(
      new Request("https://app.test/complete", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: TOKEN }),
      }),
      rejectedEnv,
    );
    expect(rejectedRes.status).toBe(409);
    expect(memberships(rejectedFixture.database)).toHaveLength(0);
    const rejectedToken = rejectedFixture.database
      .prepare(
        "SELECT used_at, used_by_user_id FROM account_action_tokens WHERE id=?",
      )
      .get("invite-existing-boundary-reject") as {
      used_at: number | null;
      used_by_user_id: string | null;
    };
    expect(rejectedToken).toEqual({ used_at: null, used_by_user_id: null });
  });

  it("keeps response and persisted state aligned across the in-batch expiry boundary for new-user invite registration", async () => {
    // Case 1: valid at statement 0, clock crosses EXPIRES_AT before users/team_members/finalize -> 200, user & membership persisted, token consumed
    const committedFixture = createFixture({ includeUser: false });
    let committedNow = EXPIRES_AT - 1;
    committedFixture.database.function("unixepoch", () => committedNow);
    const committedEnv: Env = {
      ...committedFixture.env,
      DB: createAsyncSqliteD1Database(committedFixture.database, {
        beforeBatchStatement: (_sql, index) => {
          if (index === 1) committedNow = EXPIRES_AT;
          if (index >= 2) committedNow = EXPIRES_AT + 1;
        },
      }),
    };
    await insertToken(committedFixture, {
      id: "invite-register-boundary-commit",
      type: "team_invite",
      teamId: "team-1",
      email: null,
      payload: { teamRole: "member", allowRegistration: true },
    });

    const makeReq = (username: string, email: string) =>
      new Request("https://app.test/complete", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          token: TOKEN,
          username,
          email,
          name: username,
          password: "long-enough-password",
        }),
      });

    const committedRes = await publicAccountLinkRoutes.fetch(
      makeReq("boundary-user", "boundary@example.test"),
      committedEnv,
    );
    expect(committedRes.status).toBe(200);
    const createdUsers = committedFixture.database
      .prepare("SELECT id, username, email FROM users WHERE id != ?")
      .all(ADMIN_ID) as { id: string; username: string; email: string }[];
    expect(createdUsers).toHaveLength(1);
    expect(createdUsers[0]).toMatchObject({
      username: "boundary-user",
      email: "boundary@example.test",
    });
    const teamMembers = memberships(committedFixture.database) as {
      user_id: string;
    }[];
    expect(teamMembers).toHaveLength(1);
    expect(teamMembers[0]?.user_id).toBe(createdUsers[0]?.id);
    const committedToken = committedFixture.database
      .prepare(
        "SELECT used_at, used_by_user_id FROM account_action_tokens WHERE id=?",
      )
      .get("invite-register-boundary-commit") as {
      used_at: number | null;
      used_by_user_id: string | null;
    };
    expect(committedToken).toEqual({
      used_at: EXPIRES_AT + 1,
      used_by_user_id: createdUsers[0]?.id,
    });
    const reuseRes = await publicAccountLinkRoutes.fetch(
      makeReq("boundary-user-2", "boundary2@example.test"),
      committedEnv,
    );
    expect(reuseRes.status).toBe(400);

    // Case 2: unixepoch() hits EXPIRES_AT at statement 0 -> 409, no user or membership created, token unconsumed
    const rejectedFixture = createFixture({ includeUser: false });
    let rejectedNow = EXPIRES_AT - 1;
    rejectedFixture.database.function("unixepoch", () => rejectedNow);
    const rejectedEnv: Env = {
      ...rejectedFixture.env,
      DB: createAsyncSqliteD1Database(rejectedFixture.database, {
        beforeBatchStatement: (_sql, index) => {
          if (index === 0) rejectedNow = EXPIRES_AT;
        },
      }),
    };
    await insertToken(rejectedFixture, {
      id: "invite-register-boundary-reject",
      type: "team_invite",
      teamId: "team-1",
      email: null,
      payload: { teamRole: "member", allowRegistration: true },
    });

    const rejectedRes = await publicAccountLinkRoutes.fetch(
      makeReq("expired-user", "expired@example.test"),
      rejectedEnv,
    );
    expect(rejectedRes.status).toBe(409);
    expect(
      rejectedFixture.database
        .prepare("SELECT id FROM users WHERE id != ?")
        .all(ADMIN_ID),
    ).toHaveLength(0);
    expect(memberships(rejectedFixture.database)).toHaveLength(0);
    const rejectedToken = rejectedFixture.database
      .prepare(
        "SELECT used_at, used_by_user_id FROM account_action_tokens WHERE id=?",
      )
      .get("invite-register-boundary-reject") as {
      used_at: number | null;
      used_by_user_id: string | null;
    };
    expect(rejectedToken).toEqual({ used_at: null, used_by_user_id: null });
  });
});
