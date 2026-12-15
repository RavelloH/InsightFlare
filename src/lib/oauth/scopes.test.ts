import { describe, expect, it } from "vitest";

import {
  authorizationScopeHint,
  initialScopeSelection,
  normalizeScopeRequest,
  permissionDescription,
  permissionGroups,
  permissionLabels,
  scope,
  scopeDependencies,
  supported,
  updateScope,
  validScopeRequest,
  validScopes,
} from "./scopes";

describe("client scope hints", () => {
  it("recognizes safe bounded syntax without treating unknown scopes as grants", () => {
    expect(
      validScopeRequest("analytics:read custom:future analytics:read"),
    ).toBe(true);
    expect(validScopeRequest("")).toBe(true);
    for (const invalid of ["x\nadmin:read", 'x"y', "x\\y", "a".repeat(513)])
      expect(validScopeRequest(invalid)).toBe(false);
    expect(
      initialScopeSelection(
        ["analytics:read", "custom:future"],
        supported,
        false,
      ),
    ).toBe(scope);
    expect(validScopes("analytics:read custom:future")).toBe(false);
  });
  it("normalizes repeated hints while retaining unknown values and rejecting invalid syntax", () => {
    expect(normalizeScopeRequest("analytics:read analytics:read unknown")).toBe(
      "analytics:read unknown",
    );
    expect(normalizeScopeRequest("analytics:read\nanalysis:read")).toBeNull();
    expect(
      authorizationScopeHint(
        new URLSearchParams(
          "scope=analytics%3Aread&scope=analysis%3Aread+analytics%3Aread",
        ),
      ),
    ).toBe("analytics:read analysis:read");
    expect(authorizationScopeHint(new URLSearchParams())).toBe(scope);
    expect(validScopes("analytics:read analytics:read")).toBe(false);
  });
  it("uses the request only as an initial preset, with dependencies and role/resource boundaries", () => {
    expect(
      initialScopeSelection(
        ["journey:read", "analysis:write", "system:read"],
        supported,
        false,
      ),
    ).toBe(
      "analytics:read analysis:read journey:read analytics_detail:read analysis:write",
    );
    expect(
      initialScopeSelection(
        supported,
        ["analytics:read", "analysis:read"],
        true,
      ),
    ).toBe("analytics:read analysis:read");
    expect(
      initialScopeSelection(["analysis:write"], ["analytics:read"], true),
    ).toBe(scope);
    expect(initialScopeSelection(["system:read"], supported, true)).toBe(
      "analytics:read system:read",
    );
    expect(initialScopeSelection(["site:write"], supported, false)).toBe(
      "analytics:read site:read site:write",
    );
    expect(initialScopeSelection(["tracking:write"], supported, false)).toBe(
      "analytics:read tracking:read tracking:write",
    );
    expect(validScopes("analytics:read site:write")).toBe(false);
    expect(validScopes("analytics:read site:read site:write")).toBe(true);
    expect(validScopes("analytics:read tracking:read tracking:write")).toBe(
      true,
    );
  });
});

describe("localized OAuth permission presentation", () => {
  it("groups every supported permission exactly once and supplies four localized names", () => {
    const grouped = permissionGroups.flatMap((group) => [...group.scopes]);
    expect([...grouped].sort()).toEqual([...supported].sort());
    for (const key of grouped) {
      expect(permissionLabels[key]).toHaveLength(4);
      for (const label of permissionLabels[key]) expect(label).not.toBe(key);
    }
  });
  it("references the localized permission names for dependencies and combined access", () => {
    for (let locale = 0; locale < 4; locale++) {
      for (const [child, parent] of Object.entries(scopeDependencies)) {
        expect(
          permissionDescription(child as keyof typeof permissionLabels, locale),
        ).toContain(
          permissionLabels[parent as keyof typeof permissionLabels][locale],
        );
      }
      expect(permissionDescription("analytics_detail:read", locale)).toContain(
        permissionLabels["event_schema:read"][locale],
      );
      expect(permissionDescription(scope, locale)).toBeTruthy();
    }
  });
  it("shares all dependency rules for grant and manual client selectors", () => {
    for (const [child, parent] of Object.entries(scopeDependencies)) {
      const selected = updateScope(scope, child, true, supported);
      expect(selected.split(" ")).toEqual(
        expect.arrayContaining([scope, child, parent]),
      );
      expect(validScopes(selected)).toBe(true);
      expect(updateScope(selected, parent, false, supported)).toBe(scope);
      expect(updateScope(scope, child, true, [scope, child])).toBe(scope);
    }
    expect(updateScope(scope, scope, false, supported)).toBe(scope);
  });
});
