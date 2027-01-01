import type { DatabaseSync, SQLInputValue } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createMigratedDatabase } from "@/../scripts/schema/database";
import { normalizeTimeZone } from "@/lib/analytics/time-zone";
import { explainQueryPlan } from "@/lib/db/__tests__/query-plan";
import {
  createSqliteD1Database,
  type SqliteD1Trace,
} from "@/lib/db/__tests__/sqlite-d1";
import { toSlug } from "@/lib/edge/admin/access";
import {
  hashPassword,
  normE,
  normU,
  toPublicUser,
  type UserRow,
} from "@/lib/edge/admin/auth";
import { toRole } from "@/lib/edge/admin/response";
import {
  handleProfileAdmin,
  handleUsersAdmin,
} from "@/lib/edge/admin/users/handlers";
import type { Env } from "@/lib/edge/types";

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
const databases = new Set<DatabaseSync>();
const userColumns =
  "id,username,email,name,password_hash,system_role,preferences_json,created_at,updated_at";
const ADMIN_ID = "00000000-0000-4000-8000-000000000001";
const TARGET_ID = "00000000-0000-4000-8000-000000000002";

function createFixture() {
  const database = createMigratedDatabase();
  database.function("unixepoch", () => FIXED_TIME);
  databases.add(database);

  const insertUser = database.prepare(
    "INSERT INTO users (id,email,name,username,system_role,preferences_json,created_at,updated_at,password_hash) VALUES (?,?,?,?,?,?,?,?,?)",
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
    null,
  );
  insertUser.run(
    TARGET_ID,
    "target@example.test",
    "Target User",
    "target",
    "user",
    JSON.stringify({ timeZone: "UTC" }),
    20,
    20,
    null,
  );

  database
    .prepare(
      "INSERT INTO teams (id,name,slug,owner_user_id,created_at,updated_at) VALUES (?,?,?,?,?,?)",
    )
    .run("admin-team", "Admin Team", "admin-team", ADMIN_ID, 30, 30);
  database
    .prepare(
      "INSERT INTO teams (id,name,slug,owner_user_id,created_at,updated_at) VALUES (?,?,?,?,?,?)",
    )
    .run("other-team", "Other Team", "other-team", ADMIN_ID, 40, 40);
  database
    .prepare("INSERT INTO team_members (team_id,user_id,role) VALUES (?,?,?)")
    .run("admin-team", ADMIN_ID, "owner");
  database
    .prepare("INSERT INTO team_members (team_id,user_id,role) VALUES (?,?,?)")
    .run("admin-team", TARGET_ID, "member");

  const trace: SqliteD1Trace = {
    preparedSql: [],
    bindings: [],
    batchStatements: [],
  };
  const env = {
    MAIN_SECRET: "users-dal-test-secret",
    DB: createSqliteD1Database(database, trace),
  } as Env;
  return { database, env, trace };
}

function mockUuids(...ids: string[]) {
  const spy = vi.spyOn(crypto, "randomUUID");
  spy.mockReset();
  for (const id of ids) {
    spy.mockReturnValueOnce(id as ReturnType<typeof crypto.randomUUID>);
  }
  if (ids.length > 0) {
    spy.mockReturnValue(
      ids[ids.length - 1] as ReturnType<typeof crypto.randomUUID>,
    );
  }
}

function request(
  method: "GET" | "POST" | "PATCH",
  body?: Record<string, unknown>,
) {
  return new Request("https://edge.test/api/private/admin/users", {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
}

function legacyUser(database: DatabaseSync, id: string): UserRow | null {
  return (
    (database
      .prepare(`SELECT ${userColumns} FROM users WHERE id=? LIMIT 1`)
      .get(id) as UserRow | undefined) ?? null
  );
}

function legacyUsersList(database: DatabaseSync) {
  return database
    .prepare(
      "SELECT u.id,u.username,u.email,u.name,u.system_role AS systemRole,coalesce(json_extract(u.preferences_json,'$.timeZone'),'') AS timeZone,coalesce(json_extract(u.preferences_json,'$.preferredLocale'),'') AS preferredLocale,u.created_at AS createdAt,u.updated_at AS updatedAt,(SELECT COUNT(*) FROM team_members tm WHERE tm.user_id=u.id) AS teamCount,(SELECT COUNT(*) FROM teams t WHERE t.owner_user_id=u.id) AS ownedTeamCount FROM users u ORDER BY u.created_at ASC",
    )
    .all() as Array<Record<string, unknown>>;
}

function sqlRows(
  database: DatabaseSync,
  sql: string,
  ...bindings: SQLInputValue[]
) {
  return database.prepare(sql).all(...bindings) as Array<
    Record<string, unknown>
  >;
}

function publicState(database: DatabaseSync) {
  return sqlRows(
    database,
    "SELECT id,username,email,name,system_role,preferences_json,created_at,updated_at FROM users ORDER BY id",
  );
}

function expectIndexSearch(plan: readonly string[], indexName: string) {
  expect(
    plan.some(
      (detail) => detail.includes("SEARCH") && detail.includes(indexName),
    ),
    plan.join("\n"),
  ).toBe(true);
}

function legacyUniqueSlug(database: DatabaseSync, raw: string) {
  const base = toSlug(raw) || "team";
  let slug = base;
  let suffix = 2;
  while (
    database.prepare("SELECT 1 FROM teams WHERE slug=? LIMIT 1").get(slug)
  ) {
    slug = `${base}-${suffix}`;
    suffix += 1;
  }
  return slug;
}

async function legacyCreateUser(database: DatabaseSync, ids: [string, string]) {
  const username = normU(" New.User ");
  const email = normE(" NEW@example.test ");
  const name = "New User";
  const password = "long-enough-password";
  const systemRole = toRole("manager");
  const teamName = `${name}'s team`;
  const teamSlug = legacyUniqueSlug(database, `${username}-team`);
  const passwordHash = await hashPassword(password);

  database.exec("BEGIN");
  try {
    database
      .prepare(
        "INSERT INTO users (id,username,email,name,password_hash,system_role,created_at,updated_at) VALUES (?,?,?,?,?,?,unixepoch(),unixepoch())",
      )
      .run(ids[0], username, email, name, passwordHash, systemRole);
    database
      .prepare(
        "INSERT INTO teams (id,name,slug,owner_user_id,created_at,updated_at) VALUES (?,?,?,?,unixepoch(),unixepoch())",
      )
      .run(ids[1], teamName, teamSlug, ids[0]);
    database
      .prepare(
        "INSERT INTO team_members (team_id,user_id,role,joined_at) VALUES (?,?,'owner',unixepoch())",
      )
      .run(ids[1], ids[0]);
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }

  const created = legacyUser(database, ids[0]);
  if (!created) throw new Error("legacy user insert failed");
  return {
    data: {
      ...toPublicUser(created),
      team: {
        id: ids[1],
        name: teamName,
        slug: teamSlug,
        ownerUserId: ids[0],
        membershipRole: "owner",
        siteCount: 0,
        memberCount: 1,
      },
    },
  };
}

beforeEach(() => {
  requireSessionMock.mockReset();
  requireSessionMock.mockResolvedValue({ userId: ADMIN_ID });
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const database of databases) database.close();
  databases.clear();
});

describe("admin users Typed DAL differential checks", () => {
  it("matches the user list including correlated counts in one list query", async () => {
    const { database, env, trace } = createFixture();
    const response = await handleUsersAdmin(request("GET"), env);

    expect(response.status).toBe(200);
    const body = (await response.json()) as { data: unknown };
    expect(body.data).toEqual(legacyUsersList(database));
    expect(trace.preparedSql).toHaveLength(2);
    expect(trace.bindings.every((bindings) => bindings.length <= 100)).toBe(
      true,
    );
    expectIndexSearch(
      explainQueryPlan(database, {
        sql: trace.preparedSql[1]!,
        bindings: trace.bindings[1]!,
      }),
      "idx_team_members_user",
    );
  });

  it("keeps user creation in one ordered three-statement batch", async () => {
    const typed = createFixture();
    const legacy = createFixture();
    const ids = [
      "00000000-0000-4000-8000-000000000101",
      "00000000-0000-4000-8000-000000000102",
    ] as const;
    mockUuids(...ids);
    const response = await handleUsersAdmin(
      request("POST", {
        username: " New.User ",
        email: " NEW@example.test ",
        name: "New User",
        password: "long-enough-password",
        systemRole: "manager",
      }),
      typed.env,
    );
    mockUuids(...ids);
    const expected = await legacyCreateUser(legacy.database, [...ids]);

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, ...expected });
    expect(typed.trace.batchStatements).toHaveLength(1);
    const batch = typed.trace.batchStatements?.[0] ?? [];
    expect(batch).toHaveLength(3);
    expect(
      batch.map((sql) => /INSERT INTO\s+[`"']?([a-z_]+)[`"']?/i.exec(sql)?.[1]),
    ).toEqual(["users", "teams", "team_members"]);
    expect(typed.trace.preparedSql).toHaveLength(8);
    expect(publicState(typed.database)).toEqual(publicState(legacy.database));
    expect(
      typed.database
        .prepare("SELECT password_hash FROM users WHERE id=?")
        .get(ids[0]),
    ).toMatchObject({ password_hash: expect.stringMatching(/^argon2id\$/) });
    expect(
      sqlRows(
        typed.database,
        "SELECT id,name,slug,owner_user_id FROM teams WHERE id=?",
        ids[1],
      ),
    ).toEqual(
      sqlRows(
        legacy.database,
        "SELECT id,name,slug,owner_user_id FROM teams WHERE id=?",
        ids[1],
      ),
    );
    expect(
      sqlRows(
        typed.database,
        "SELECT team_id,user_id,role FROM team_members WHERE team_id=? AND user_id=?",
        ids[1],
        ids[0],
      ),
    ).toEqual(
      sqlRows(
        legacy.database,
        "SELECT team_id,user_id,role FROM team_members WHERE team_id=? AND user_id=?",
        ids[1],
        ids[0],
      ),
    );
  });

  it("cleans up saved filters atomically when deleting an account", async () => {
    const { database, env } = createFixture();
    database
      .prepare("INSERT INTO sites (id,team_id,name,domain) VALUES (?,?,?,?)")
      .run("site-1", "admin-team", "Site", "site.test");
    const insertFilter = database.prepare(
      "INSERT INTO saved_filters (id,site_id,owner_user_id,visibility,name,filter_dsl) VALUES (?,?,?,?,?,?)",
    );
    insertFilter.run("private", "site-1", TARGET_ID, "private", "p", "x");
    insertFilter.run("shared", "site-1", TARGET_ID, "team", "s", "x");

    const response = await handleUsersAdmin(
      request("PATCH", { intent: "delete", userId: TARGET_ID }),
      env,
    );

    expect(response.status).toBe(200);
    expect(
      sqlRows(
        database,
        "SELECT id, owner_user_id AS owner FROM saved_filters ORDER BY id",
      ),
    ).toEqual([{ id: "shared", owner: ADMIN_ID }]);
    expect(legacyUser(database, TARGET_ID)).toBeNull();
  });

  it("deletes the conversations before the account, or neither", async () => {
    const { database, env } = createFixture();
    const wipe = vi.fn().mockRejectedValueOnce(new Error("unavailable"));
    const idFromName = vi.fn();
    const bound = {
      ...env,
      AI_AGENT_DO: { idFromName, get: () => ({ wipe }) },
    } as unknown as typeof env;
    const remove = () =>
      handleUsersAdmin(
        request("PATCH", { intent: "delete", userId: TARGET_ID }),
        bound,
      );
    await expect(remove()).rejects.toThrow("unavailable");
    expect(legacyUser(database, TARGET_ID)).not.toBeNull();
    expect((await remove()).status).toBe(200);
    expect(idFromName).toHaveBeenLastCalledWith(TARGET_ID);
    expect(legacyUser(database, TARGET_ID)).toBeNull();
    // And again, for a question that came in between.
    expect(wipe).toHaveBeenCalledTimes(3);
  });

  it("can be repeated when conversations stay after the account", async () => {
    const { database, env } = createFixture();
    const wipe = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("unavailable"));
    const bound = {
      ...env,
      AI_AGENT_DO: { idFromName: vi.fn(), get: () => ({ wipe }) },
    } as unknown as typeof env;
    const remove = () =>
      handleUsersAdmin(
        request("PATCH", { intent: "delete", userId: TARGET_ID }),
        bound,
      );
    await expect(remove()).rejects.toThrow("unavailable");
    expect(legacyUser(database, TARGET_ID)).toBeNull();
    const response = await remove();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ data: { removed: true } });
    expect(wipe).toHaveBeenCalledTimes(3);
  });

  it("matches the owned-team guard and user delete query sequence", async () => {
    const typed = createFixture();
    const legacy = createFixture();
    const response = await handleUsersAdmin(
      request("PATCH", { intent: "delete", userId: TARGET_ID }),
      typed.env,
    );
    legacy.database.prepare("DELETE FROM users WHERE id=?").run(TARGET_ID);

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true,
      data: { userId: TARGET_ID, removed: true },
    });
    // Owned-team guard, four lifecycle statements, user delete.
    expect(typed.trace.preparedSql).toHaveLength(8);
    expect(publicState(typed.database)).toEqual(publicState(legacy.database));
    expect(
      sqlRows(
        typed.database,
        "SELECT team_id,user_id,role FROM team_members ORDER BY team_id,user_id",
      ),
    ).toEqual(
      sqlRows(
        legacy.database,
        "SELECT team_id,user_id,role FROM team_members ORDER BY team_id,user_id",
      ),
    );
  });

  it("matches user update fields and reload behavior", async () => {
    const typed = createFixture();
    const legacy = createFixture();
    const response = await handleUsersAdmin(
      request("PATCH", {
        intent: "update",
        userId: TARGET_ID,
        username: " New.Target ",
        email: " NEW.TARGET@example.test ",
        name: "Updated Target",
        systemRole: "admin",
      }),
      typed.env,
    );
    legacy.database
      .prepare(
        "UPDATE users SET username=?,email=?,name=?,password_hash=?,system_role=?,updated_at=unixepoch() WHERE id=?",
      )
      .run(
        normU(" New.Target "),
        normE(" NEW.TARGET@example.test "),
        "Updated Target",
        null,
        "admin",
        TARGET_ID,
      );
    const updated = legacyUser(legacy.database, TARGET_ID);

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true,
      data: toPublicUser(updated!),
    });
    expect(typed.trace.preparedSql).toHaveLength(6);
    expect(publicState(typed.database)).toEqual(publicState(legacy.database));
  });

  it("patches independent account preferences without overwriting other fields", async () => {
    const fixture = createFixture();
    const patch = (body: Record<string, unknown>) =>
      handleProfileAdmin(
        new Request("https://edge.test/api/private/admin/profile", {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
        fixture.env,
      );

    const zone = await patch({ preferences: { timeZone: "Asia/Tokyo" } });
    expect(zone.status).toBe(200);
    expect(await zone.json()).toMatchObject({
      data: { timeZone: "Asia/Tokyo", preferences: { timeZone: "Asia/Tokyo" } },
    });
    const language = await patch({ preferences: { preferredLocale: "ja" } });
    expect(language.status).toBe(200);
    expect(await language.json()).toMatchObject({
      data: {
        timeZone: "Asia/Tokyo",
        preferredLocale: "ja",
        preferences: { timeZone: "Asia/Tokyo", preferredLocale: "ja" },
      },
    });
    const invalid = await patch({ preferences: { timeZone: "Mars/Base" } });
    expect(invalid.status).toBe(400);
    const auto = await patch({ preferences: { timeZone: "" } });
    expect(auto.status).toBe(200);
    expect(await auto.json()).toMatchObject({
      data: { preferences: { timeZone: "", preferredLocale: "ja" } },
    });
    const stored = legacyUser(fixture.database, ADMIN_ID);
    expect(JSON.parse(stored?.preferences_json ?? "{}")).toMatchObject({
      timeZone: "",
      preferredLocale: "ja",
    });
  });

  it("matches profile identity and timezone update behavior", async () => {
    const typed = createFixture();
    const legacy = createFixture();
    const response = await handleProfileAdmin(
      new Request("https://edge.test/api/private/admin/profile", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          username: " ADMIN.NEW ",
          email: " ADMIN.NEW@example.test ",
          name: "New Administrator",
          timeZone: "America/Los_Angeles",
          preferredLocale: "en",
        }),
      }),
      typed.env,
    );
    legacy.database
      .prepare(
        "UPDATE users SET username=?,email=?,name=?,password_hash=?,preferences_json=?,updated_at=unixepoch() WHERE id=?",
      )
      .run(
        normU(" ADMIN.NEW "),
        normE(" ADMIN.NEW@example.test "),
        "New Administrator",
        null,
        JSON.stringify({
          timeZone: normalizeTimeZone("America/Los_Angeles"),
          preferredLocale: "en",
        }),
        ADMIN_ID,
      );
    const updated = legacyUser(legacy.database, ADMIN_ID);

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true,
      data: toPublicUser(updated!),
    });
    expect(typed.trace.preparedSql).toHaveLength(5);
    expect(publicState(typed.database)).toEqual(publicState(legacy.database));
  });
});
