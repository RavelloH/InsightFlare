import { describe, expect, it, vi } from "vitest";

import { compileIngestPathRules, prepareIngestPath } from "./path-rules";

describe("server-only path normalization rules", () => {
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

  it("matches a single bounded decimal segment, using exact rules first", () => {
    const normalize = compileIngestPathRules({
      pathAliases: [{ from: "/products/404", to: "/unlisted" }],
      numericPathRules: [{ from: "/products/{id}", to: "/products/:id" }],
    });
    expect(normalize("/products/001")).toBe("/products/:id");
    expect(normalize("/products/123456789012345678")).toBe("/products/:id");
    expect(normalize("/products/404")).toBe("/unlisted");
    expect(normalize("/products/404", "exact-only")).toBe("/unlisted");
    expect(normalize("/products/123", "exact-only")).toBe("/products/123");
    for (const path of [
      "/Products/1",
      "/products/1234567890123456789",
      "/products/１２３",
      "/products/%31",
      "/products/1/child",
      "/products/1/",
      "/products/1?data=not-a-path",
      "/products/1\n",
      "/products/../1",
      "/products/:id",
    ])
      expect(normalize(path)).toBe(path);

    const normalizeNested = compileIngestPathRules({
      pathAliases: [],
      numericPathRules: [{ from: "/product/{id}/reviews/", to: "/reviews" }],
    });
    expect(normalizeNested("/product/102/reviews/")).toBe("/reviews");
    expect(normalizeNested("/product/102/reviews")).toBe(
      "/product/102/reviews",
    );
  });

  it("rejects ambiguous numeric captures, overlaps, chains and shared budget excess", () => {
    for (const from of [
      "/products/{id}/{id}",
      "/products/a{id}",
      "/products/{slug}",
      "/products/{id}/../a",
      "/products/%31/{id}",
      "https://site.example/{id}",
    ])
      expect(() =>
        compileIngestPathRules({
          pathAliases: [],
          numericPathRules: [{ from, to: "/products/:id" }],
        }),
      ).toThrow();

    for (const numericPathRules of [
      [
        { from: "/{id}/123", to: "/one" },
        { from: "/123/{id}", to: "/two" },
      ],
      [
        { from: "/x/{id}", to: "/y/001" },
        { from: "/y/{id}", to: "/done" },
      ],
      [{ from: "/x/{id}", to: "/x/123" }],
      [{ from: "/x/{id}", to: "/exact" }],
      [{ from: "/numeric/{id}", to: "/done" }],
    ])
      expect(() =>
        compileIngestPathRules({
          pathAliases: [{ from: "/exact", to: "/numeric/123" }],
          numericPathRules,
        }),
      ).toThrow();

    expect(() =>
      compileIngestPathRules({
        pathAliases: Array.from({ length: 64 }, (_, i) => ({
          from: "/source/" + i,
          to: "/fixed",
        })),
        numericPathRules: [{ from: "/number/{id}", to: "/numbers" }],
      }),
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
