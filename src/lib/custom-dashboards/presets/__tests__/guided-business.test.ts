import { describe, expect, it } from "vitest";

import { UNIT_DIMENSION } from "@/lib/analytics/dataset";
import {
  answerWith,
  failureReason,
  type FieldAnswer,
  generateGuidedAnalysis,
  guessField,
  type GuidedField,
  keptAnswer,
  resolved,
  rolesFor,
  type SumScope,
  yesValues,
} from "@/lib/custom-dashboards/presets/guided";

import {
  BUSINESS,
  type BusinessRow,
  fieldsOf,
  recordEvents,
  renamed,
  shownRows,
  tally,
} from "./business-events";
import { guidedTitles as titles } from "./guided-titles";
import { openPresetDatabase } from "./real-data";

const share = (rows: readonly BusinessRow[], key: string, yes: unknown) =>
  rows.filter((row) => row[key] === yes).length / rows.length;

function build(
  rows: readonly BusinessRow[],
  answers: Readonly<Record<string, FieldAnswer>>,
  extra: { splitBy?: string; sumScope?: SumScope } = {},
) {
  const { db, env } = openPresetDatabase();
  recordEvents(db, "business", rows);
  const result = generateGuidedAnalysis({
    siteId: "site-a",
    eventKey: "custom:business",
    fields: fieldsOf(rows),
    answers,
    unit: "event",
    titles,
    ...extra,
  });
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  const { config } = result;
  return { config, shown: (title: string) => shownRows(env, config, title) };
}

const texts = (path: string, values: readonly (string | number)[]) =>
  ({
    path,
    valueType: typeof values[0] as GuidedField["valueType"],
    events: values.length,
    values: values.map((value) => ({ value, events: 1 })),
    moreValues: false,
  }) satisfies GuidedField;

describe("yes and no without a boolean", () => {
  it("knows them by their values alone", () => {
    expect(yesValues(texts("/a", ["1", "0"]))).toEqual(["1"]);
    expect(yesValues(texts("/a", ["Yes", "NO"]))).toEqual(["yes", "Yes"]);
    expect(yesValues(texts("/a", ["False"]))).toEqual(["true"]);
    expect(yesValues(texts("/a", [0, 1]))).toEqual(["1"]);
    expect(yesValues(texts("/a", [1, 2]))).toBeNull();
    expect(yesValues(texts("/a", ["1", "no"]))).toBeNull();
    expect(yesValues({ ...texts("/a", ["1"]), moreValues: true })).toBeNull();
    expect(yesValues({ ...texts("/a", ["1"]), values: [] })).toBeNull();
    expect(rolesFor(texts("/a", ["1", "0"]))).toContain("flag");
    expect(rolesFor(texts("/a", [1, 0]))).toContain("flag");
    expect(rolesFor(texts("/a", ["on", "off"]))).not.toContain("flag");
  });

  it("asks again once other values rule the answer out", () => {
    const yes = { role: "flag", unit: "x" } as const;
    expect(keptAnswer(texts("/a", ["1", "0"]), yes)).toBe(yes);
    const asked = keptAnswer(texts("/a", ["1", "0", "unknown"]), yes);
    expect(asked).toEqual({ role: null, unit: "x" });
    expect(resolved(asked)).toBe(false);
    expect(keptAnswer(texts("/a", ["1"]), { role: null }).role).toBeNull();
  });

  it.each([
    ["as named", {}],
    ["under names that say nothing", { isPassed: "f1", 课程名称: "f2" }],
  ])("takes the share of each course, %s", async (_, names) => {
    const rows = renamed(BUSINESS.quiz, names);
    const { isPassed = "isPassed", 课程名称 = "课程名称" } = names as Record<
      string,
      string
    >;
    const { shown } = build(
      rows,
      {
        [`/${isPassed}`]: { role: "flag" },
        [`/${课程名称}`]: { role: "category" },
      },
      { splitBy: `/${课程名称}` },
    );
    const byCourse = tally(BUSINESS.quiz, (row) => row.课程名称!);
    const expected = Object.entries(byCourse).map(([category, group]) =>
      expect.objectContaining({
        category,
        share: expect.closeTo(share(group, "isPassed", "1"), 10),
      }),
    );
    expect(expected).toHaveLength(3);
    const got = await shown(`${isPassed} share by ${课程名称}`);
    expect(got).toHaveLength(3);
    expect(got).toEqual(expect.arrayContaining(expected));
    expect(got.map((row) => Number(row.share).toFixed(3)).sort()).toEqual([
      "0.714",
      "0.769",
      "0.769",
    ]);
    expect(await shown(`${isPassed} share`)).toEqual([{ value: 0.75 }]);
  });

  it("counts numbers that only say yes or no", async () => {
    const { shown } = build(BUSINESS.level, { "/passed": { role: "flag" } });
    expect(await shown("passed share")).toEqual([{ value: 0.6 }]);
  });

  it("leaves out the records without an answer, null ones too", async () => {
    const rows = [
      { ok: "1", kind: "a" },
      { ok: "0", kind: "a" },
      { ok: null, kind: "a" },
      { kind: "a" },
    ];
    const { shown } = build(
      rows,
      { "/ok": { role: "flag" }, "/kind": { role: "category" } },
      { splitBy: "/kind" },
    );
    expect(await shown("ok share")).toEqual([{ value: 0.5 }]);
    expect(await shown("ok share by kind")).toEqual([
      expect.objectContaining({ category: "a", share: 0.5 }),
    ]);
  });

  it("keeps a group without a match at zero", async () => {
    const rows = [
      { ok: "1", kind: "a" },
      { ok: "0", kind: "b" },
    ];
    const { shown } = build(
      rows,
      { "/ok": { role: "flag" }, "/kind": { role: "category" } },
      { splitBy: "/kind" },
    );
    expect(await shown("ok share by kind")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ category: "a", share: 1 }),
        expect.objectContaining({ category: "b", share: 0 }),
      ]),
    );
  });

  it("gives no share when not every group with a match was read", async () => {
    const rows = Array.from({ length: 450 }, (_, index) => ({
      ok: "1",
      kind: `k${index}`,
    }));
    const { shown } = build(
      rows,
      { "/ok": { role: "flag" }, "/kind": { role: "category" } },
      { splitBy: "/kind" },
    );
    await expect(shown("ok share by kind")).rejects.toThrow("incomplete_data");
  });
});

describe("what a share is taken from", () => {
  it("stands beside it", () => {
    const { config } = build(BUSINESS.payment, {
      "/status": { role: "status", success: ["success"] },
    });
    const card = config.cards.find(
      ({ title }) => title === "status = success",
    )!;
    expect(card.visualization).toMatchObject({
      presetId: "metric-list",
      bindings: {
        values: [
          { datasetId: "share" },
          { datasetId: "matched" },
          { datasetId: "known" },
        ],
      },
    });
    expect(
      card.visualization.overrides.map(({ style }) => style.label),
    ).toEqual(["share", "is success", "has status"]);
  });
});

describe("records that leave a value out", () => {
  it("are listed with the others", async () => {
    const { shown } = build(BUSINESS.refund, {
      "/reason": { role: "category" },
    });
    const rows = await shown("By reason");
    expect(rows).toHaveLength(6);
    expect(rows).toEqual(
      expect.arrayContaining(
        ["damaged", "reversal", "late", "", "null", "missing"].map(
          (category) => ({ category, value: 1 }),
        ),
      ),
    );
  });
});

describe("minor units of currencies", () => {
  const scope = { path: "/status", values: ["success"] } as const;
  const answers: Record<string, FieldAnswer> = {
    "/amountCents": { role: "additive", unitField: "/currency", scale: 100 },
    "/status": { role: "status", success: ["success"] },
  };

  it("are divided as each currency has them", async () => {
    const { shown, config } = build(BUSINESS.payment, answers, {
      sumScope: scope,
    });
    const paid = BUSINESS.payment.filter(({ status }) => status === "success");
    const expected = Object.fromEntries(
      Object.entries(tally(paid, ({ currency }) => currency)).map(
        ([currency, rows]) => [
          currency,
          rows.reduce((sum, { amount }) => sum + amount, 0),
        ],
      ),
    );
    expect(expected).toMatchObject({ KWD: 1.234, JPY: 5000 });
    for (const [codes, field] of [
      [["CNY", "USD"], "valueMajor"],
      [["KWD"], "valueMajor"],
      [["JPY"], "value"],
    ] as const) {
      const rows = await shown(
        `amountCents (${codes.join(", ")}) total [success]`,
      );
      expect(
        Object.fromEntries(
          rows.map((row) => [row[UNIT_DIMENSION], row[field]]),
        ),
      ).toEqual(
        Object.fromEntries(
          codes.map((code) => [code, expect.closeTo(expected[code]!, 8)]),
        ),
      );
    }
    const decimals = (title: string) =>
      config.cards.find((card) => card.title === title)!.visualization
        .overrides[0]!.style.decimals;
    expect(decimals("amountCents (KWD) total [success]")).toBe(3);
    expect(decimals("amountCents (JPY) total [success]")).toBe(0);
  });

  it("stay as recorded for a code that is no currency", async () => {
    const rows = [
      { price: 500, currency: "USD" },
      { price: 500, currency: "GEMS" },
    ];
    const { shown } = build(rows, {
      "/price": { role: "additive", unitField: "/currency", scale: 100 },
    });
    expect(await shown("price (USD) total")).toMatchObject([{ valueMajor: 5 }]);
    expect(await shown("price (GEMS) total (raw)")).toMatchObject([
      { value: 500 },
    ]);
    const only = build([rows[1]!], {
      "/price": { role: "reading", unitField: "/currency", scale: 100 },
    });
    expect(await only.shown("price (GEMS) statistics (raw)")).toMatchObject([
      { average: 500 },
    ]);
  });

  it("divides a single dinar by a thousand", async () => {
    const { shown } = build([{ paid: 1234, currency: "KWD" }], {
      "/paid": { role: "additive", unitField: "/currency", scale: 100 },
    });
    expect(await shown("paid (KWD) total")).toMatchObject([
      { valueMajor: 1.234 },
    ]);
  });
});

it("says why no cards could be made in words of its own", () => {
  expect(failureReason([{ code: "invalid_event_targets" }])).toBe("event");
  expect(
    failureReason([
      { code: "invalid_card", detail: "queries.0.context.filterDsl: Too big" },
    ]),
  ).toBe("values");
  expect(failureReason([{ code: "invalid_card" }])).toBe("card");
  expect(failureReason([])).toBe("card");
  // What the page would really meet: far too many long values.
  const status = texts(
    "/status",
    Array.from({ length: 20 }, (_, i) => String(i).repeat(4_000)),
  );
  const result = generateGuidedAnalysis({
    siteId: "site-a",
    eventKey: "custom:business",
    fields: [status],
    answers: {
      "/status": answerWith(
        "status",
        guessField("custom:x", status, [status]),
        {
          role: "status",
          success: status.values.map(({ value }) => String(value)),
        },
      ),
    },
    unit: "event",
    titles,
  });
  expect(result.ok).toBe(false);
  if (!result.ok) expect(failureReason(result.issues)).toBe("values");
});
