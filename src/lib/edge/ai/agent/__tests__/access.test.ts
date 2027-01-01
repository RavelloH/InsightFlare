import { describe, expect, it } from "vitest";

import { agentPrincipal, readAgentSites } from "@/lib/edge/ai/agent/access";
import { analyticsFilterFieldsForPrincipal } from "@/lib/edge/analytics/contract/filter-access";
import { permitted } from "@/lib/oauth/scopes";

import { BLOG, createWorld, OTHER, SHOP, SITES } from "./world";

describe("readAgentSites", () => {
  const { db, env } = createWorld();
  const namesOf = async (userId: string) =>
    (await readAgentSites(env, userId))?.map(({ name }) => name);

  it("gives owners all sites of their teams", async () => {
    expect(await readAgentSites(env, "owner")).toEqual([BLOG, SHOP, OTHER]);
  });

  it("gives members what was given to them", async () => {
    expect(await namesOf("member")).toEqual(["Blog"]);
    db.exec("UPDATE team_members SET site_ids_json = '[]'");
    expect(await namesOf("member")).toEqual(["Blog", "Shop"]);
    db.exec(
      `UPDATE team_members SET site_ids_json = '["${BLOG.id}"]', role = 'admin'`,
    );
    expect(await namesOf("member")).toEqual(["Blog", "Shop"]);
  });

  it("tells who may add to a site", async () => {
    const manage = async (userId: string) =>
      new Set(
        (await readAgentSites(env, userId))!.map(({ canManage }) => canManage),
      );
    expect(await manage("owner")).toEqual(new Set([true]));
    expect(await manage("member")).toEqual(new Set([true]));
    db.exec("UPDATE team_members SET role = 'member'");
    expect(await manage("member")).toEqual(new Set([false]));
  });

  it("gives nothing to others and everything to administrators", async () => {
    expect(await namesOf("stranger")).toEqual([]);
    expect(await namesOf("nobody")).toBeUndefined();
    db.exec("UPDATE users SET system_role = 'admin' WHERE id = 'stranger'");
    expect(await namesOf("stranger")).toHaveLength(3);
  });
});

describe("agentPrincipal", () => {
  it("may filter by event key, which no grant can be given", () => {
    const { scopes } = agentPrincipal("owner", SHOP.teamId, SITES, false);
    expect(
      analyticsFilterFieldsForPrincipal({ kind: "oauth", scopes }),
    ).toContain("event.key");
    const granted = permitted(scopes.join(" "), "owner", "admin");
    expect(granted).toContain("analytics:read");
    expect(
      analyticsFilterFieldsForPrincipal({ kind: "oauth", scopes: granted }),
    ).not.toContain("event.key");
  });

  it("may filter by regions, cities and properties only when shared", () => {
    for (const details of [false, true]) {
      const { scopes } = agentPrincipal("owner", SHOP.teamId, SITES, details);
      const fields = analyticsFilterFieldsForPrincipal({
        kind: "oauth",
        scopes,
      });
      for (const field of ["geo.region", "geo.city", "event.payload"])
        expect(fields.has(field), field).toBe(details);
      expect(fields.has("visitor.id")).toBe(false);
      expect(fields.has("session.id")).toBe(false);
    }
  });

  it("is limited to the sites of one team, and never to none", () => {
    expect(agentPrincipal("owner", OTHER.teamId, SITES, false)).toMatchObject({
      kind: "oauth",
      teamId: OTHER.teamId,
      siteIds: [OTHER.id],
    });
    // Without sites a grant reads nothing, unlike a key.
    expect(agentPrincipal("owner", "elsewhere", SITES, false)).toMatchObject({
      kind: "oauth",
      siteIds: [],
    });
  });
});
