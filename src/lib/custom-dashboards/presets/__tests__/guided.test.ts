import { describe, expect, it } from "vitest";

import {
  coverage,
  environmentField,
  eventFields,
  type GuidedField,
  pairCandidates,
  privateField,
  redundantFields,
  repeatedFields,
  sensitiveField,
  unitHints,
  withheldField,
  yesValues,
} from "@/lib/custom-dashboards/presets/guided";

const eventKey = "custom:open";
const field = (
  path: string,
  valueType: GuidedField["valueType"],
  values: readonly (string | number | boolean)[] = [],
  moreValues = false,
): GuidedField => ({
  path,
  valueType,
  events: 4,
  values: values.map((value) => ({ value, events: 1 })),
  moreValues,
});
const text = (path: string, values: readonly string[]) =>
  field(path, "string", values);

describe("what the fields of an event hold", () => {
  it("knows yes and no by their values alone", () => {
    const yes = (values: readonly (string | number)[]) =>
      yesValues(
        field("/a", typeof values[0] as GuidedField["valueType"], values),
      );
    expect(yes(["1", "0"])).toEqual(["1"]);
    expect(yes(["Yes", "NO"])).toEqual(["yes", "Yes"]);
    expect(yes(["False"])).toEqual(["true"]);
    expect(yes([0, 1])).toEqual(["1"]);
    expect(yes([1, 2])).toBeNull();
    expect(yes(["1", "no"])).toBeNull();
    expect(yes(["on", "off"])).toBeNull();
    expect(yesValues(field("/a", "string", ["1"], true))).toBeNull();
    expect(yesValues(field("/a", "string"))).toBeNull();
    expect(yesValues(field("/a", "boolean"))).toEqual(["true"]);
  });

  it("keeps what is personal, or about the device, apart", () => {
    for (const path of ["/手机号", "/customer/name", "/card_number", "/email"])
      expect(sensitiveField(eventKey, path), path).toBe(true);
    expect(sensitiveField(eventKey, "/plan")).toBe(false);
    expect(
      privateField(eventKey, text("/contact_value", ["someone@example.com"])),
    ).toBe(true);
    expect(privateField(eventKey, text("/contact_value", ["mail"]))).toBe(
      false,
    );
    expect(environmentField("/screen/width")).toBe(true);
    expect(environmentField("/plan")).toBe(false);
    // What was sent as one value was sent to be looked at.
    expect(environmentField("/device")).toBe(false);
    expect(environmentField("/device/type")).toBe(true);
  });

  it("shows how long or how many something personal is, and no secret", () => {
    const number = (path: string): GuidedField => field(path, "number", [3, 8]);
    for (const path of ["/queryLength", "/email_count"]) {
      expect(privateField(eventKey, number(path)), path).toBe(false);
      expect(withheldField(eventKey, number(path)).values).toHaveLength(2);
      // Text there is not what the name says.
      expect(privateField(eventKey, text(path, ["a b"])), path).toBe(true);
      expect(
        privateField(eventKey, { ...number(path), mixed: true }),
        path,
      ).toBe(true);
    }
    for (const path of [
      "/passwordLength",
      "/auth~1passwordLength",
      "/auth~0secret_count",
      "/密码Length",
      "/query",
      "/phone",
    ])
      expect(privateField(eventKey, number(path)), path).toBe(true);
  });

  it("puts what was recorded with two types into one entry", () => {
    const [mixed, ...others] = eventFields([
      { ...field("/a", "number", [1]), events: 5 },
      { ...field("/a", "string", ["x"]), events: 2 },
      field("/b", "null"),
    ]);
    expect(others).toEqual([]);
    expect(mixed).toMatchObject({
      path: "/a",
      events: 5,
      mixed: true,
      numbers: 5,
      others: 2,
    });
  });

  it("tells whether all, some or no records carry a visitor", () => {
    expect(coverage([], "visitors")).toBe("all");
    expect(coverage([{ visitors: 1 }, { visitors: 0 }], "visitors")).toBe(
      "some",
    );
    expect(coverage([{ sessions: 0 }], "sessions")).toBe("none");
  });
});

describe("what a number is measured in", () => {
  const number = (path: string) => field(path, "number", [3, 9]);
  const unitOf = (path: string, others: readonly GuidedField[]) =>
    unitHints(path, [number(path), ...others]).unitField;

  it("takes a unit field only for the number it describes", () => {
    const unit = (path: string) => text(path, ["a", "b"]);
    expect(unitOf("/distanceKm", [unit("/weightUnit")])).toBeUndefined();
    expect(unitOf("/quantity", [unit("/weightUnit")])).toBeUndefined();
    // Several numbers beside it leave open which one it speaks of.
    expect(
      unitOf("/distanceKm", [unit("/unit"), number("/battery")]),
    ).toBeUndefined();
    expect(unitOf("/temperature", [unit("/tempUnit")])).toBe("/tempUnit");
    expect(unitOf("/netWeight", [unit("/weightUnit")])).toBe("/weightUnit");
    expect(unitOf("/value", [unit("/unit")])).toBe("/unit");
    expect(unitOf("/重量", [unit("/重量单位")])).toBe("/重量单位");
  });

  it("takes the currency closest above an amount", () => {
    const codes = ["CNY", "JPY"];
    expect(unitOf("/fee", [text("/ccy", codes)])).toBe("/ccy");
    expect(unitOf("/fee", [text("/settled_in", codes)])).toBeUndefined();
    expect(
      unitOf("/order/item/total", [
        text("/currency", codes),
        text("/order/item/currency", codes),
        text("/order/currency", codes),
      ]),
    ).toBe("/order/item/currency");
    expect(unitHints("/priceCents", []).cents).toBe(true);
    expect(unitHints("/took_ms", []).unit).toBe("ms");
  });
});

describe("fields that only rename each other", () => {
  const merged = (first: GuidedField, second: GuidedField) =>
    redundantFields([first, second], [[first.path, second.path]]);

  it("are told by their names, or by a part of an address", () => {
    expect(
      merged(
        text("/planId", ["1", "2"]),
        text("/planName", ["Free", "Professional"]),
      ),
    ).toEqual(new Map([["/planName", "/planId"]]));
    expect(
      merged(
        text("/destination", ["https://a.test", "https://b.test"]),
        text("/link", ["a", "b"]),
      ),
    ).toEqual(new Map([["/destination", "/link"]]));
    expect(redundantFields([], [["/a", "/b"]]).size).toBe(0);
  });

  it("are not told by values that pair up by chance", () => {
    for (const [first, second] of [
      [
        text("/account_id", ["a-1", "a-2", "a-3"]),
        text("/plan", ["free", "pro", "team"]),
      ],
      [text("/sourceLang", ["zh", "en"]), text("/targetLang", ["en", "zh"])],
      [text("/account_id", ["1", "2"]), text("/plan", ["plan1", "plan2"])],
    ] as const)
      expect(merged(first, second).size, second.path).toBe(0);
  });

  it("are the same split under another name, and the best name is kept", () => {
    const link = text("/link_name", ["gh", "blog", "docs"]);
    const target = text("/destination", ["https://a", "https://b", "c"]);
    const id = text("/link_id", ["1", "2", "3"]);
    const pairs = [
      [id.path, target.path],
      [link.path, target.path],
    ] as const;
    expect(repeatedFields([id, link, target], pairs)).toEqual(
      new Map([
        ["/destination", "/link_name"],
        ["/link_id", "/link_name"],
      ]),
    );
    // Each of a group goes to the one that is kept, in any order of the pairs.
    const group = Object.entries({ a: 8, b: 1, c: 3, d: 4, e: 5, f: 2 }).map(
      ([name, length]) =>
        text(
          "/" + name,
          ["x", "y", "z"].map((letter) => letter.repeat(length)),
        ),
    );
    expect(
      repeatedFields(
        group,
        ["ab", "ac", "ad", "ae", "af", "bc", "bd", "be"].map(
          ([first, second]) => [`/${first}`, `/${second}`] as const,
        ),
      ),
    ).toEqual(
      new Map(["/a", "/c", "/d", "/e", "/f"].map((path) => [path, "/b"])),
    );
    expect(
      repeatedFields(
        [text("/a", ["zh", "en"]), text("/b", ["en", "zh"])],
        [["/a", "/b"]],
      ).size,
    ).toBe(0);
  });

  it("are looked for among fields whose values come as often", () => {
    const uneven = (path: string, values: readonly string[]) => ({
      ...text(path, []),
      values: values.map((value, index) => ({ value, events: 9 - index })),
    });
    const same = [uneven("/a", ["x", "y"]), uneven("/b", ["p", "q"])];
    const other = uneven("/c", ["x", "y", "z"]);
    expect(pairCandidates(eventKey, [...same, other])).toEqual([same]);
    expect(
      pairCandidates(eventKey, [
        same[0]!,
        { ...same[1]!, path: "/customer/name" },
      ]),
    ).toEqual([]);
  });
});
