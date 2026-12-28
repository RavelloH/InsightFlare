import { describe, expect, it } from "vitest";

import { shareSiteAccess } from "@/lib/mcp/user-dispatch";

const site = (id: string, teamId: string, scopes: string[]) => ({
  id,
  name: id.toUpperCase(),
  domain: id + ".example.org",
  teamId,
  scopes,
});
const read = ["analytics:read"];
const write = ["analytics:read", "analysis:read", "analysis:write"];

describe("site discovery", () => {
  it("states access shared by every site once", () => {
    expect(
      shareSiteAccess([site("a", "t", write), site("b", "t", [...write])]),
    ).toEqual({
      everySite: { teamId: "t", scopes: write },
      sites: [
        { id: "a", name: "A", domain: "a.example.org" },
        { id: "b", name: "B", domain: "b.example.org" },
      ],
    });
  });

  it("keeps on each site what differs between them", () => {
    const scopesDiffer = shareSiteAccess([
      site("a", "t", write),
      site("b", "t", read),
    ]);
    expect(scopesDiffer.everySite).toEqual({ teamId: "t" });
    expect(scopesDiffer.sites).toMatchObject([
      { id: "a", scopes: write },
      { id: "b", scopes: read },
    ]);

    const teamsDiffer = shareSiteAccess([
      site("a", "t", read),
      site("b", "u", read),
    ]);
    expect(teamsDiffer.everySite).toEqual({ scopes: read });
    expect(teamsDiffer.sites).toMatchObject([
      { id: "a", teamId: "t" },
      { id: "b", teamId: "u" },
    ]);

    const sites = [site("a", "t", read), site("b", "u", write)];
    expect(shareSiteAccess(sites)).toEqual({ sites });
  });

  it("returns no shared access for an empty page", () => {
    expect(shareSiteAccess([])).toEqual({ sites: [] });
  });
});
