import {
  isLosslessSafeIntegerToken,
  parseStrictJsonObject,
} from "@insightflare/sdk-core/strict-json";
import { describe, expect, it } from "vitest";

const limits = { maxBytes: 1024, maxNodes: 50, maxDepth: 6 };

describe("parseStrictJsonObject", () => {
  it("parses objects preserving member order and own __proto__ keys", () => {
    const result = parseStrictJsonObject(
      ' { "b" : 1, "a": [true,false,null,"x\\u0041"], "__proto__": {"k": -0.5e1}, "": {} } ',
      limits,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(Object.keys(result.value)).toEqual(["b", "a", "__proto__", ""]);
    expect(Object.getPrototypeOf(result.value)).toBe(Object.prototype);
    expect(JSON.stringify(result.value)).toBe(
      '{"b":1,"a":[true,false,null,"xA"],"__proto__":{"k":-5},"":{}}',
    );
    expect(result.nodeCount).toBe(10);
    expect(result.numberToken(result.value, "b")).toBe("1");
    expect(result.numberToken(result.value, "a")).toBeUndefined();
    const proto = result.value.__proto__ as object;
    expect(result.numberToken(proto, "k")).toBe("-0.5e1");
  });

  it("rejects duplicate keys at any depth", () => {
    expect(parseStrictJsonObject('{"a":1,"a":2}', limits)).toEqual({
      ok: false,
      error: "event_payload_duplicate_key",
    });
    expect(parseStrictJsonObject('{"a":{"x":1,"\\u0078":2}}', limits)).toEqual({
      ok: false,
      error: "event_payload_duplicate_key",
    });
  });

  it("keeps raw number tokens of nested object members", () => {
    const result = parseStrictJsonObject(
      '{"amountMinor":9007199254740993,"n":{"deep":1.50}}',
      limits,
    );
    if (!result.ok) throw new Error(result.error);
    expect(result.numberToken(result.value, "amountMinor")).toBe(
      "9007199254740993",
    );
    expect(result.numberToken(result.value.n as object, "deep")).toBe("1.50");
    expect(result.numberToken(result.value, "deep")).toBeUndefined();
  });

  it.each([
    ["[]", "event_payload_not_object"],
    ['"x"', "event_payload_not_object"],
    ["", "event_payload_invalid_json"],
    ["{", "event_payload_invalid_json"],
    ['{"a":1,}', "event_payload_invalid_json"],
    ['{"a" 1}', "event_payload_invalid_json"],
    ['{"a":[1,]}', "event_payload_invalid_json"],
    ['{"a":[1 2]}', "event_payload_invalid_json"],
    ['{"a":01}', "event_payload_invalid_json"],
    ['{"a":NaN}', "event_payload_invalid_json"],
    ['{"a":"\u0001"}', "event_payload_invalid_json"],
    ['{"a":"unterminated}', "event_payload_invalid_json"],
    ['{"a":"\\q"}', "event_payload_invalid_json"],
    ['{"a":1} x', "event_payload_invalid_json"],
    ["{1:2}", "event_payload_invalid_json"],
    ['{"a":1e400}', "event_payload_number"],
    ["  ?", "event_payload_invalid_json"],
  ])("rejects %j", (text, error) => {
    expect(parseStrictJsonObject(text, limits)).toEqual({ ok: false, error });
  });

  it("enforces byte, node and depth limits", () => {
    expect(parseStrictJsonObject(`{"a":"${"é".repeat(600)}"}`, limits)).toEqual(
      { ok: false, error: "event_payload_too_large" },
    );
    expect(
      parseStrictJsonObject(
        `{"a":[${Array.from({ length: 60 }, () => "1").join(",")}]}`,
        limits,
      ),
    ).toEqual({ ok: false, error: "event_payload_complexity" });
    expect(
      parseStrictJsonObject(
        '{"a":{"b":{"c":{"d":{"e":{"f":{"g":1}}}}}}}',
        limits,
      ),
    ).toEqual({ ok: false, error: "event_payload_complexity" });
    expect(parseStrictJsonObject("{}", limits)).toMatchObject({
      ok: true,
      nodeCount: 1,
    });
    expect(parseStrictJsonObject('{"a":[ ]}', limits)).toMatchObject({
      ok: true,
      value: { a: [] },
      nodeCount: 2,
    });
  });
});

describe("isLosslessSafeIntegerToken", () => {
  it.each([
    ["0", true],
    ["12", true],
    ["-12", true],
    ["9007199254740991", true],
    ["9007199254740992", false],
    ["-0", false],
    ["01", false],
    ["1.0", false],
    ["1e2", false],
    ["99999999999999999", false],
  ])("%s → %s", (token, expected) => {
    expect(isLosslessSafeIntegerToken(token)).toBe(expected);
  });
});
