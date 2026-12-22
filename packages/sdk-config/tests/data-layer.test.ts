import {
  acceptsDataLayer,
  validDataLayer,
} from "@insightflare/sdk-config/data-layer";
import { describe, expect, it } from "vitest";
const rule = {
    source: "sign_up",
    target: "signup_intent",
    fields: [
      {
        from: "method",
        to: "method",
        type: "enum" as const,
        values: ["email", "social"],
      },
    ],
  },
  cfg = { maxPerMinute: 10, rules: [rule] };
describe("site-owned ordinary event projection", () => {
  it("accepts safe mappings, including count-only events", () => {
    expect(validDataLayer(cfg)).toBe(true);
    expect(validDataLayer({ ...cfg, rules: [{ ...rule, fields: [] }] })).toBe(
      true,
    );
  });
  it.each([
    "@purchase",
    "#custom",
    "constructor",
    "__proto__",
    "valid\n",
    "one.two",
  ])("rejects target %j", (target) =>
    expect(validDataLayer({ ...cfg, rules: [{ ...rule, target }] })).toBe(
      false,
    ),
  );
  it.each([
    "ga_client_id",
    "phone",
    "orderId",
    "__proto__",
    "constructor",
    "access_token",
  ])("rejects sensitive/unusable field %s", (from) =>
    expect(
      validDataLayer({
        ...cfg,
        rules: [{ ...rule, fields: [{ ...rule.fields[0], from }] }],
      }),
    ).toBe(false),
  );
  it("rejects duplicate, chained and unbounded rules", () => {
    for (const rules of [
      [rule, rule],
      [rule, { ...rule, source: rule.target, target: "further" }],
      Array(30).fill(rule),
    ])
      expect(validDataLayer({ ...cfg, rules })).toBe(false);
  });
  it("enforces current public enum and closed output on the Worker", () => {
    expect(acceptsDataLayer(cfg, rule.target, { method: "email" })).toBe(true);
    for (const v of [{ method: "X" }, { extra: "Y" }, null])
      expect(acceptsDataLayer(cfg, rule.target, v)).toBe(false);
    expect(acceptsDataLayer(false, rule.target, {})).toBe(false);
  });
});
