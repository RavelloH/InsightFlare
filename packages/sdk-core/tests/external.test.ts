import {
  cleanCommerce,
  isCommerceEvent,
} from "@insightflare/sdk-core/commerce";
import {
  cleanEventName,
  cleanExternal,
  cleanExternalFields,
  EXTERNAL_MAX_FIELDS,
  mapFields,
} from "@insightflare/sdk-core/external";
import { describe, expect, it } from "vitest";

describe("events from a data layer", () => {
  it("keeps the names of the site", () => {
    expect(cleanEventName(" Sign Up ")).toBe("Sign Up");
    expect(cleanEventName("注册")).toBe("注册");
    for (const name of [
      "gtm.js",
      "#404",
      "@purchase",
      "",
      5,
      "a@b.co",
      "a\u0000",
      "x".repeat(101),
    ])
      expect(cleanEventName(name), String(name)).toBeUndefined();
  });

  it.each([
    ["plan", "pro"],
    ["sort-by", "price/asc"],
    ["depth", 75],
    ["trial", false],
    ["paid", true],
    ["page_type", "article"],
    ["tokenized.x", undefined, "abc"],
    ["user_id", undefined, "7"],
    ["userEmail", undefined, "x"],
    ["clientId", undefined, 5],
    ["id", undefined, 5],
    ["full name", undefined, "x"],
    ["fullName", undefined, "Ann"],
    ["ip", undefined, "x"],
    ["note", undefined, "Hello world"],
    ["note", undefined, "a@b.co"],
    ["host", undefined, "192.168.0.1"],
    ["contact", undefined, 13800138000],
    ["ratio", undefined, NaN],
    ["nested", undefined, { a: 1 }],
    ["list", undefined, [1]],
    ["nothing", undefined, null],
  ])("%s: %j", (name, kept, value: unknown = kept) => {
    expect(cleanExternal(name, value)).toBe(kept);
  });

  it("names what it leaves out, but not the settings of other tools", () => {
    const dropped: string[] = [];
    const many = Object.fromEntries(
      Array.from({ length: 12 }, (_, i) => ["f" + i, i]),
    );
    const fields = cleanExternalFields(
      { event: "x", send_to: "G-1", eventCallback() {}, email: "a", ...many },
      (name) => dropped.push(name),
    );
    expect(Object.keys(fields)).toHaveLength(EXTERNAL_MAX_FIELDS);
    expect(dropped).toEqual(["email", "f10", "f11"]);
    expect(cleanExternalFields(fields)).toEqual(fields);
  });

  it("takes only what the rules ask for", () => {
    const fields = [
      { from: "plan.name", to: "plan", type: "enum" as const, values: ["pro"] },
      { from: "items.0.price", to: "price", type: "number" as const },
      { from: "user.email", to: "contact", type: "string" as const },
      { from: "toString", to: "method", type: "string" as const },
      { from: "ok", to: "ok", type: "boolean" as const },
    ];
    const data = {
      plan: { name: "pro" },
      items: [{ price: 5 }],
      user: { email: "a@b.co" },
      ok: "true",
      extra: 1,
    };
    const result = mapFields(data, fields);
    expect(result).toEqual({ plan: "pro", price: 5 });
    // The collector checks the result under its new names.
    expect(mapFields({ ...result, extra: 1 }, fields, true)).toEqual(result);
    expect(mapFields({ plan: "forged" }, fields, true)).toEqual({});
  });
});

describe("shop events", () => {
  it("knows the events of GA4", () => {
    expect(isCommerceEvent("purchase")).toBe(true);
    expect(isCommerceEvent("@purchase")).toBe(false);
  });

  it("reads the names of GA4 and its own, and changes nothing twice", () => {
    const input = {
      transaction_id: "T-1",
      value: "19.90",
      currency: " eur ",
      items: [
        {
          item_id: 1234567890123,
          item_name: " Shirt ",
          item_category: "Clothes",
          price: "9.95",
          quantity: 2,
          coupon: "X",
        },
        { item_brand: "only this" },
        null,
      ],
    };
    const result = cleanCommerce(input, true);
    expect(result).toEqual({
      itemCount: 4,
      value: 19.9,
      currency: "EUR",
      items: [
        {
          id: "1234567890123",
          name: "Shirt",
          category: "Clothes",
          price: 9.95,
          quantity: 2,
        },
      ],
    });
    expect(cleanCommerce({ ...result }, true)).toEqual(result);
    expect(JSON.stringify(cleanCommerce(input, false))).not.toMatch(
      /value|price|currency/,
    );
  });

  it("leaves out what is no amount, and long lists", () => {
    expect(
      cleanCommerce({ value: -5, currency: "euro", items: "none" }, true),
    ).toEqual({});
    const items = Array.from({ length: 25 }, (_, i) => ({ id: i }));
    const { itemCount, items: kept } = cleanCommerce({ items }, true);
    expect([itemCount, kept?.length]).toEqual([25, 10]);
  });
});
