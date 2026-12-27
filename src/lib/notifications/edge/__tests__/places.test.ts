import { describe, expect, it } from "vitest";

import { createMigratedDatabase } from "@/../scripts/schema/database";
import {
  createSqliteD1Database,
  type SqliteD1Trace,
} from "@/lib/db/__tests__/sqlite-d1";
import { loadNotificationPlaces } from "@/lib/notifications/edge/places";
import { notificationLinks } from "@/lib/notifications/links";

const message = (
  teamId: string,
  siteId: string | null,
  insightSites: string[] = [],
) => ({
  teamId,
  siteId,
  type: insightSites.length > 0 ? ("insight" as const) : ("report" as const),
  data: {
    insights: insightSites.map((id, index) => ({
      changeId: index + 1,
      siteId: id,
      site: `${id}.example`,
      signal: {},
    })),
  },
});

describe("where messages lead to", () => {
  it("reads teams and sites once, however many messages there are", async () => {
    const database = createMigratedDatabase();
    const trace: SqliteD1Trace = { preparedSql: [], bindings: [] };
    try {
      database
        .prepare("INSERT INTO users (id, email, username) VALUES (?, ?, ?)")
        .run("user-1", "user1@example.test", "user1");
      database
        .prepare(
          "INSERT INTO teams (id, name, slug, owner_user_id) VALUES (?, ?, ?, ?)",
        )
        .run("team-1", "Team 1", "first", "user-1");
      const insert = database.prepare(
        "INSERT INTO sites (id, team_id, name, domain, project_slug) VALUES (?, ?, ?, ?, ?)",
      );
      insert.run("site-1", "team-1", "One", "one.example", "one");
      insert.run("site-2", "team-1", "Two", "two.example", "two");
      const env = { DB: createSqliteD1Database(database, trace) } as never;

      const report = message("team-1", "site-1");
      const places = await loadNotificationPlaces(env, [
        report,
        report,
        message("team-1", null, ["site-1", "site-2"]),
        message("gone", "gone"),
      ]);
      expect(places).toEqual({
        teams: { "team-1": "first" },
        sites: {
          "site-1": { teamId: "team-1", slug: "one" },
          "site-2": { teamId: "team-1", slug: "two" },
        },
      });
      expect(trace.preparedSql).toHaveLength(2);

      expect(await loadNotificationPlaces(env, [])).toEqual({
        teams: {},
        sites: {},
      });
      expect(trace.preparedSql).toHaveLength(2);
      // More than one statement can have parameters for.
      await loadNotificationPlaces(
        env,
        Array.from({ length: 95 }, (_, index) =>
          message("team-1", `site-${index}`),
        ),
      );
      expect(trace.preparedSql).toHaveLength(5);
    } finally {
      database.close();
    }
  });

  it("opens the site, its insights, or those of the team", () => {
    const places = {
      teams: { "team-1": "first" },
      sites: {
        "site-1": { teamId: "team-1", slug: "one" },
        "site-2": { teamId: "team-1", slug: "two" },
      },
    };
    const open = (of: ReturnType<typeof message>) =>
      notificationLinks(of as never, "en", places);
    expect(open(message("team-1", "site-1"))).toEqual({
      open: "/en/app/first/one",
      rules: "/en/app/first/notifications",
    });
    expect(open(message("team-1", null, ["site-2"])).open).toBe(
      "/en/app/first/two/insights",
    );
    expect(open(message("team-1", null, ["site-1", "site-2"])).open).toBe(
      "/en/app/first/manage/insights",
    );
    expect(open(message("team-1", "gone")).open).toBeNull();
    // It moved to another team, where this one may have the same name.
    expect(
      notificationLinks(message("team-1", "site-1") as never, "en", {
        ...places,
        sites: { "site-1": { teamId: "team-2", slug: "one" } },
      }).open,
    ).toBeNull();
    expect(open(message("gone", "site-1"))).toEqual({
      open: null,
      rules: null,
    });
    expect(
      notificationLinks(
        { ...message("team-1", null), type: "test" },
        "zh",
        places,
      ),
    ).toEqual({ open: "/zh/app/inbox", rules: null });
  });
});
