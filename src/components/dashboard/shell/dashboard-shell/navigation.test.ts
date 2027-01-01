import { describe, expect, it } from "vitest";

import {
  normalizeLocalePath,
  parseActiveTeamSlugFromPath,
  parseSidebarRouteState,
} from "./navigation";

describe("the page of conversations", () => {
  it("belongs to the user and not to a team", () => {
    for (const path of ["/en/app/conversations", "/en/app/conversations/c1"]) {
      expect(parseActiveTeamSlugFromPath(path, [])).toBe("");
      expect(parseSidebarRouteState(path, "")).toMatchObject({
        mode: "root",
        activeRootSectionKey: "conversations",
      });
    }
  });
});

describe("normalizeLocalePath", () => {
  it("strips the Traditional Chinese locale prefix", () => {
    expect(normalizeLocalePath("/zh-tw/app/team/site")).toBe("/app/team/site");
  });

  it("continues to strip existing locale prefixes", () => {
    expect(normalizeLocalePath("/zh/app/team/site")).toBe("/app/team/site");
    expect(normalizeLocalePath("/en/app/team/site")).toBe("/app/team/site");
    expect(normalizeLocalePath("/ja/app/team/site")).toBe("/app/team/site");
  });
});
