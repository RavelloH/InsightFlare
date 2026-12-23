import {
  type CommerceConfig,
  validCommerce,
} from "@insightflare/sdk-config/commerce-bridge";
import { validCustomDom } from "@insightflare/sdk-config/custom-dom";
import { validDataLayer } from "@insightflare/sdk-config/data-layer";
import { activePlugins } from "@insightflare/sdk-config/plugin-settings";
import type { TrackerFeatureSettings } from "@insightflare/sdk-config/settings";
import { describe, expect, it } from "vitest";

import { pluginSettings } from "@/test/plugins";

import {
  compileOrdinaryEventRules,
  OrdinaryEventRulesValidationError,
} from "./ordinary-event-rules";

const one = {
  from: "cta",
  to: "cta_public",
  fields: [
    {
      from: "plan",
      to: "tier",
      values: [{ from: "pro", to: "paid" }],
    },
  ],
};

describe("ordinary event projection", () => {
  it("projects only explicitly allowed literal values without claiming unrelated names", () => {
    const prepared = compileOrdinaryEventRules({ rules: [one] });
    const noisy = { plan: "pro", text: "not-declared" };
    expect(prepared.project("cta", noisy)).toEqual({
      name: "cta_public",
      properties: { tier: "paid" },
    });
    expect(prepared.project("cta", { plan: "PRO" })).toEqual({
      name: "cta_public",
      properties: {},
    });
    expect(prepared.project("cta", { plan: 13 })).toEqual({
      name: "cta_public",
      properties: {},
    });
    expect(prepared.project("other", noisy)).toEqual({
      name: "other",
      properties: noisy,
    });
    expect(prepared.project("cta_public", { tier: "unapproved" })).toBeNull();
    expect(
      compileOrdinaryEventRules({ rules: [] }).project("cta_public", noisy),
    ).toEqual({ name: "cta_public", properties: noisy });
  });

  it("rejects collisions, chains, reserved names and identity fields as one unit", () => {
    for (const rules of [
      [one, one],
      [one, { ...one, from: "different" }],
      [one, { ...one, from: one.to, to: "second" }],
      [one, { ...one, from: one.to, to: one.from }],
      [{ ...one, from: one.to }],
      [{ ...one, from: "#outbound_click" }],
      [{ ...one, to: "@purchase" }],
      [{ ...one, to: "all.*" }],
      [{ ...one, fields: [{ ...one.fields[0], to: "visitor_id" }] }],
      [{ ...one, fields: [{ ...one.fields[0], to: "constructor" }] }],
      [{ ...one, fields: [{ ...one.fields[0], to: "__proto__" }] }],
      [
        {
          ...one,
          fields: [
            { ...one.fields[0], to: "tier" },
            { ...one.fields[0], from: "tier", to: "membership" },
          ],
        },
      ],
      [
        {
          ...one,
          fields: [
            { ...one.fields[0], to: "tier" },
            { ...one.fields[0], from: "plan_two", to: "tier" },
          ],
        },
      ],
      [
        {
          ...one,
          fields: [
            {
              ...one.fields[0],
              values: [
                { from: "pro", to: "paid" },
                { from: "pro", to: "different" },
              ],
            },
          ],
        },
      ],
      [{ ...one, fields: [{ ...one.fields[0], expression: "x" }] }],
      Array.from({ length: 25 }, (_, index) => ({
        ...one,
        from: "f" + index,
        to: "t" + index,
      })),
    ])
      expect(() => compileOrdinaryEventRules({ rules })).toThrow(
        OrdinaryEventRulesValidationError,
      );
  });

  it("prevents overlap with normalized commerce, Data Layer and Custom DOM namespace settings", () => {
    const commerce = (targets: CommerceConfig["targets"]): CommerceConfig => ({
      targets,
      itemKeys: ["album"],
      categories: ["docs"],
      maxPerMinute: 10,
      quoteCurrency: false,
    });
    const dataLayer = (source: string, target: string) => ({
      maxPerMinute: 10,
      rules: [{ source, target, fields: [] }],
    });
    const featureSets: Partial<TrackerFeatureSettings>[] = [
      { commerce: commerce({ add_to_cart: "cta" }) },
      { commerce: commerce({ view_item: "cta_public" }) },
      { dataLayer: dataLayer("cta", "product") },
      { dataLayer: dataLayer("view_cart", "cta_public") },
      { customDom: dataLayer("if:analytics:bookmark", "cta_public") },
    ];
    for (const raw of featureSets) {
      if (raw.commerce) expect(validCommerce(raw.commerce)).toBe(true);
      if (raw.dataLayer) expect(validDataLayer(raw.dataLayer)).toBe(true);
      if (raw.customDom) expect(validCustomDom(raw.customDom)).toBe(true);
      const normalized = activePlugins(pluginSettings(raw));
      expect(() =>
        compileOrdinaryEventRules({ rules: [one] }, normalized),
      ).toThrow(OrdinaryEventRulesValidationError);
    }
    expect(
      compileOrdinaryEventRules(
        { rules: [one] },
        activePlugins(
          pluginSettings({
            commerce: commerce({ add_to_cart: "commerce_product" }),
            dataLayer: dataLayer("view_cart", "bridge_product"),
            customDom: dataLayer("if:analytics:bookmark", "cms_product"),
          }),
        ),
      ).isBridgeOwned("bridge_product"),
    ).toBe(true);
  });
});
