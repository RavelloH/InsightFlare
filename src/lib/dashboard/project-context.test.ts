import { describe, expect, it } from "vitest";

import { toProjectContext } from "@/lib/dashboard/project-context";
import type {
  DashboardTeamContext,
  SiteWithSlug,
} from "@/lib/dashboard/server";
import { dashboardSiteContext } from "@/lib/dashboard/site-context";
import {
  createProjectSlug,
  getProjectSlug,
  normalizeExplicitProjectSlug,
} from "@/lib/project-slug";

function site(
  input: Partial<SiteWithSlug> & Pick<SiteWithSlug, "id" | "slug">,
): SiteWithSlug {
  return {
    id: input.id,
    teamId: input.teamId ?? "team-1",
    name: input.name ?? "Project",
    domain: input.domain ?? "",
    projectSlug: input.projectSlug,
    projectType: input.projectType,
    publicEnabled: input.publicEnabled ?? false,
    publicSlug: input.publicSlug ?? null,
    createdAt: input.createdAt ?? 1,
    updatedAt: input.updatedAt ?? 1,
    slug: input.slug,
  };
}

describe("Project slug and context", () => {
  it("prefers a persisted private slug and keeps the legacy fallback for old data", () => {
    expect(
      getProjectSlug({
        id: "site-12345678",
        domain: "changed.example.com",
        projectSlug: "stable-project",
      }),
    ).toBe("stable-project");
    expect(getProjectSlug({ id: "site-1", domain: "Docs.Example.com" })).toBe(
      "docs-example-com",
    );
    expect(getProjectSlug({ id: "12345678-rest", domain: "" })).toBe(
      "12345678",
    );
  });

  it("creates name-based slugs and normalizes explicit edits", () => {
    expect(createProjectSlug("My Project / API", "12345678-rest")).toBe(
      "my-project-api",
    );
    expect(createProjectSlug("分析项目", "12345678-rest")).toBe("12345678");
    expect(normalizeExplicitProjectSlug("  My Project  ")).toBe("my-project");
    expect(normalizeExplicitProjectSlug("---")).toBeNull();
    expect(normalizeExplicitProjectSlug("x".repeat(256))).toBeNull();
  });

  it("does not let project creation or edits shadow static team routes", () => {
    for (const path of [
      "Account",
      "API Keys",
      "Dashboards",
      "Manage",
      "Members",
      "Notifications",
      "Public Links",
      "Settings",
      "Widgets",
    ]) {
      expect(normalizeExplicitProjectSlug(path)).toBeNull();
      expect(createProjectSlug(path, "12345678-rest")).toBe(
        path.toLowerCase().replaceAll(" ", "-") + "-project",
      );
    }
    expect(
      getProjectSlug({
        id: "existing-site",
        domain: "settings",
        projectSlug: "settings",
      }),
    ).toBe("settings");
  });

  it("normalizes empty display domains and resolves IDs before colliding slugs", () => {
    const idOwner = site({
      id: "site-1",
      slug: "site-1",
      projectSlug: "project-one",
      domain: "",
    });
    const slugOwner = site({
      id: "site-2",
      slug: "site-1",
      projectSlug: "site-1",
      domain: "example.com",
      projectType: "app",
    });
    const team = {
      user: {} as DashboardTeamContext["user"],
      teams: [],
      teamGroups: {} as DashboardTeamContext["teamGroups"],
      activeTeam: {} as DashboardTeamContext["activeTeam"],
      sites: [idOwner, slugOwner],
      unreadAttentionCount: 0,
    } satisfies DashboardTeamContext;

    const context = dashboardSiteContext(team, "site-1");
    expect(context?.activeSite.id).toBe("site-1");
    expect(context?.project).toMatchObject({
      id: "site-1",
      siteId: "site-1",
      slug: "project-one",
      domain: null,
      type: "web",
    });
    expect(toProjectContext(slugOwner)).toMatchObject({
      domain: "example.com",
      type: "app",
    });
  });

  it("does not resolve a slug outside the authorized team read model", () => {
    const team = {
      user: {} as DashboardTeamContext["user"],
      teams: [],
      teamGroups: {} as DashboardTeamContext["teamGroups"],
      activeTeam: {} as DashboardTeamContext["activeTeam"],
      sites: [site({ id: "site-1", slug: "owned-project" })],
      unreadAttentionCount: 0,
    } satisfies DashboardTeamContext;

    expect(dashboardSiteContext(team, "other-team-project")).toBeNull();
  });
});
