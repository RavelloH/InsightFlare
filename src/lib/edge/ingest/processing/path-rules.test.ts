import { describe, expect, it, vi } from "vitest";

import { compileIngestPathRules, prepareIngestPath } from "./path-rules";

describe("server-only exact path alias rules", () => {
  it("snapshots immutable, idempotent normalization without changing unmatched paths", () => {
    const input = { pathAliases: [{ from: "/docs/v1", to: "/docs" }] };
    const normalize = compileIngestPathRules(input);
    input.pathAliases[0].to = "/wrong";
    expect(normalize("/docs/v1")).toBe("/docs");
    expect(normalize(normalize("/docs/v1"))).toBe("/docs");
    expect(normalize("/Docs/v1")).toBe("/Docs/v1");
    expect(normalize("/docs/v1/child")).toBe("/docs/v1/child");
    expect(compileIngestPathRules({ pathAliases: [] })("/a")).toBe("/a");
  });

  it("rejects duplicate sources, chains, cycles and chains in reversed rule order", () => {
    for (const pathAliases of [
      [
        { from: "/a", to: "/b" },
        { from: "/a", to: "/c" },
      ],
      [
        { from: "/a", to: "/b" },
        { from: "/b", to: "/c" },
      ],
      [
        { from: "/b", to: "/c" },
        { from: "/a", to: "/b" },
      ],
      [
        { from: "/a", to: "/b" },
        { from: "/b", to: "/a" },
      ],
      [{ from: "/a", to: "/a" }],
    ])
      expect(() => compileIngestPathRules({ pathAliases })).toThrow();
  });

  it("rejects ambiguous routes, URLs, encoded and raw sensitive decorations, and excess rules", () => {
    for (const from of [
      "//foreign.test/a",
      "/a//b",
      "/a/../b",
      "/a/./b",
      "/a%2Fb",
      "/a?email=fixture",
      "/a#private",
      "/a\\b",
      "https://foreign.test/a",
      "/a\n",
      "/" + "a".repeat(512),
    ])
      expect(() =>
        compileIngestPathRules({ pathAliases: [{ from, to: "/b" }] }),
      ).toThrow();
    expect(() =>
      compileIngestPathRules({
        pathAliases: Array.from({ length: 65 }, (_, i) => ({
          from: "/" + i,
          to: "/shared",
        })),
      }),
    ).toThrow();
    expect(() =>
      compileIngestPathRules({
        pathAliases: [{ from: "/a", to: "/b", execute: "return true" }],
      }),
    ).toThrow();
    expect(() =>
      compileIngestPathRules({ pathAliases: [], execute: () => true }),
    ).toThrow();
  });

  it("checks both original and normalized policy boundaries", () => {
    const normalize = compileIngestPathRules({
      pathAliases: [
        { from: "/private", to: "/ok" },
        { from: "/public", to: "/restricted" },
      ],
    });
    const guard = vi.fn(
      (path: string) => path !== "/private" && path !== "/restricted",
    );
    expect(prepareIngestPath("/private", guard, normalize)).toBeNull();
    expect(guard.mock.calls).toEqual([["/private"]]);
    guard.mockClear();
    expect(prepareIngestPath("/public", guard, normalize)).toBeNull();
    expect(guard.mock.calls).toEqual([["/public"], ["/restricted"]]);
    expect(prepareIngestPath("/ok", guard, normalize)).toBe("/ok");
  });
});
