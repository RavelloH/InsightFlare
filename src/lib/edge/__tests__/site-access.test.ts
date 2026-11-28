import type { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createMigratedDatabase } from "@/../scripts/schema/database";
import {
  createSqliteD1Database,
  type SqliteD1Trace,
} from "@/lib/db/__tests__/sqlite-d1";
import type { EdgeSessionClaims } from "@/lib/edge/auth/session-auth";
import {
  fetchPublicSite,
  readTeamAccessForIdentity,
  resolvePrivateSiteForSession,
  resolvePrivateTeamForSession,
} from "@/lib/edge/auth/site-access";
import { instrumentEnv } from "@/lib/edge/observability/bindings";
import { createInvocationLogger } from "@/lib/edge/observability/logger";
import { enableRequestReadCache } from "@/lib/edge/runtime/request-read-cache";
import type { Env } from "@/lib/edge/types";

const adminSession: EdgeSessionClaims = {
  userId: "admin-user",
  username: "admin",
  displayName: "Admin",
  systemRole: "admin",
  exp: 9_999_999_999,
};

const ownerSession: EdgeSessionClaims = {
  userId: "owner-user",
  username: "owner",
  displayName: "Owner",
  systemRole: "user",
  exp: 9_999_999_999,
};

const teamAdminSession: EdgeSessionClaims = {
  userId: "team-admin",
  username: "team-admin",
  displayName: "Team Admin",
  systemRole: "user",
  exp: 9_999_999_999,
};

const memberSession: EdgeSessionClaims = {
  userId: "site-member",
  username: "member",
  displayName: "Member",
  systemRole: "user",
  exp: 9_999_999_999,
};

const limitedMemberSession: EdgeSessionClaims = {
  userId: "other-site-member",
  username: "limited",
  displayName: "Limited Member",
  systemRole: "user",
  exp: 9_999_999_999,
};

const unrelatedSession: EdgeSessionClaims = {
  userId: "unrelated-user",
  username: "unrelated",
  displayName: "Unrelated",
  systemRole: "user",
  exp: 9_999_999_999,
};

describe("typed site access DAL", () => {
  let database: DatabaseSync;
  let env: Env;
  let trace: SqliteD1Trace;

  beforeEach(() => {
    database = createMigratedDatabase();
    trace = { preparedSql: [], bindings: [] };
    env = { DB: createSqliteD1Database(database, trace) } as Env;

    const insertUser = database.prepare(
      "INSERT INTO users (id, email, name) VALUES (?, ?, ?)",
    );
    for (const [id, email, name] of [
      ["owner-user", "owner@example.test", "Owner"],
      ["team-admin", "admin@example.test", "Team Admin"],
      ["site-member", "member@example.test", "Member"],
      ["other-site-member", "limited@example.test", "Limited Member"],
    ]) {
      insertUser.run(id, email, name);
    }

    database
      .prepare(
        "INSERT INTO teams (id, name, slug, owner_user_id) VALUES (?, ?, ?, ?)",
      )
      .run("team-1", "Team One", "team-one", "owner-user");
    const insertMember = database.prepare(
      "INSERT INTO team_members (team_id, user_id, role, site_ids_json) VALUES (?, ?, ?, ?)",
    );
    insertMember.run("team-1", "team-admin", "admin", "[]");
    insertMember.run("team-1", "site-member", "member", '["site-1"]');
    insertMember.run("team-1", "other-site-member", "member", '["site-2"]');

    const insertSite = database.prepare(
      "INSERT INTO sites (id, team_id, name, domain, public_enabled, public_slug) VALUES (?, ?, ?, ?, ?, ?)",
    );
    insertSite.run("site-1", "team-1", "Private One", "one.example", 0, null);
    insertSite.run(
      "site-2",
      "team-1",
      "Public Two",
      "two.example",
      1,
      "public-two",
    );
  });

  afterEach(() => {
    database.close();
  });

  it("preserves admin, owner, team-admin, limited-member, and unrelated access", async () => {
    const request = new Request("https://app.test/api/private/site");
    const siteUrl = new URL("https://app.test/api/private/site?siteId=site-1");

    await expect(
      resolvePrivateSiteForSession(request, env, siteUrl, adminSession),
    ).resolves.toEqual({
      id: "site-1",
      name: "Private One",
      domain: "one.example",
      canManage: true,
    });
    await expect(
      resolvePrivateSiteForSession(request, env, siteUrl, ownerSession),
    ).resolves.toEqual({
      id: "site-1",
      name: "Private One",
      domain: "one.example",
      ownerUserId: "owner-user",
      role: null,
      siteIdsJson: null,
      canManage: true,
    });
    await expect(
      resolvePrivateSiteForSession(request, env, siteUrl, teamAdminSession),
    ).resolves.toMatchObject({ canManage: true, role: "admin" });
    await expect(
      resolvePrivateSiteForSession(request, env, siteUrl, memberSession),
    ).resolves.toMatchObject({
      id: "site-1",
      role: "member",
      siteIdsJson: '["site-1"]',
      canManage: false,
    });

    const unrelated = await resolvePrivateSiteForSession(
      request,
      env,
      siteUrl,
      unrelatedSession,
    );
    expect(unrelated).toBeInstanceOf(Response);
    expect((unrelated as Response).status).toBe(404);
    expect(trace.preparedSql).toHaveLength(5);
  });

  it("preserves private team authorization and allowed-site scope", async () => {
    const request = new Request("https://app.test/api/private/team");
    const url = new URL("https://app.test/api/private/team?teamId=team-1");

    await expect(
      resolvePrivateTeamForSession(request, env, url, adminSession),
    ).resolves.toEqual({ id: "team-1" });
    await expect(
      resolvePrivateTeamForSession(request, env, url, ownerSession),
    ).resolves.toEqual({ id: "team-1" });
    await expect(
      resolvePrivateTeamForSession(request, env, url, teamAdminSession),
    ).resolves.toEqual({ id: "team-1" });
    await expect(
      resolvePrivateTeamForSession(request, env, url, memberSession),
    ).resolves.toEqual({ id: "team-1", allowedSiteIds: ["site-1"] });

    const unrelated = await resolvePrivateTeamForSession(
      request,
      env,
      url,
      unrelatedSession,
    );
    expect(unrelated).toBeInstanceOf(Response);
    expect((unrelated as Response).status).toBe(404);
    expect(trace.preparedSql).toHaveLength(5);
  });

  it("coalesces concurrent management and analytics ACL reads only within the enabled request", async () => {
    const request = new Request("https://app.test/app");
    const url = new URL("https://app.test/?teamId=team-1");
    enableRequestReadCache(request);
    const [management, analytics] = await Promise.all([
      readTeamAccessForIdentity(request, env, "team-1", memberSession),
      resolvePrivateTeamForSession(request, env, url, memberSession),
    ]);
    expect(management).toEqual({ id: "team-1", allowedSiteIds: ["site-1"] });
    expect(analytics).toEqual(management);
    expect(trace.preparedSql).toHaveLength(1);
    expect(
      await readTeamAccessForIdentity(
        request,
        env,
        "team-1",
        limitedMemberSession,
      ),
    ).toEqual({ id: "team-1", allowedSiteIds: ["site-2"] });
    expect(
      await readTeamAccessForIdentity(request, env, "team-1", unrelatedSession),
    ).toBeNull();
    expect(trace.preparedSql).toHaveLength(3);
    const nextRequest = new Request(request.url);
    enableRequestReadCache(nextRequest);
    await resolvePrivateTeamForSession(nextRequest, env, url, memberSession);
    expect(trace.preparedSql).toHaveLength(4);
  });

  it("returns not found for missing sites and teams", async () => {
    const request = new Request("https://app.test/api/private/resource");
    const missingSite = await resolvePrivateSiteForSession(
      request,
      env,
      new URL("https://app.test/api/private/resource?siteId=missing"),
      adminSession,
    );
    const missingTeam = await resolvePrivateTeamForSession(
      request,
      env,
      new URL("https://app.test/api/private/resource?teamId=missing"),
      adminSession,
    );

    expect(missingSite).toBeInstanceOf(Response);
    expect((missingSite as Response).status).toBe(404);
    expect(missingTeam).toBeInstanceOf(Response);
    expect((missingTeam as Response).status).toBe(404);
    expect(trace.preparedSql).toHaveLength(2);
  });

  it("exposes enabled public sites by slug and hides disabled or missing sites", async () => {
    await expect(
      fetchPublicSite(
        env,
        new URL("https://app.test/api/public-sites/share/public-two/overview"),
      ),
    ).resolves.toEqual({
      id: "site-2",
      name: "Public Two",
      domain: "two.example",
    });

    const disabled = await fetchPublicSite(
      env,
      new URL("https://app.test/api/public-sites/share/site-1/overview"),
    );
    const missing = await fetchPublicSite(
      env,
      new URL("https://app.test/api/public-sites/share/missing/overview"),
    );
    expect(disabled).toBeInstanceOf(Response);
    expect((disabled as Response).status).toBe(404);
    expect(missing).toBeInstanceOf(Response);
    expect((missing as Response).status).toBe(404);
    expect(trace.preparedSql).toHaveLength(3);
  });

  it("retains metadata on bounded ACL reads without changing access decisions", async () => {
    const logger = createInvocationLogger({
      source: "worker",
      trigger: "request",
    });
    const meteredEnv = instrumentEnv(
      {
        ...env,
        DB: {
          prepare(sql: string) {
            const original = env.DB.prepare(sql);
            const statement = {
              bind(...bindings: unknown[]) {
                original.bind(...bindings);
                return statement;
              },
              async all() {
                const result = await original.all();
                return {
                  ...result,
                  // Explicit synthetic metadata: SQLite is the authorization
                  // oracle, not a measurement of Cloudflare billing.
                  meta: {
                    rows_read: 7,
                    rows_written: 0,
                    timings: { sql_duration_ms: 2 },
                    total_attempts: 1,
                  },
                };
              },
              first() {
                throw new Error("ACL discarded metadata through first()");
              },
            };
            return statement as unknown as D1PreparedStatement;
          },
        } as unknown as D1Database,
      },
      logger,
    );
    const request = new Request("https://app.test/api/private/site");
    const site = new URL("https://app.test/api/private/site?siteId=site-1");
    const team = new URL("https://app.test/api/private/team?teamId=team-1");
    await expect(
      resolvePrivateSiteForSession(request, meteredEnv, site, adminSession),
    ).resolves.toMatchObject({ id: "site-1", canManage: true });
    await expect(
      resolvePrivateSiteForSession(request, meteredEnv, site, memberSession),
    ).resolves.toMatchObject({ id: "site-1", canManage: false });
    const denied = await resolvePrivateSiteForSession(
      request,
      meteredEnv,
      site,
      limitedMemberSession,
    );
    expect(denied).toBeInstanceOf(Response);
    expect((denied as Response).status).toBe(404);
    await expect(
      resolvePrivateTeamForSession(request, meteredEnv, team, adminSession),
    ).resolves.toEqual({ id: "team-1" });
    await expect(
      resolvePrivateTeamForSession(request, meteredEnv, team, memberSession),
    ).resolves.toEqual({ id: "team-1", allowedSiteIds: ["site-1"] });
    await expect(
      fetchPublicSite(
        meteredEnv,
        new URL("https://app.test/api/public-sites/share/public-two/overview"),
      ),
    ).resolves.toMatchObject({ id: "site-2" });
    const missing = await fetchPublicSite(
      meteredEnv,
      new URL("https://app.test/api/public-sites/share/missing/overview"),
    );
    expect((missing as Response).status).toBe(404);
    expect(trace.preparedSql).toHaveLength(7);
    expect(trace.bindings.every((bindings) => bindings.at(-1) === 1)).toBe(
      true,
    );
    expect(logger.build().performance).toMatchObject({
      d1Statements: 7,
      d1FinishedStatements: 7,
      d1RowsRead: 49,
      d1RowsReadCoverage: "complete",
      d1SqlDurationMs: 14,
      d1SqlDurationCoverage: "complete",
      d1AttemptsCoverage: "complete",
    });
  });

  it("matches the legacy site and team join results", async () => {
    const request = new Request("https://app.test/api/private/site");
    const siteUrl = new URL("https://app.test/api/private/site?siteId=site-1");
    const legacySite = database
      .prepare(
        `SELECT
          s.id, s.name, s.domain,
          t.owner_user_id AS ownerUserId,
          tm.role,
          tm.site_ids_json AS siteIdsJson
        FROM sites s
        INNER JOIN teams t ON t.id = s.team_id
        LEFT JOIN team_members tm ON tm.team_id = s.team_id AND tm.user_id = ?
        WHERE s.id = ?
        LIMIT 1`,
      )
      .get("site-member", "site-1");
    const compiledSite = await resolvePrivateSiteForSession(
      request,
      env,
      siteUrl,
      memberSession,
    );
    expect(compiledSite).toEqual({ ...legacySite, canManage: false });

    const legacyTeam = database
      .prepare(
        `SELECT
          t.id,
          t.owner_user_id AS ownerUserId,
          tm.role,
          tm.site_ids_json AS siteIdsJson
        FROM teams t
        LEFT JOIN team_members tm ON tm.team_id = t.id AND tm.user_id = ?
        WHERE t.id = ?
        LIMIT 1`,
      )
      .get("site-member", "team-1") as {
      id: string;
      siteIdsJson: string;
    };
    const compiledTeam = await resolvePrivateTeamForSession(
      request,
      env,
      new URL("https://app.test/api/private/team?teamId=team-1"),
      memberSession,
    );
    expect(compiledTeam).toEqual({
      id: legacyTeam.id,
      allowedSiteIds: JSON.parse(legacyTeam.siteIdsJson),
    });
    expect(trace.preparedSql).toHaveLength(2);
  });
});
