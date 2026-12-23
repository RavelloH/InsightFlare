import {
  acceptsCommerce,
  validCommerce,
} from "@insightflare/sdk-config/commerce-bridge";
import { expect, it } from "vitest";
const cfg = {
  itemKeys: ["book"],
  categories: ["docs"],
  targets: { view_item: "view_item", begin_checkout: "checkout_intent" },
  quoteCurrency: "JPY",
  maxPerMinute: 5,
};
it("checks actual supported currencies, targets, bounds and per-site public lists", () => {
  expect(validCommerce(cfg)).toBe(true);
  for (const v of [
    { quoteCurrency: "FAK" },
    { targets: { purchase: "@purchase" } },
    { targets: { view_item: "#view" } },
    { maxPerMinute: 0 },
    { itemKeys: ["book", "book"] },
  ])
    expect(validCommerce({ ...cfg, ...v })).toBe(false);
  expect(acceptsCommerce(cfg, "view_item", { itemKey: "book" })).toBe(true);
  expect(acceptsCommerce(cfg, "view_item", { itemKey: "email@server" })).toBe(
    false,
  );
  expect(
    acceptsCommerce(cfg, "checkout_intent", {
      currency: "JPY",
      quotedValueMinor: 134,
      itemCount: 2,
    }),
  ).toBe(true);
  for (const properties of [
    { orderId: "ABC" },
    { currency: "JPY" },
    { currency: "JPY", quotedValueMinor: 4.5 },
    { quotedValueMinor: 12 },
    { itemCount: 10001 },
    { itemKey: "book" },
  ])
    expect(acceptsCommerce(cfg, "checkout_intent", properties)).toBe(false);
});
