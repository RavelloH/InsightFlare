import { DEFAULT_DATA_LAYER } from "@insightflare/sdk-config/layer-plugins";
import { activePlugins } from "@insightflare/sdk-config/plugin-settings";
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

  it("leaves the names that plugins use to them", () => {
    const rules = (source: string, target: string) => ({
      rules: [{ source, target, fields: [] }],
    });
    const mapped = (source: string, target: string) => ({
      dataLayer: {
        ...DEFAULT_DATA_LAYER,
        mode: "mapped" as const,
        ...rules(source, target),
      },
    });
    const compile = (from: string, to: string, plugins: object) =>
      compileOrdinaryEventRules(
        { rules: [{ from, to, fields: [] }] },
        activePlugins(pluginSettings(plugins)),
      );
    const commerce = { layerName: "dataLayer", recordValue: true };
    for (const plugins of [
      { commerce },
      mapped("add_to_cart", "product"),
      mapped("view", "cart"),
      { customDom: rules("if:analytics:bookmark", "cart") },
    ])
      expect(() => compile("add_to_cart", "cart", plugins)).toThrow(
        OrdinaryEventRulesValidationError,
      );
    // The rules of a mode that is not in use claim nothing.
    const { dataLayer } = mapped("add_to_cart", "cart");
    expect(() =>
      compile("add_to_cart", "cart", {
        dataLayer: { ...dataLayer, mode: "auto" },
      }),
    ).not.toThrow();
    expect(
      compile("cta", "cta_public", { commerce }).isBridgeOwned("purchase"),
    ).toBe(true);
  });
});
