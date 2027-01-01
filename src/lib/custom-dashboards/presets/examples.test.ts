// @vitest-environment node
import { describe, expect, it } from "vitest";

import {
  EXAMPLE_LIMITS,
  exampleStructure,
  MASK,
  maskedExample,
  maskedExamples,
  personalPaths,
  personalText,
} from "./examples";
import { type GuidedField, sensitiveField, withheldField } from "./guided";

const sensitive = (path: string) => sensitiveField("custom:any", path);
const shown = (record: unknown) =>
  maskedExample(JSON.stringify(record), sensitive)!;

describe("what is personal", () => {
  it.each([
    "someone@example.com",
    "Contact: Someone <some.one+tag@mail.example.co.uk>",
    "13800138000",
    "+44 20 7946 0958",
    "110101199003074514",
    "4242 4242 4242 4242",
    "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc",
    "sk_live_abcdefgh12345678",
    "ghp-abcdefgh12345678",
    "AKIAIOSFODNN7EXAMPLE",
    "Authorization: Bearer abcdef123456",
    "-----BEGIN PRIVATE KEY-----",
  ])("tells %s", (text) => {
    expect(personalText(text)).toBe(true);
    expect(shown({ note: text })).toEqual({
      value: { note: MASK },
      masked: true,
      cut: false,
    });
  });

  it.each([
    "checkout",
    "2026-12-31T10:00:00Z",
    "v1.2.3",
    "order-20261231-0001",
    "4242 4242 4242 4241",
    "1767225600000",
    "#ff8800",
    "课程 第 3 章",
  ])("leaves %s", (text) => {
    expect(personalText(text)).toBe(false);
    expect(shown({ note: text }).value).toEqual({ note: text });
  });
});

describe("one record", () => {
  it("looks at names and numbers as at any text", () => {
    expect(
      maskedExample('{"ids":[110101199003074514]}', sensitive),
    ).toMatchObject({
      value: { ids: [MASK] },
      masked: true,
    });
    const hosts = shown({
      hosts: { "10.0.12.7": {}, "10.0.12.8": {}, web: {} },
    });
    expect(hosts.masked).toBe(true);
    expect(hosts.value).toEqual({
      hosts: { [MASK]: {}, [`${MASK} (2)`]: {}, web: {} },
    });
  });

  it("keeps two names apart that are cut to the same", () => {
    const name = "n".repeat(EXAMPLE_LIMITS.name);
    const { value, cut } = shown({ [name + "a"]: 1, [name + "b"]: 2 });
    expect(cut).toBe(true);
    expect(Object.values(value as object)).toEqual([1, 2]);
  });

  it("tells which fields hold something personal", () => {
    const many = Object.fromEntries(
      Array.from({ length: EXAMPLE_LIMITS.keys }, (_, at) => ["k" + at, at]),
    );
    const records = [
      { plan: "pro", server: "10.0.12.7", calls: [1, 2, 3, 4, 5, 13800138000] },
      { a: 1 },
      { b: 1 },
      // Neither this record nor the end of it is shown.
      { ...many, note: "someone@example.com" },
    ].map((record) => JSON.stringify(record));
    expect([...personalPaths([...records, null, "[", "[1]"])].sort()).toEqual([
      "/calls/*",
      "/note",
    ]);
  });

  it("looks at each value by itself, at any depth", () => {
    const { value, masked } = shown({
      plan: "pro",
      email: "a",
      password: 12,
      user: { name: "A", contact: ["web", "a@example.com"] },
      call: 13800138000,
      server: "10.0.12.7",
      token: "x",
      "a@example.com": 1,
      hash: "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
      paid: true,
      none: null,
    });
    expect(masked).toBe(true);
    expect(value).toMatchObject({
      plan: "pro",
      email: MASK,
      password: MASK,
      call: MASK,
      server: MASK,
      token: MASK,
      hash: MASK,
      paid: true,
      none: null,
      [MASK]: 1,
    });
    expect(JSON.stringify(value)).not.toMatch(/example\.com|10\.0|13800/);
  });

  it("takes what a visitor carried out of an address", () => {
    expect(
      shown({
        link: "https://example.com/a?invite=abc#part",
        login: "https://user:secret@localhost/a",
        path: "/a/b?key=1",
        plain: "/a/b",
      }).value,
    ).toEqual({
      link: `https://example.com/a?${MASK}`,
      login: `https://${MASK}@localhost/a`,
      path: `/a/b?${MASK}`,
      plain: "/a/b",
    });
  });

  it("stays small, whatever it is made of", () => {
    const wide = Object.fromEntries(
      Array.from({ length: 300 }, (_, i) => [`k${i}`, "x".repeat(1000)]),
    );
    const { value, cut } = shown(wide);
    expect(cut).toBe(true);
    expect(Object.keys(value as object).length).toBeLessThanOrEqual(
      EXAMPLE_LIMITS.keys,
    );
    expect(JSON.stringify(value).length).toBeLessThan(EXAMPLE_LIMITS.bytes * 2);
    let deep: unknown = 1;
    for (let i = 0; i < 40; i++) deep = { deep };
    expect(shown(deep).cut).toBe(true);
    const list = shown({ items: Array.from({ length: 50 }, (_, i) => i) });
    expect(list).toMatchObject({
      value: { items: [0, 1, 2, 3, 4] },
      cut: true,
    });
    // A letter of two parts is never cut in half.
    const text = (shown({ t: "🚀".repeat(300) }).value as { t: string }).t;
    expect([...text]).toHaveLength(EXAMPLE_LIMITS.text + 1);
  });

  it("is quick with a long text, and takes none of it for harmless", () => {
    const started = performance.now();
    for (const piece of ["x", "x1", "a@", "1 ", "eyJ-", "+1", "sk-"]) {
      const long = piece.repeat(200_000);
      expect(personalText(long)).toBe(true);
      shown({ long });
    }
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it("keeps a key that means something to a program", () => {
    const { value } = maskedExample('{"__proto__":{"a":1},"b":2}', sensitive)!;
    expect(Object.keys(value as object)).toEqual(["__proto__", "b"]);
    expect(({} as { a?: number }).a).toBeUndefined();
  });

  it("is none where there is no object", () => {
    for (const payload of ["[1]", '"a"', "1", "null", "{", ""])
      expect(maskedExample(payload, sensitive)).toBeNull();
  });
});

it("shows records that differ in their fields, in the order they came", () => {
  const records = [
    { a: 1 },
    { a: 2 },
    { a: "text" },
    { a: 1, b: { c: 1 } },
    { a: 1, d: [] },
  ].map((record) => JSON.stringify(record));
  expect(
    maskedExamples([null, "{", ...records], sensitive).map(
      ({ value }) => value,
    ),
  ).toEqual([{ a: 1 }, { a: "text" }, { a: 1, b: { c: 1 } }]);
  expect(maskedExamples([], sensitive)).toEqual([]);
});

const field = (
  path: string,
  values: readonly (string | number | boolean | null)[] = [],
  more: Partial<GuidedField> = {},
): GuidedField => ({
  path,
  valueType: "string",
  events: 10,
  values: values.map((value) => ({ value, events: 1 })),
  moreValues: false,
  ...more,
});

it("puts a structure together from single fields", () => {
  const words = { mixed: "(both)", unread: "(hidden)" };
  const made = exampleStructure(
    [
      field("/plan", [null, "pro", "free"]),
      field("/user/age", [30], { valueType: "number" }),
      field("/user/link", ["https://example.com/?a=1"]),
      field("/a~1b/c~0d", [true], { valueType: "boolean" }),
      field("/items/*/sku"),
      field("/items/*/count"),
      field("/code", [], { mixed: true }),
      field("/email"),
      // The same field holds a text here and more fields there.
      field("/plan/name", ["x"]),
    ],
    words,
  );
  expect(made).toEqual({
    value: {
      plan: "pro",
      user: { age: 30, link: `https://example.com/?${MASK}` },
      "a/b": { "c~d": true },
      items: [],
      code: "(both)",
      email: "(hidden)",
    },
    masked: true,
    cut: false,
  });
  const many = Array.from({ length: 60 }, (_, i) => field(`/f${i}`, ["x"]));
  expect(exampleStructure(many, words).cut).toBe(true);
  expect(exampleStructure([field("/a/b/c/d/e/f/g/h", ["x"])], words)).toEqual({
    value: {},
    masked: false,
    cut: true,
  });
});

it("withholds a field for a single personal value among many", () => {
  const few = field("/note", ["fine", "also fine", "a@example.com"], {
    moreValues: true,
    distinct: 30,
  });
  expect(withheldField("custom:any", few)).toEqual({
    ...few,
    values: [],
    moreValues: false,
    personal: true,
  });
  // A phone may be sent as a number, under any name.
  expect(
    withheldField("custom:any", field("/reply", [1, 13800138000])),
  ).toMatchObject({ values: [], personal: true });
  const fine = field("/note", ["fine", 1_735_689_600_000]);
  expect(withheldField("custom:any", fine)).toBe(fine);
  expect(withheldField("custom:any", field("/email", ["x"])).values).toEqual(
    [],
  );
});
