import { brotliCompressSync, gzipSync } from "node:zlib";
import { it, expect } from "vitest";
import { load } from "./harness";
const commerce = {
  targets: { view_item: "product_view", begin_checkout: "checkout_intent" },
  categories: ["books"],
  itemKeys: ["guide"],
  quoteCurrency: "USD",
  maxPerMinute: 10,
};
it("is absent from unselected scripts", () => {
  const t = load([]);
  try {
    expect(t.code).not.toContain("reportCommerce");
    expect(t.api().reportCommerce).toBeUndefined();
  } finally {
    t.win.close();
  }
});
it("collects only ordinary public item intent or a single aggregate quote, never orders or trusted revenue", async () => {
  const t = load(["commerce"], { config: { commerce } });
  try {
    const input = {
      items: [{ private: "test" }],
      orderId: "private",
      category: "books",
      currency: "USD",
      quotedValueMinor: 125,
      itemCount: 2,
    };
    expect(t.api().reportCommerce("begin_checkout", input)).toBe(true);
    expect(t.api().reportCommerce("begin_checkout", input)).toBe(false);
    expect(t.api().reportCommerce("view_item", { category: "private" })).toBe(
      false,
    );
    expect(t.api().reportCommerce("@purchase", input)).toBe(false);
    expect(
      t.api().reportCommerce("view_item", {
        itemKey: "guide",
        get currency() {
          throw new Error("private");
        },
      }),
    ).toBe(true);
    const rows = await t.records();
    expect(rows.map((v: { name: string }) => v.name)).toEqual([
      "checkout_intent",
      "product_view",
    ]);
    expect(rows[0].properties).toEqual({
      currency: "USD",
      quotedValueMinor: 125,
      itemCount: 2,
    });
    expect(rows[1].properties).toEqual({ itemKey: "guide" });
    expect(JSON.stringify(rows)).not.toContain("private");
  } finally {
    t.win.close();
  }
});
it("default settings omit amounts, even if the caller supplies them", async () => {
  const t = load(["commerce"], {
    config: { commerce: { ...commerce, quoteCurrency: false } },
  });
  try {
    expect(
      t.api().reportCommerce("begin_checkout", {
        quotedValueMinor: 55,
        currency: "USD",
      }),
    ).toBe(true);
    expect((await t.records())[0].properties).toEqual({});
    t.api().setMode("disabled");
    expect(t.api().reportCommerce("begin_checkout", {})).toBe(false);
  } finally {
    t.win.close();
  }
});
it("measures four actually assembled scripts and verifies independently omitted adapter/config", () => {
  const dataLayer = {
    rules: [{ source: "sign_up", target: "signup_intent", fields: [] }],
    maxPerMinute: 20,
  };
  for (const features of [
    [],
    ["dataLayer"],
    ["commerce"],
    ["dataLayer", "commerce"],
  ] as const) {
    const t = load([...features], { config: { commerce, dataLayer } });
    try {
      const b = Buffer.from(t.code);
      console.info(
        "MAPPING_BYTES",
        JSON.stringify({
          features,
          raw: b.length,
          gzip: gzipSync(b, { level: 9 }).length,
          br: brotliCompressSync(b).length,
        }),
      );
      expect(t.code.includes("reportDataLayer")).toBe(
        features.some((x) => x === "dataLayer"),
      );
      expect(t.code.includes("reportCommerce")).toBe(
        features.some((x) => x === "commerce"),
      );
      expect(t.code.includes("signup_intent")).toBe(
        features.some((x) => x === "dataLayer"),
      );
      expect(t.code.includes("checkout_intent")).toBe(
        features.some((x) => x === "commerce"),
      );
    } finally {
      t.win.close();
    }
  }
});
