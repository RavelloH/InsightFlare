import { describe, expect, it } from "vitest";

import {
  authorizationScopeHint,
  initialScopeSelection,
  normalizeScopeRequest,
  scope,
  supported,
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
  });
});
