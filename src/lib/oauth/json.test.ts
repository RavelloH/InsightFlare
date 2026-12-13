import { expect, it } from "vitest";

import { parseProtocolJson } from "./json";

it("rejects duplicate decoded names before SDK or registration processing", () => {
  for (const input of [
    '{"method":"a","method":"b"}',
    '{"nested":[{"id":1,"\\u0069d":2}]}',
    '{"a":0,"a":0}',
  ])
    expect(() => parseProtocolJson(input)).toThrow("duplicate_field");
  const valid = [
    { id: 1, value: '"}", "id":1' },
    { id: 2, nested: { id: 3 } },
  ];
  expect(parseProtocolJson(JSON.stringify(valid))).toEqual(valid);
  expect(() =>
    parseProtocolJson("[".repeat(40) + "0" + "]".repeat(40)),
  ).toThrow("invalid_body");
});
