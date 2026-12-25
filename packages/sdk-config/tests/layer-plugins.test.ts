import { describe, expect, it } from "vitest";

import {
  DEFAULT_COMMERCE,
  DEFAULT_DATA_LAYER,
  isCommerceConfig,
  isCustomDomConfig,
  isDataLayerConfig,
  MAX_FIELDS,
  MAX_RULES,
} from "../src/layer-plugins";
import { pluginIssue, readPlugins } from "../src/plugin-settings";

const field = { from: "plan.name", to: "plan", type: "string" };
const rule = { source: "sign up", target: "注册", fields: [field] };
const mapped = (...rules: unknown[]) =>
  isDataLayerConfig({ ...DEFAULT_DATA_LAYER, mode: "mapped", rules });

describe("rules for the data layer", () => {
  it("accepts any event and property names a site may already use", () => {
    expect(isDataLayerConfig(DEFAULT_DATA_LAYER)).toBe(true);
    expect(isCommerceConfig(DEFAULT_COMMERCE)).toBe(true);
    expect(mapped(rule)).toBe(true);
    expect(mapped({ ...rule, source: "signup", target: "signup" })).toBe(true);
    // The site chose it, so it may be personal; the value is still cleaned.
    expect(
      mapped({ ...rule, fields: [{ ...field, from: "user.email" }] }),
    ).toBe(true);
    for (const values of [["pro"], ["Très bien", "2"]])
      expect(
        mapped({ ...rule, fields: [{ ...field, type: "enum", values }] }),
      ).toBe(true);
  });

  it.each(["#click", "@purchase", "gtm.js", "", " a", "a\n", "x".repeat(101)])(
    "refuses the event name %j",
    (name) => {
      expect(mapped({ ...rule, source: name })).toBe(false);
      expect(mapped({ ...rule, target: name })).toBe(false);
    },
  );

  it.each([
    { from: "" },
    { from: "a..b" },
    { from: "__proto__.a" },
    { from: "a b" },
    { to: "constructor" },
    { to: "1st" },
    { to: "a b" },
    { type: "count" },
    { type: "enum" },
    { type: "enum", values: [] },
    { type: "enum", values: ["a", "a"] },
    { values: ["a"] },
  ])("refuses the property %j", (part) => {
    expect(mapped({ ...rule, fields: [{ ...field, ...part }] })).toBe(false);
  });

  it("needs different names, and not too many", () => {
    const rules = (length: number) =>
      Array.from({ length }, (_, i) => ({
        ...rule,
        source: `s${i}`,
        target: `t${i}`,
      }));
    const fields = (length: number) =>
      Array.from({ length }, (_, i) => ({ ...field, to: `f${i}` }));
    expect(mapped()).toBe(false);
    expect(mapped(rule, { ...rule, target: "b" })).toBe(false);
    expect(mapped(rule, { ...rule, source: "b" })).toBe(false);
    expect(mapped({ ...rule, fields: [field, field] })).toBe(false);
    expect(mapped(...rules(MAX_RULES))).toBe(true);
    expect(mapped(...rules(MAX_RULES + 1))).toBe(false);
    expect(mapped({ ...rule, fields: fields(MAX_FIELDS) })).toBe(true);
    expect(mapped({ ...rule, fields: fields(MAX_FIELDS + 1) })).toBe(false);
  });
});

describe("rules for DOM events", () => {
  const dom = {
    source: "if:analytics:bookmark",
    target: "bookmark",
    fields: [field],
    fixed: { area: "docs", beta: true },
  };
  const accepts = (part: object) =>
    isCustomDomConfig({ rules: [{ ...dom, ...part }] });

  it("only listens to events meant for this", () => {
    expect(accepts({})).toBe(true);
    expect(accepts({ fixed: undefined })).toBe(true);
    for (const source of ["click", "if:analytics:", "if:analytics:*"])
      expect(accepts({ source })).toBe(false);
  });

  it("checks fixed properties", () => {
    for (const fixed of [
      null,
      { plan: "twice" },
      { "1": "a" },
      { area: 5 },
      { area: "" },
      Object.fromEntries("abcdefg".split("").map((name) => [name, true])),
    ])
      expect(accepts({ fixed }), JSON.stringify(fixed)).toBe(false);
  });

  it("keeps the rules of the first version", () => {
    const { customDom } = readPlugins({
      customDom: {
        version: 1,
        enabled: true,
        config: {
          maxPerMinute: 5,
          rules: [
            {
              ...dom,
              fields: [
                { from: "count", to: "count", type: "count", max: 8 },
                { from: "on", to: "on", type: "boolean" },
              ],
            },
          ],
        },
      },
    });
    expect(customDom).toEqual({
      version: 2,
      enabled: true,
      config: {
        rules: [
          {
            ...dom,
            fields: [
              { from: "count", to: "count", type: "number" },
              { from: "on", to: "on", type: "boolean" },
            ],
          },
        ],
      },
    });
    expect(pluginIssue("customDom", customDom)).toBeUndefined();
  });
});
