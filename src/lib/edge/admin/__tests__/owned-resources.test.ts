import type { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it } from "vitest";

import { createMigratedDatabase } from "@/../scripts/schema/database";
import {
  compileD1Mutation,
  createD1DatabaseClient,
  deleteFrom,
  eq,
  param,
  schema,
  update,
} from "@/lib/db";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import {
  accountDeletionMutations,
  memberDepartureImpact,
  memberDepartureMutations,
  siteTransferMutations,
} from "@/lib/edge/admin/owned-resources";
import { listTeamInviteTokens } from "@/lib/edge/auth/account-action-tokens";
import type { Env } from "@/lib/edge/types";

const databases = new Set<DatabaseSync>();

afterEach(() => {
  for (const database of databases) database.close();
  databases.clear();
});

function fixture() {
  const database = createMigratedDatabase();
  database.function("unixepoch", () => 500);
  databases.add(database);
  const user = database.prepare(
    "INSERT INTO users (id,email,username) VALUES (?,?,?)",
  );
  for (const id of ["owner-a", "owner-b", "member"])
    user.run(id, `${id}@example.test`, id);
  const team = database.prepare(
    "INSERT INTO teams (id,name,slug,owner_user_id) VALUES (?,?,?,?)",
  );
  team.run("team-a", "A", "a", "owner-a");
  team.run("team-b", "B", "b", "owner-b");
  const member = database.prepare(
    "INSERT INTO team_members (team_id,user_id,role) VALUES (?,?,?)",
  );
  member.run("team-a", "owner-a", "owner");
  member.run("team-b", "owner-b", "owner");
  member.run("team-a", "member", "member");
  member.run("team-b", "member", "member");
  const site = database.prepare(
    "INSERT INTO sites (id,team_id,name,domain) VALUES (?,?,?,?)",
  );
  site.run("site-a1", "team-a", "A1", "a1.test");
  site.run("site-a2", "team-a", "A2", "a2.test");
  site.run("site-b1", "team-b", "B1", "b1.test");
  const filter = database.prepare(
    "INSERT INTO saved_filters (id,site_id,owner_user_id,visibility,name,filter_dsl,updated_at) VALUES (?,?,?,?,?,?,1)",
  );
  filter.run("a1-private", "site-a1", "member", "private", "p", "x");
  filter.run("a2-shared", "site-a2", "member", "team", "s", "x");
  filter.run("b1-private", "site-b1", "member", "private", "p", "x");
  filter.run("b1-shared", "site-b1", "member", "team", "s", "x");
  filter.run("a1-other", "site-a1", "owner-a", "team", "o", "x");
  const env = { DB: createSqliteD1Database(database) } as unknown as Env;
  const rows = () =>
    database
      .prepare(
        "SELECT id, owner_user_id AS owner, updated_at AS updatedAt FROM saved_filters ORDER BY id",
      )
      .all();
  return { database, env, rows };
}

describe("owned resource lifecycle", () => {
  it("counts and applies a member departure only inside that team", async () => {
    const { env, rows } = fixture();
    expect(await memberDepartureImpact(env, "team-a", "member")).toEqual({
      deleted: 1,
      transferred: 1,
    });

    await createD1DatabaseClient(env.DB).batch(
      memberDepartureMutations("team-a", "member"),
    );

    expect(rows()).toEqual([
      { id: "a1-other", owner: "owner-a", updatedAt: 1 },
      { id: "a2-shared", owner: "owner-a", updatedAt: 500 },
      { id: "b1-private", owner: "member", updatedAt: 1 },
      { id: "b1-shared", owner: "member", updatedAt: 1 },
    ]);
    expect(await memberDepartureImpact(env, "team-a", "member")).toEqual({
      deleted: 0,
      transferred: 0,
    });
  });

  it("hands shared resources to each site's team owner before deleting an account", async () => {
    const { database, env, rows } = fixture();
    await createD1DatabaseClient(env.DB).batch([
      ...accountDeletionMutations("member"),
      compileD1Mutation(
        deleteFrom(schema.users, (columns) => eq(columns.id, param("member"))),
      ),
    ]);

    expect(rows()).toEqual([
      { id: "a1-other", owner: "owner-a", updatedAt: 1 },
      { id: "a2-shared", owner: "owner-a", updatedAt: 500 },
      { id: "b1-shared", owner: "owner-b", updatedAt: 500 },
    ]);
    expect(
      database.prepare("SELECT id FROM users WHERE id = 'member'").get(),
    ).toBeUndefined();
  });

  it("moves only outsiders' resources when a site changes team", async () => {
    const { database, env, rows } = fixture();
    database
      .prepare("DELETE FROM team_members WHERE team_id = ? AND user_id = ?")
      .run("team-b", "member");
    await createD1DatabaseClient(env.DB).batch([
      compileD1Mutation(
        update(schema.sites, (columns) => ({
          set: { team_id: "team-b" },
          where: eq(columns.id, param("site-a1")),
        })),
      ),
      ...siteTransferMutations("site-a1", "team-b"),
    ]);
    expect(rows()).toEqual([
      { id: "a1-other", owner: "owner-b", updatedAt: 500 },
      { id: "a2-shared", owner: "member", updatedAt: 1 },
      { id: "b1-private", owner: "member", updatedAt: 1 },
      { id: "b1-shared", owner: "member", updatedAt: 1 },
    ]);
  });

  it("applies the same rules to dashboards", async () => {
    const { database, env } = fixture();
    const insert = database.prepare(
      "INSERT INTO dashboards (id,owner_user_id,team_id,visibility,name,config_json,revision) VALUES (?,?,?,?,?,'{}',3)",
    );
    insert.run("personal", "member", null, "private", "p");
    insert.run("a-private", "member", "team-a", "private", "a");
    insert.run("a-shared", "member", "team-a", "team", "s");
    insert.run("b-shared", "member", "team-b", "team", "t");
    const dashboards = () =>
      database
        .prepare(
          "SELECT id, owner_user_id AS owner, revision FROM dashboards ORDER BY id",
        )
        .all();

    expect(await memberDepartureImpact(env, "team-a", "member")).toEqual({
      deleted: 2,
      transferred: 2,
    });
    await createD1DatabaseClient(env.DB).batch(
      memberDepartureMutations("team-a", "member"),
    );
    expect(dashboards()).toEqual([
      { id: "a-shared", owner: "owner-a", revision: 4 },
      { id: "b-shared", owner: "member", revision: 3 },
      { id: "personal", owner: "member", revision: 3 },
    ]);

    await createD1DatabaseClient(env.DB).batch([
      ...accountDeletionMutations("member"),
      compileD1Mutation(
        deleteFrom(schema.users, (columns) => eq(columns.id, param("member"))),
      ),
    ]);
    expect(dashboards()).toEqual([
      { id: "a-shared", owner: "owner-a", revision: 4 },
      { id: "b-shared", owner: "owner-b", revision: 4 },
    ]);
  });

  it("deletes a user's accepted, pending, and expired invite tokens on account deletion while preserving other users' tokens", async () => {
    const { database, env } = fixture();
    const insertToken = database.prepare(
      `INSERT INTO account_action_tokens (
        id, type, token_hash, team_id, user_id, email,
        created_by_user_id, created_at, expires_at, used_at, used_by_user_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    // Accepted invite whose original email differs after the user changed their email.
    insertToken.run(
      "tok-accepted-old-email",
      "team_invite",
      "hash-accepted-old-email",
      "team-a",
      null,
      "member-old@example.test",
      "owner-a",
      100,
      900,
      200,
      "member",
    );
    // Pending invite matching the user's current email.
    insertToken.run(
      "tok-pending-current-email",
      "team_invite",
      "hash-pending-current-email",
      "team-b",
      null,
      "member@example.test",
      "owner-b",
      100,
      900,
      null,
      null,
    );
    // Expired invite matching the user's current email.
    insertToken.run(
      "tok-expired-current-email",
      "team_invite",
      "hash-expired-current-email",
      "team-a",
      null,
      "member@example.test",
      "owner-a",
      100,
      200,
      null,
      null,
    );
    // Another user's pending invite (even if created by the deleted user) must stay.
    insertToken.run(
      "tok-other-user",
      "team_invite",
      "hash-other-user",
      "team-a",
      null,
      "other@example.test",
      "member",
      100,
      900,
      null,
      null,
    );
    // A token with NULL email belonging to another user must stay.
    insertToken.run(
      "tok-other-null-email",
      "password_reset",
      "hash-other-null-email",
      null,
      "owner-a",
      null,
      "owner-a",
      100,
      900,
      null,
      null,
    );
    // Another user's consumed invite whose original email was later reassigned to member must stay.
    insertToken.run(
      "tok-other-accepted-reassigned-email",
      "team_invite",
      "hash-other-accepted-reassigned-email",
      "team-a",
      null,
      "member@example.test",
      "owner-b",
      100,
      900,
      200,
      "owner-a",
    );

    await createD1DatabaseClient(env.DB).batch([
      ...accountDeletionMutations("member"),
      compileD1Mutation(
        deleteFrom(schema.users, (columns) => eq(columns.id, param("member"))),
      ),
    ]);

    expect(
      database
        .prepare(
          "SELECT id, email, created_by_user_id AS createdBy, used_by_user_id AS usedBy FROM account_action_tokens ORDER BY id",
        )
        .all(),
    ).toEqual([
      {
        id: "tok-other-accepted-reassigned-email",
        email: "member@example.test",
        createdBy: "owner-b",
        usedBy: "owner-a",
      },
      {
        id: "tok-other-null-email",
        email: null,
        createdBy: "owner-a",
        usedBy: null,
      },
      {
        id: "tok-other-user",
        email: "other@example.test",
        createdBy: null,
        usedBy: null,
      },
    ]);
  });

  it("preserves another user's used invite after email reassignment and rolls back atomically on batch failure", async () => {
    const { database, env } = fixture();
    const insertToken = database.prepare(
      `INSERT INTO account_action_tokens (
        id, type, token_hash, team_id, user_id, email,
        created_by_user_id, created_at, expires_at, used_at, used_by_user_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    // A (owner-a) consumes an invite sent to their old email, then changes email.
    database
      .prepare("UPDATE users SET email = ? WHERE id = ?")
      .run("released@example.test", "owner-a");
    insertToken.run(
      "tok-a-used",
      "team_invite",
      "hash-a-used",
      "team-a",
      null,
      "released@example.test",
      "owner-b",
      100,
      900,
      200,
      "owner-a",
    );
    database
      .prepare("UPDATE users SET email = ? WHERE id = ?")
      .run("owner-a-new@example.test", "owner-a");

    // B (member) subsequently takes over the released email and has an unused invite.
    database
      .prepare("UPDATE users SET email = ? WHERE id = ?")
      .run("released@example.test", "member");
    insertToken.run(
      "tok-b-unused",
      "team_invite",
      "hash-b-unused",
      "team-b",
      null,
      "released@example.test",
      "owner-b",
      150,
      900,
      null,
      null,
    );
    // Consumed token without used_by_user_id and another user's user_id-owned token
    // must not be deleted by email matching.
    insertToken.run(
      "tok-consumed-unattributed",
      "team_invite",
      "hash-consumed-unattributed",
      "team-b",
      null,
      "released@example.test",
      "owner-b",
      120,
      900,
      250,
      null,
    );
    insertToken.run(
      "tok-a-user-owned",
      "password_reset",
      "hash-a-user-owned",
      null,
      "owner-a",
      "released@example.test",
      "owner-b",
      130,
      900,
      null,
      null,
    );

    await createD1DatabaseClient(env.DB).batch([
      ...accountDeletionMutations("member"),
      compileD1Mutation(
        deleteFrom(schema.users, (columns) => eq(columns.id, param("member"))),
      ),
    ]);

    expect(
      database
        .prepare("SELECT id FROM account_action_tokens ORDER BY id")
        .all(),
    ).toEqual([
      { id: "tok-a-used" },
      { id: "tok-a-user-owned" },
      { id: "tok-consumed-unattributed" },
    ]);

    const teamAInvites = await listTeamInviteTokens(env, "team-a");
    expect(teamAInvites).toHaveLength(1);
    expect(teamAInvites[0]).toMatchObject({
      id: "tok-a-used",
      status: "used",
      usedByUserId: "owner-a",
      usedAt: 200,
    });

    // If the user-delete batch fails (owner-a still owns team-a), token cleanup rolls back.
    await expect(
      createD1DatabaseClient(env.DB).batch([
        ...accountDeletionMutations("owner-a"),
        compileD1Mutation(
          deleteFrom(schema.users, (columns) =>
            eq(columns.id, param("owner-a")),
          ),
        ),
      ]),
    ).rejects.toThrow(/FOREIGN KEY/);

    expect(
      database
        .prepare("SELECT id FROM account_action_tokens ORDER BY id")
        .all(),
    ).toEqual([
      { id: "tok-a-used" },
      { id: "tok-a-user-owned" },
      { id: "tok-consumed-unattributed" },
    ]);
  });

  it("keeps the restrict guard: without cleanup the account delete fails", () => {
    const { database } = fixture();
    expect(() =>
      database.prepare("DELETE FROM users WHERE id = ?").run("member"),
    ).toThrow(/FOREIGN KEY/);
  });
});
