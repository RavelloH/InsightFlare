import { describe, expect, it } from "vitest";

import { focusTotal } from "@/components/dashboard/custom-dashboards/canvas-render";
import { executeCanvasCardTransforms } from "@/lib/analytics/canvas-transforms";
import type { TypedDataset } from "@/lib/analytics/dataset";
import { solveLayout } from "@/lib/custom-dashboards/layout/solver";
import {
  answerWith,
  coverage,
  type FieldAnswer,
  generateGuidedAnalysis,
  guessField,
  type GuidedField,
  guidedProbes,
  needsSumScope,
  oneToOne,
  pairCandidates,
  redundantFields,
  resolved,
  rolesFor,
  suggestedSplit,
  sumScopeResolved,
} from "@/lib/custom-dashboards/presets/guided";
import { buildCanvasViewModel } from "@/lib/custom-dashboards/query/canvas-view-model";

import { openPresetDatabase, readProjectPresetCard, REPORT } from "./real-data";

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

const fields = [
  field("/cart/total", "number", [10, 20]),
  field("/cart/currency", "string", ["USD", "EUR"]),
  field("/priceCents", "number", [1000, 1100]),
  field("/status", "string", ["ok", "failed"]),
  field("/paid", "boolean", [true, false]),
  field("/duration_ms", "number", [100, 200]),
  field("/plan", "string", ["pro", "free"]),
  field("/region", "string", ["cn"]),
  field("/order_id", "string", ["order-0", "order-1"], true),
  field("/email", "string"),
  field("/screen/width", "number", [390]),
  field("/level", "number", [1, 2]),
  field("", "object" as GuidedField["valueType"]),
];

const one = (role: FieldAnswer["role"], scale = 1): FieldAnswer => ({
  role,
  unitField: "",
  scale,
});

const titles = {
  activity: "Activity",
  trend: "Trend",
  page: "By page",
  total: (name: string) => `${name} total`,
  dailyTotal: (name: string) => `${name} daily`,
  statistics: (name: string) => `${name} statistics`,
  distribution: (name: string) => `${name} distribution`,
  successRate: (name: string, values: string) => `${name} = ${values}`,
  share: (name: string) => `${name} share`,
  overTime: (name: string) => `${name} over time`,
  byValue: (name: string) => `By ${name}`,
  distinct: (name: string) => `${name} distinct`,
  averageBy: (name: string, group: string) => `${name} by ${group}`,
  totalBy: (name: string, group: string) => `${name} total by ${group}`,
  dailyAverage: (name: string) => `${name} daily average`,
  rawValue: (title: string) => `${title} (raw)`,
  scoped: (title: string, values: string) => `${title} [${values}]`,
};

describe("guided event analysis", () => {
  it("guesses only what is plain and leaves the rest to the owner", () => {
    const roles = Object.fromEntries(
      fields.map((entry) => [
        entry.path,
        guessField(eventKey, entry, fields).role,
      ]),
    );
    expect(roles).toEqual({
      "/cart/total": "additive",
      "/cart/currency": "category",
      "/priceCents": null,
      "/status": null,
      "/paid": null,
      "/duration_ms": "reading",
      "/plan": "category",
      "/region": "category",
      "/order_id": "identifier",
      "/email": "ignore",
      "/screen/width": "ignore",
      "/level": null,
      "": null,
    });
    expect(guessField(eventKey, fields[2]!, fields).scale).toBe(100);
    expect(resolved({ role: "status" })).toBe(false);
    expect(resolved({ role: "status", success: ["ok"] })).toBe(true);
    expect(resolved({ role: "additive", scale: 1 })).toBe(false);
    expect(resolved({ role: "additive", unitField: "" })).toBe(false);
    expect(resolved(one("additive"))).toBe(true);
    expect(needsSumScope(fields, { "/cart/total": one("additive") })).toBe(
      false,
    );
    expect(
      needsSumScope(fields, {
        "/cart/total": one("additive"),
        "/plan": { role: "category" },
      }),
    ).toBe(true);
    // Readings are never summed, so there is nothing to scope.
    expect(
      needsSumScope(fields, {
        "/cart/total": one("reading"),
        "/plan": { role: "category" },
      }),
    ).toBe(false);
  });

  it("builds readable cards from the answers", async () => {
    const { db, env } = openPresetDatabase();
    const insert = db.prepare(`INSERT INTO events(
      site_pk, event_name_id, event_id, occurred_at, received_at, source,
      properties_json, node_count, payload_bytes
    ) VALUES (1, 12, ?, ?, ?, 'browser', ?, 12, ?)`);
    for (let index = 0; index < 4; index++) {
      const payload = JSON.stringify({
        cart: { total: 10 + index, currency: index % 2 ? "EUR" : "USD" },
        priceCents: 1000 * (index + 1),
        status: index ? "ok" : "failed",
        paid: index > 1,
        duration_ms: 100 * (index + 1),
        plan: index % 2 ? "pro" : "free",
        region: "cn",
        order_id: `order-${index}`,
        level: index % 2,
      });
      const at = REPORT.to - 1_000 - index;
      insert.run(`guided-${index}`, at, at, payload, payload.length);
    }
    const answers: Record<string, FieldAnswer> = {
      "/cart/total": {
        role: "additive",
        unitField: "/cart/currency",
        scale: 1,
      },
      "/cart/currency": { role: "ignore" },
      "/priceCents": one("additive", 100),
      "/status": { role: "status", success: ["ok"] },
      "/paid": { role: "flag" },
      "/duration_ms": one("reading"),
      "/plan": { role: "category" },
      "/region": { role: "category" },
      "/order_id": { role: "identifier" },
      "/level": { role: "category" },
    };
    const result = generateGuidedAnalysis({
      siteId: "site-a",
      eventKey,
      fields,
      answers,
      // Visitors must not turn the rates into "ever succeeded".
      unit: "visitor",
      splitBy: "/plan",
      sumScope: { path: "/status", values: ["ok"] },
      titles,
    });
    if (!result.ok) throw new Error(JSON.stringify(result.issues));
    const { cards } = result.config;
    const names = cards.map(({ title }) => title);
    expect(names).toEqual(
      expect.arrayContaining([
        "priceCents total [ok]",
        "priceCents distribution (raw) [ok]",
        "paid share",
        "status = ok",
        "status over time",
        "duration_ms by plan",
        "By level",
        "By plan",
      ]),
    );
    expect(names).not.toContain("By region");
    expect(names).not.toContain("order_id distinct");

    const reads = new Map<string, unknown>();
    for (const card of cards) {
      const read = await readProjectPresetCard(env, result.config, card);
      expect(read, card.title).toMatchObject({ status: "ok" });
      reads.set(card.title, read);
    }
    for (const [title, matched] of [
      ["status = ok", 3],
      ["paid share", 2],
    ] as const)
      expect(reads.get(title)).toMatchObject({
        queries: [
          { current: { totals: { value: { value: matched } } } },
          { current: { totals: { value: { value: 4 } } } },
        ],
      });
    // 2000 + 3000 + 4000 cents from the successful events, shown as 90.
    const card = cards.find(({ title }) => title === "priceCents total [ok]")!;
    const read = reads.get(card.title) as {
      queries: { current: TypedDataset }[];
    };
    const { current } = executeCanvasCardTransforms(
      [read.queries[0]!.current],
      [],
      card.transforms!,
    );
    expect(current.issues).toEqual([]);
    // A "ratio" unit would turn the chart axes into percentages.
    expect(current.datasets.at(-1)!.columns.at(-1)).toMatchObject({
      id: "valueMajor",
      unit: null,
    });
    expect(current.datasets.at(-1)).toMatchObject({
      rows: [{ values: { valueMajor: { kind: "value", value: "90" } } }],
    });
  });

  it("leaves out what server events cannot say", () => {
    const uneven = (path: string, values: readonly string[]) => ({
      ...field(path, "string"),
      values: values.map((value, index) => ({ value, events: 9 - index })),
    });
    const links = [
      uneven("/destination", ["https://a.test", "https://b.test", "https://c"]),
      uneven("/hostname", ["a.test", "b.test", "c.test", "d.test"]),
      uneven("/link", ["a", "b", "c"]),
    ];
    const answers = Object.fromEntries(
      links.map(({ path }) => [path, { role: "category" } as const]),
    );
    const build = (splitBy?: string) => {
      const result = generateGuidedAnalysis({
        siteId: "site-a",
        eventKey,
        fields: links,
        answers,
        unit: "visitor",
        splitBy,
        context: {
          visitors: "none",
          sessions: "none",
          pages: false,
          twins: [["/destination", "/link"]],
        },
        titles,
      });
      if (!result.ok) throw new Error(JSON.stringify(result.issues));
      return result.config.cards;
    };
    const twins = [["/destination", "/link"]] as const;
    expect(redundantFields(links, answers)).toEqual(new Map());
    expect(redundantFields(links, answers, twins)).toEqual(
      new Map([["/destination", "/link"]]),
    );
    expect(suggestedSplit(links, answers, twins)).toBe("/link");
    const cards = build();
    expect(cards.map(({ title }) => title)).toEqual([
      "Activity",
      "Trend",
      "By hostname",
      "By link",
    ]);
    expect(JSON.stringify(cards)).not.toContain('"visitors"');
    expect(JSON.stringify(cards[1])).toContain('"/link"');
    expect(JSON.stringify(build("")[1])).not.toContain('"/link"');
  });

  it("reads which fields really repeat and what records carry", async () => {
    const { db, env } = openPresetDatabase();
    const insert = db.prepare(`INSERT INTO events(
      site_pk, event_name_id, event_id, occurred_at, received_at, source,
      properties_json, node_count, payload_bytes
    ) VALUES (1, 12, ?, ?, ?, 'server', ?, 8, ?)`);
    // Plans and regions share their counts without going together.
    const rows = [
      ["pro", "cn", "p"],
      ["pro", "cn", "p"],
      ["pro", "us", "p"],
      ["free", "cn", "f"],
      ["free", "us", "f"],
      ["team", "us", "t"],
    ];
    rows.forEach(([plan, region, code], index) => {
      const payload = JSON.stringify({ plan, region, code });
      const at = REPORT.to - 1_000 - index;
      insert.run(`probe-${index}`, at, at, payload, payload.length);
    });
    const counted = (path: string, values: readonly [string, number][]) => ({
      ...field(path, "string"),
      values: values.map(([value, events]) => ({ value, events })),
    });
    const entries = [
      counted("/plan", [
        ["pro", 3],
        ["free", 2],
        ["team", 1],
      ]),
      counted("/region", [
        ["cn", 3],
        ["us", 3],
      ]),
      counted("/code", [
        ["p", 3],
        ["f", 2],
        ["t", 1],
      ]),
      counted("/other", [
        ["a", 3],
        ["b", 3],
      ]),
    ];
    const pairs = pairCandidates(eventKey, entries);
    const probes = guidedProbes("site-a", eventKey, pairs);
    if (!probes.ok) throw new Error(JSON.stringify(probes.issues));
    const [sources, , ...paired] = await Promise.all(
      probes.config.cards.map(async (card) => {
        const read = await readProjectPresetCard(env, probes.config, card);
        expect(read, card.title).toMatchObject({ status: "ok" });
        const query = read.queries[0]!;
        if (query.status === "error") throw new Error(card.title);
        return query.current.rows.map(({ values }) =>
          Object.fromEntries(
            Object.entries(values).map(([id, cell]) => [
              id,
              cell.kind === "value" ? String(cell.value) : null,
            ]),
          ),
        );
      }),
    );
    expect(coverage(sources!, "visitors")).toBe("none");
    expect(
      pairs
        .filter((_, index) => oneToOne(paired[index]!))
        .map((pair) => pair.map(({ path }) => path)),
    ).toEqual([["/plan", "/code"]]);
  });

  it("asks or hides rather than assume", async () => {
    const text = (path: string, value: string) =>
      field(path, "string", [value]);
    for (const entry of [
      text("/手机号", "x"),
      text("/customer/name", "x"),
      text("/card_number", "x"),
      text("/contact_value", "someone@example.com"),
    ])
      expect(guessField(eventKey, entry, []).reason, entry.path).toBe(
        "sensitive",
      );
    for (const path of ["/timestamp_ms", "/followers_count", "/price"])
      expect(
        guessField(eventKey, field(path, "number", [1]), []).role,
        path,
      ).toBeNull();
    const currency = text("/currencyCode", "USD");
    const total = field("/order/total", "number", [10]);
    expect(guessField(eventKey, total, [total, currency])).toMatchObject({
      role: "additive",
      unitField: "/currencyCode",
      askScale: true,
    });
    const result = generateGuidedAnalysis({
      siteId: "site-a",
      eventKey,
      fields: [total, currency, text("/status", "ok")],
      answers: {
        "/status": { role: "status", success: ["ok"] },
        "/order/total": {
          role: "additive",
          unitField: "/currencyCode",
          scale: 100,
        },
      },
      unit: "event",
      sumScope: { path: "/status", values: ["ok"] },
      titles,
    });
    if (!result.ok) throw new Error(JSON.stringify(result.issues));
    const card = result.config.cards.find(
      ({ title }) => title === "total (USD) total [ok]",
    )!;
    // A currency seen later is left out of this sum, not added into it.
    expect(JSON.stringify(card.queries)).toContain("USD");
    const { env } = openPresetDatabase();
    for (const entry of result.config.cards)
      expect(
        await readProjectPresetCard(env, result.config, entry),
        entry.title,
      ).toMatchObject({ status: "ok" });
  });

  it("never sums what does not add up", async () => {
    const { db, env } = openPresetDatabase();
    const insert = db.prepare(`INSERT INTO events(
      site_pk, event_name_id, event_id, occurred_at, received_at, source,
      properties_json, node_count, payload_bytes
    ) VALUES (1, 12, ?, ?, ?, 'server', ?, 8, ?)`);
    for (let index = 0; index < 4; index++) {
      const payload = JSON.stringify({
        balance: 500 + index,
        downloads: 1000 + index,
        size: 1048576 * (index + 1) + (index ? 0 : 1),
        usage: 10 * (index + 1),
        unit: index % 2 ? "GB" : "MB",
        temperature: 20 + index,
        scale: "C",
      });
      const at = REPORT.to - 1_000 - index;
      insert.run(`measure-${index}`, at, at, payload, payload.length);
    }
    const entries = [
      field("/balance", "number", [500, 501]),
      field("/downloads", "number", [1000, 1001]),
      field("/size", "number", [1048576, 2097152]),
      field("/usage", "number", [10, 20]),
      field("/unit", "string", ["MB", "GB"]),
      field("/temperature", "number", [20, 21]),
    ];
    const result = generateGuidedAnalysis({
      siteId: "site-a",
      eventKey,
      fields: entries,
      answers: {
        "/balance": one("reading"),
        "/downloads": one("cumulative"),
        "/size": { ...one("additive", 1048576), unit: "MB" },
        "/usage": { role: "additive", unitField: "/unit", scale: 1 },
        "/temperature": { ...one("reading"), unit: "C" },
      },
      unit: "event",
      titles,
    });
    if (!result.ok) throw new Error(JSON.stringify(result.issues));
    const { cards, layout } = result.config;
    // No column is left empty above the last row.
    const solved = solveLayout(layout.items, 6);
    const taken = new Set(
      solved.placements.flatMap((card) =>
        Array.from({ length: card.columns * card.rows }, (_, i) => {
          const x = card.x + (i % card.columns);
          return `${x},${card.y + Math.floor(i / card.columns)}`;
        }),
      ),
    );
    for (const cell of taken) {
      const [x, y] = cell.split(",").map(Number) as [number, number];
      for (let above = 0; above < y; above++)
        expect([...taken], cell).toContain(`${x},${above}`);
    }
    expect(layout.items.map(({ size }) => size)).toContain("bigCube");
    const names = cards.map(({ title }) => title);
    expect(names).toEqual(
      expect.arrayContaining([
        "balance statistics",
        "balance distribution",
        "balance daily average",
        "downloads distribution",
        "size (MB) total",
        "size distribution (raw)",
        "usage total",
        "temperature (C) daily average",
      ]),
    );
    for (const absent of [
      "balance total",
      "balance daily",
      "downloads total",
      "downloads statistics",
      "downloads daily average",
      // Two units never share one figure.
      "usage daily",
      "usage distribution",
      "temperature (C) total",
    ])
      expect(names).not.toContain(absent);
    for (const card of cards) {
      const read = await readProjectPresetCard(env, result.config, card);
      expect(read, card.title).toMatchObject({ status: "ok" });
      if (card.title !== "size (MB) total") continue;
      const [query] = (
        read as unknown as { queries: { current: TypedDataset }[] }
      ).queries;
      const { current } = executeCanvasCardTransforms(
        [query!.current],
        [],
        card.transforms!,
      );
      expect(current.datasets.at(-1)).toMatchObject({
        rows: [
          {
            values: {
              valueMajor: {
                kind: "value",
                value: expect.stringMatching(/^10\.000000/),
              },
            },
          },
        ],
      });
    }
  });

  it("keeps currencies without cents out of the division", async () => {
    const { db, env } = openPresetDatabase();
    const insert = db.prepare(`INSERT INTO events(
      site_pk, event_name_id, event_id, occurred_at, received_at, source,
      properties_json, node_count, payload_bytes
    ) VALUES (1, 12, ?, ?, ?, 'server', ?, 8, ?)`);
    for (const [index, currency] of ["USD", "USD", "JPY"].entries()) {
      const payload = JSON.stringify({ amount: 5000, currency, latency: 2500 });
      const at = REPORT.to - 1_000 - index;
      insert.run(`cents-${index}`, at, at, payload, payload.length);
    }
    const entries = [
      field("/amount", "number", [5000]),
      field("/currency", "string", ["USD", "JPY"]),
      field("/latency", "number", [2500]),
      field("/points", "number", [1]),
    ];
    // A currency in the event makes the unit of another number a question.
    expect(
      answerWith("reading", guessField(eventKey, entries[3]!, entries))
        .unitField,
    ).toBeUndefined();
    const result = generateGuidedAnalysis({
      siteId: "site-a",
      eventKey,
      fields: entries,
      answers: {
        "/amount": { role: "additive", unitField: "/currency", scale: 100 },
        "/latency": { ...one("reading", 1000), unit: "s" },
      },
      unit: "event",
      titles,
    });
    if (!result.ok) throw new Error(JSON.stringify(result.issues));
    const shown = new Map<string, unknown>();
    for (const card of result.config.cards) {
      const read = await readProjectPresetCard(env, result.config, card);
      expect(read, card.title).toMatchObject({ status: "ok" });
      if (!card.transforms?.length) continue;
      const [query] = (
        read as unknown as { queries: { current: TypedDataset }[] }
      ).queries;
      const { current } = executeCanvasCardTransforms(
        [query!.current],
        [],
        card.transforms,
      );
      expect(current.issues, card.title).toEqual([]);
      shown.set(card.title, current.datasets.at(-1)!.rows[0]!.values);
    }
    const value = (text: string) => ({ kind: "value", value: text });
    expect(shown.get("amount (USD) total")).toMatchObject({
      valueMajor: value("100"),
    });
    expect(shown.get("latency (s) statistics")).toMatchObject({
      averageMajor: value("2.5"),
      medianMajor: value("2.5"),
      p90Major: value("2.5"),
    });
    expect(result.config.cards.map(({ title }) => title)).toContain(
      "amount (JPY) total",
    );
  });

  it("divides a figure by the scale its owner names", async () => {
    const { db, env } = openPresetDatabase();
    const insert = db.prepare(`INSERT INTO events(
      site_pk, event_name_id, event_id, occurred_at, received_at, source,
      properties_json, node_count, payload_bytes
    ) VALUES (1, 12, ?, ?, ?, 'server', ?, 8, ?)`);
    const scales = { cents: 100, millis: 1000, micros: 1e6, bytes: 1048576 };
    for (const share of [2, 3]) {
      const payload = JSON.stringify(
        Object.fromEntries(
          Object.entries(scales).map(([name, scale]) => [name, share * scale]),
        ),
      );
      const at = REPORT.to - 1_000 - share;
      insert.run(`scale-${share}`, at, at, payload, payload.length);
    }
    const result = generateGuidedAnalysis({
      siteId: "site-a",
      eventKey,
      fields: Object.keys(scales).map((name) => field("/" + name, "number")),
      answers: Object.fromEntries(
        Object.entries(scales).map(([name, scale]) => [
          "/" + name,
          one("additive", scale),
        ]),
      ),
      unit: "event",
      titles,
    });
    if (!result.ok) throw new Error(JSON.stringify(result.issues));
    for (const name of Object.keys(scales)) {
      const card = result.config.cards.find(
        ({ title }) => title === `${name} total`,
      )!;
      const read = (await readProjectPresetCard(
        env,
        result.config,
        card,
      )) as unknown as { queries: { current: TypedDataset }[] };
      const { current } = executeCanvasCardTransforms(
        [read.queries[0]!.current],
        [],
        card.transforms ?? [],
      );
      expect(current.issues, name).toEqual([]);
      const shown = current.datasets.at(-1)!.rows[0]!.values.valueMajor;
      expect(shown?.kind === "value" && Number(shown.value), name).toBe(5);
    }
  });

  it("offers each type its uses and waits for the records that count", () => {
    expect(rolesFor("boolean")).toEqual(["flag", "status", "ignore"]);
    expect(rolesFor("string")).not.toContain("additive");
    expect(rolesFor("number")).toEqual(
      expect.arrayContaining(["additive", "reading", "cumulative"]),
    );
    expect(rolesFor("number")).not.toContain("status");
    expect(sumScopeResolved(undefined)).toBe(false);
    expect(sumScopeResolved({ path: "/plan", values: [] })).toBe(false);
    expect(sumScopeResolved({ path: "/plan", values: ["pro"] })).toBe(true);
    expect(sumScopeResolved("all")).toBe(true);
  });

  const asAdditive = (entry: GuidedField, all: readonly GuidedField[]) => {
    const guess = guessField(eventKey, entry, all);
    return answerWith("additive", guess, answerWith(guess.role, guess));
  };

  it("asks about money whose currency it cannot tell", () => {
    const fee = field("/fee", "number", [100, 1000]);
    const ccy = field("/ccy", "string", ["CNY", "JPY"]);
    expect(asAdditive(fee, [fee, ccy]).unitField).toBe("/ccy");
    const unclear = [fee, field("/settled_in", "string", ["CNY", "JPY"])];
    expect(asAdditive(fee, unclear).unitField).toBeUndefined();
    // The currency closest above the amount speaks for it.
    const nested = [
      field("/order/item/total", "number", [100, 1000]),
      field("/currency", "string", ["USD", "EUR"]),
      field("/order/item/currency", "string", ["CNY", "JPY"]),
      field("/order/currency", "string", ["CNY", "USD"]),
    ];
    expect(asAdditive(nested[0]!, nested).unitField).toBe(
      "/order/item/currency",
    );
    const price = guessField(eventKey, field("/price", "number", [1]), unclear);
    expect(answerWith("reading", price).unitField).toBeUndefined();
  });

  it("takes a unit field only for the number it describes", () => {
    const number = (path: string) => field(path, "number", [3, 9]);
    const unit = (path: string) => field(path, "string", ["a", "b"]);
    for (const [name, other] of [
      ["/distanceKm", "/weightUnit"],
      ["/quantity", "/weightUnit"],
      ["/distanceKm", "/unit"],
    ] as const) {
      const all = [number(name), unit(other)];
      if (name === "/distanceKm" && other === "/unit")
        all.push(number("/battery"));
      const guess = guessField(eventKey, all[0]!, all);
      expect(guess.unitField, `${name} ${other}`).toBeUndefined();
      expect(asAdditive(all[0]!, all).unitField, name).toBeUndefined();
    }
    for (const [name, other] of [
      ["/temperature", "/tempUnit"],
      ["/netWeight", "/weightUnit"],
      ["/value", "/unit"],
      ["/重量", "/重量单位"],
    ] as const) {
      const all = [number(name), unit(other)];
      expect(guessField(eventKey, all[0]!, all).unitField, name).toBe(other);
    }
  });

  it("shows a running total for each of its units", () => {
    const result = generateGuidedAnalysis({
      siteId: "site-a",
      eventKey,
      fields: [
        field("/used", "number", [1, 2]),
        field("/unit", "string", ["GB", "MB"]),
      ],
      answers: {
        "/used": { role: "cumulative", unitField: "/unit", scale: 1 },
      },
      unit: "event",
      titles,
    });
    if (!result.ok) throw new Error(JSON.stringify(result.issues));
    expect(result.config.cards.map(({ title }) => title)).toEqual(
      expect.arrayContaining([
        "used (GB) distribution",
        "used (MB) distribution",
      ]),
    );
  });

  it("merges only fields that visibly rename each other", () => {
    const merged = (first: GuidedField, second: GuidedField) =>
      redundantFields(
        [first, second],
        {
          [first.path]: { role: "category" },
          [second.path]: { role: "category" },
        },
        [[first.path, second.path]],
      ).size;
    const text = (path: string, values: readonly string[]) =>
      field(path, "string", values);
    expect(
      merged(
        text("/account_id", ["a-1", "a-2", "a-3"]),
        text("/plan", ["free", "pro", "team"]),
      ),
    ).toBe(0);
    expect(
      merged(
        text("/planId", ["1", "2"]),
        text("/planName", ["Free", "Professional"]),
      ),
    ).toBe(1);
  });

  it("asks which unit a nested number is in when the event has only one", () => {
    const all = [
      field("/unit", "string", ["C", "F"]),
      field("/sensor/temperature", "number", [21, 70]),
      field("/sensor/humidity", "number", [40, 55]),
    ];
    for (const entry of all.slice(1)) {
      const guess = guessField(eventKey, entry, all);
      expect(
        answerWith("reading", guess).unitField,
        entry.path,
      ).toBeUndefined();
    }
  });

  it("keeps two fields that only share their values", () => {
    const merged = (first: GuidedField, second: GuidedField) =>
      redundantFields(
        [first, second],
        {
          [first.path]: { role: "category" },
          [second.path]: { role: "category" },
        },
        [[first.path, second.path]],
      ).size;
    const text = (path: string, values: readonly string[]) =>
      field(path, "string", values);
    expect(
      merged(
        text("/sourceLang", ["zh", "en"]),
        text("/targetLang", ["en", "zh"]),
      ),
    ).toBe(0);
    expect(
      merged(
        text("/account_id", ["1", "2"]),
        text("/plan", ["plan1", "plan2"]),
      ),
    ).toBe(0);
  });

  it("gives no total across units", async () => {
    const { db, env } = openPresetDatabase();
    const insert = db.prepare(`INSERT INTO events(
      site_pk, event_name_id, event_id, occurred_at, received_at, source,
      properties_json, node_count, payload_bytes
    ) VALUES (1, 12, ?, ?, ?, 'server', ?, 8, ?)`);
    for (const [index, currency] of ["CNY", "JPY", "KWD"].entries()) {
      const payload = JSON.stringify({ amount: 1500, currency });
      const at = REPORT.to - 1_000 - index;
      insert.run(`mixed-${index}`, at, at, payload, payload.length);
    }
    const result = generateGuidedAnalysis({
      siteId: "site-a",
      eventKey,
      fields: [
        field("/amount", "number", [1500]),
        field("/currency", "string", ["CNY", "JPY", "KWD"]),
      ],
      answers: {
        "/amount": { role: "additive", unitField: "/currency", scale: 1 },
      },
      unit: "event",
      titles,
    });
    if (!result.ok) throw new Error(JSON.stringify(result.issues));
    const card = result.config.cards.find(({ title }) =>
      title.startsWith("amount total"),
    )!;
    const read = (await readProjectPresetCard(
      env,
      result.config,
      card,
    )) as unknown as { queries: { current: TypedDataset }[] };
    const { current } = executeCanvasCardTransforms(
      [read.queries[0]!.current],
      [],
      card.transforms ?? [],
    );
    const model = buildCanvasViewModel(
      card.visualization,
      current.datasets,
      [],
      "fat",
    );
    expect(model.roles.value).toHaveLength(1);
    expect(focusTotal(model, "en")).toBeNull();
  });
});
