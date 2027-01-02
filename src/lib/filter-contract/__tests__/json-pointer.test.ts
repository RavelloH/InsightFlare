import { describe, expect, it } from "vitest";

import {
  decodeJsonPointerSegments,
  projectJsonPointerValue,
  resolveJsonPointerValues,
} from "@/lib/filter-contract/json-pointer";

describe("shared JSON Pointer wildcard traversal and projection", () => {
  it("decodes RFC 6901 segments and rejects malformed pointers", () => {
    expect(decodeJsonPointerSegments("/")).toEqual([]);
    expect(decodeJsonPointerSegments("/items/*/a~1b/~0tag/01")).toEqual([
      "items",
      "*",
      "a/b",
      "~tag",
      "01",
    ]);
    expect(() => decodeJsonPointerSegments("items/0")).toThrow(
      "missing leading slash",
    );
    expect(() => decodeJsonPointerSegments("/bad~2escape")).toThrow(
      "Invalid JSON pointer escape",
    );
  });

  it("expands array wildcards in index order while preserving literal '*' object keys", () => {
    const payload = {
      "*": "root-star",
      items: [{ sku: "A" }, { sku: "B" }],
      orders: [
        { items: [] },
        { items: [{ other: 1 }, { sku: "C" }, { sku: "D" }] },
      ],
      obj: { "*": { sku: "OBJ-STAR" } },
      sparse: Array.from({ length: 12 }, (_, idx) =>
        idx === 2 ? { sku: "IDX-2" } : idx === 10 ? { sku: "IDX-10" } : {},
      ),
    };

    expect(resolveJsonPointerValues(undefined, "/items/*/sku")).toEqual([]);
    expect(resolveJsonPointerValues(payload, "/items/*/sku")).toEqual([
      "A",
      "B",
    ]);
    expect(projectJsonPointerValue(payload, "/items/*/sku")).toEqual({
      found: true,
      value: "A",
    });
    expect(projectJsonPointerValue(payload, "/items/1/sku")).toEqual({
      found: true,
      value: "B",
    });
    expect(projectJsonPointerValue(payload, "/items/01/sku")).toEqual({
      found: false,
    });
    expect(projectJsonPointerValue(payload, "/items/99/sku")).toEqual({
      found: false,
    });
    expect(resolveJsonPointerValues(payload, "/orders/*/items/*/sku")).toEqual([
      "C",
      "D",
    ]);
    expect(projectJsonPointerValue(payload, "/orders/*/items/*/sku")).toEqual({
      found: true,
      value: "C",
    });
    expect(projectJsonPointerValue(payload, "/*")).toEqual({
      found: true,
      value: "root-star",
    });
    expect(projectJsonPointerValue(payload, "/obj/*/sku")).toEqual({
      found: true,
      value: "OBJ-STAR",
    });
    expect(projectJsonPointerValue(payload, "/sparse/*/sku")).toEqual({
      found: true,
      value: "IDX-2",
    });
    expect(
      projectJsonPointerValue(
        { items: [{ sku: null }, { sku: "B" }] },
        "/items/*/sku",
      ),
    ).toEqual({
      found: true,
      value: null,
    });
    expect(projectJsonPointerValue({ items: [] }, "/items/*/sku")).toEqual({
      found: false,
    });
    expect(
      projectJsonPointerValue({ items: "not-an-array" }, "/items/*/sku"),
    ).toEqual({
      found: false,
    });
    expect(projectJsonPointerValue({ items: null }, "/items/*/sku")).toEqual({
      found: false,
    });
  });
});
