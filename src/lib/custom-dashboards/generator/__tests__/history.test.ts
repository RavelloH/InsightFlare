// @vitest-environment node
import { describe, expect, it } from "vitest";

import { historyOf } from "@/lib/custom-dashboards/generator/history";
import { READ_BUDGET } from "@/lib/custom-dashboards/generator/select";
import {
  recordEvents,
  shownRows,
} from "@/lib/custom-dashboards/presets/__tests__/business-events";
import { openPresetDatabase } from "@/lib/custom-dashboards/presets/__tests__/real-data";
import { isCountry } from "@/lib/custom-dashboards/presets/field-hints";
import { daily } from "@/lib/custom-dashboards/presets/metric-groups";
import type { Metric } from "@/lib/custom-dashboards/presets/metrics";

import { emptyCellsOf, planOf, readOf } from "./support";

const NAMES = [
  ["gh", "https://github.com/example/some-repository"],
  ["blog", "https://blog.example.net/a-page/with-a-name"],
  ["docs", "https://docs.example.net/getting-started"],
  ["chat", "https://chat.example.net/invite/to-a-room"],
  ["cv", "https://files.example.net/cv-of-this-year.pdf"],
  ["shop", "https://shop.example.net/from-a-short-link"],
  ["wiki", "https://wiki.example.net/the-main-page"],
  ["old", "https://archive.example.net/what-was-here"],
] as const;
const links = Array.from({ length: 240 }, (_, i) => {
  const [name, destination] = NAMES[Math.floor(((i * 37) % 240) ** 2 / 7200)]!;
  return {
    link_name: name,
    destination,
    hostname: i % 2 && name < "d" ? `${name}.example.com` : "example.com",
    country: ["US", "US", "DE", "FR", "JP"][(i * 7) % 5]!,
  };
});
const read = readOf(links, { twins: [["/destination", "/link_name"]] });
const plan = planOf(read, {}, {}, 30);
const cardOf = (key: string) => {
  const card = plan.cards.find((entry) => entry.key === key);
  if (!card) throw new Error(plan.cards.map((entry) => entry.key).join(" | "));
  return card;
};

describe("the days behind a number", () => {
  it("are shown unless another card shows them", () => {
    const unique = cardOf("distinct:/link_name").display.recipe;
    expect(unique.options).toMatchObject({ trend: "area" });
    expect(unique.queries).toHaveLength(2);
    expect(JSON.stringify(unique.queries[1])).toContain('"day"');
    // How many there are each day has a card of its own.
    const count = cardOf("count").display.recipe;
    expect(count.options).toMatchObject({ trend: "off" });
    expect(count.queries).toHaveLength(1);
    expect(plan.config).not.toBeNull();
    expect(emptyCellsOf(plan.config!.layout)).toEqual([0, 0, 0]);
  });

  it("take no more than is left of the reads", () => {
    const reads = plan.cards.reduce(
      (total, { display }) => total + display.recipe.queries.length,
      0,
    );
    expect(reads).toBeLessThanOrEqual(READ_BUDGET);
  });

  it("leave the number itself as it was", async () => {
    const { db, env } = openPresetDatabase();
    recordEvents(db, "business", links, 3 * 3_600_000);
    const rows = await shownRows(
      env,
      plan.config!,
      cardOf("distinct:/link_name").title,
    );
    expect(rows).toEqual([
      expect.objectContaining({
        value: new Set(links.map(({ link_name }) => link_name)).size,
      }),
    ]);
  });

  it("are worked out in the unit of the number", () => {
    const seconds = Array.from({ length: 300 }, (_, i) => ({
      wait: 1 + ((i * 7) % 50) / 10,
      stage: ["a", "b"][i % 2],
    }));
    const key = "own:wait";
    const made = planOf(
      readOf(seconds),
      {},
      {
        own: [
          {
            id: "wait",
            metric: {
              operation: "avg",
              path: "/wait",
              conditions: [],
              groups: [],
              unit: { kind: "duration", recorded: "s" },
            },
          },
        ],
      },
      10,
    );
    const { recipe } = made.cards.find((card) => card.key === key)!.display;
    expect(recipe.options).toMatchObject({ trend: "area" });
    expect(recipe.transforms).toHaveLength(2);
    expect(JSON.stringify(recipe.transforms![1]!.params)).not.toContain(
      '"figures"',
    );
  });

  it("need enough records, and a figure that a day has one of", () => {
    const of = (
      metric: Partial<Metric>,
      about = { records: 900, days: 30 },
      others: Metric[] = [],
    ) =>
      historyOf(
        {
          operation: "count",
          conditions: [],
          groups: [],
          unit: { kind: "none" },
          ...metric,
        },
        others,
        {
          records: about.records,
          read: readOf(
            Array.from({ length: about.records }, (_, i) => ({
              a: i,
              ...(i < 2 ? { rare: i } : {}),
            })),
          ),
        },
        about.days,
      );
    const sum = { operation: "sum", path: "/a" } as const;
    expect(of(sum)?.groups).toEqual([{ kind: "time", interval: "day" }]);
    expect(of(sum, { records: 900, days: 2 })).toBeNull();
    expect(of(sum, { records: 20, days: 30 })).toBeNull();
    expect(of({ operation: "avg", path: "/a" })).not.toBeNull();
    expect(
      of({ operation: "avg", path: "/a" }, { records: 90, days: 30 }),
    ).toBeNull();
    // Few of the records have it, or how many do is not known.
    expect(of({ operation: "avg", path: "/rare" })).toBeNull();
    expect(
      of({
        operation: "avg",
        path: "/a",
        conditions: [{ path: "/b", operator: "present", values: [] }],
      }),
    ).toBeNull();
    for (const operation of ["ratio", "share", "p95", "latest"] as const)
      expect(of({ operation, path: "/a" }), operation).toBeNull();
    expect(of({ ...sum, each: { by: "/id", keep: "latest" } })).toBeNull();
    expect(of({ ...sum, groups: [{ kind: "page" }] })).toBeNull();
    const shown = (metric: Partial<Metric>) =>
      daily({
        operation: "sum",
        conditions: [],
        groups: [{ kind: "field", path: "/b" }],
        unit: { kind: "none" },
        ...metric,
      });
    // Split by something, its days still add up to the same.
    expect(of(sum, undefined, [shown({ path: "/a" })])).toBeNull();
    expect(of(sum, undefined, [shown({ path: "/c" })])).not.toBeNull();
  });
});

describe("what a link event shows", () => {
  it("names a list after what it lists, and not after the addresses", () => {
    expect(cardOf("count:by:/link_name").title).toBe("Records by link_name");
    expect(cardOf("distinct:/link_name").title).toBe("Unique link_name");
  });

  it("sets no name against the address that is made from it", () => {
    const both = plan.cards.filter(({ key }) => /^count:by:\/\w+:\//.test(key));
    for (const { key } of both) expect(key).not.toMatch(/hostname/);
    // Words in common are no address: every two of these do meet.
    const words = Array.from({ length: 120 }, (_, i) => ({
      market: ["north", "south"][i % 2],
      product: ["north jacket", "south jacket"][(i >> 1) % 2],
    }));
    expect(planOf(readOf(words)).cards.map(({ key }) => key)).toContainEqual(
      expect.stringMatching(/^count:by:\/(market:\/product|product:\/market)$/),
    );
  });

  it("tells by its name whether a field is about countries", () => {
    for (const path of [
      "/country",
      "/countryCode",
      "/geo/country",
      "/ship_country_iso2",
      "/Country~1Region",
      "/国家",
      "/国家~1地区",
      "/访客国家代码",
      "/国コード",
      "/国家或地区",
      "/国家名称",
      "/country_地区",
      "/countryISOCode",
      "/countryISO2",
      "/country_of_origin",
      "/countryOfOrigin",
      "/country/countryCode",
    ])
      expect(isCountry(path), path).toBe(true);
    for (const path of [
      "/country_state",
      "/country_states",
      "/country~1state",
      "/country/city",
      "/countryLanguage",
      "/state",
      "/国家_省份",
      "/国家语言",
      "/county",
      "/destination",
      "/country_省份",
      "/country_语言",
      "/country/countryState",
      "/country_of_origin_state",
    ])
      expect(isCountry(path), path).toBe(false);
  });

  it("shows codes of countries as their names, in every chart", () => {
    const { displays } = cardOf("count:by:/country");
    expect(displays.length).toBeGreaterThan(2);
    for (const { id, recipe } of displays)
      expect(
        recipe.styles?.filter(({ style }) => style.valueDisplay === "country"),
        id,
      ).toHaveLength(1);
    // Also where the field has a name of its own already.
    for (const metric of [
      { operation: "quartiles", path: "/size" },
      { operation: "pair", path: "/size", other: "/weight" },
    ] as const) {
      const shaped = planOf(
        readOf(
          links.map((row, i) => ({ ...row, size: i % 97, weight: i % 89 })),
        ),
        {},
        {
          own: [
            {
              id: "shaped",
              metric: {
                ...metric,
                conditions: [],
                groups: [{ kind: "field", path: "/country" }],
                unit: { kind: "none" },
              },
            },
          ],
        },
      ).cards.find(({ key }) => key === "own:shaped")!;
      for (const { id, recipe } of shaped.displays) {
        const [style, ...more] = recipe.styles!.filter(
          ({ field }) => field === "group" || field === "category",
        );
        expect(more, id).toEqual([]);
        expect(style!.style, id).toMatchObject({
          label: expect.any(String),
          valueDisplay: "country",
        });
      }
    }
    // And where it is what a thing had last.
    const last = planOf(
      read,
      {},
      {
        own: [
          {
            id: "last",
            metric: {
              operation: "latest",
              path: "/country",
              conditions: [],
              groups: [{ kind: "field", path: "/link_name" }],
              unit: { kind: "none" },
            },
          },
        ],
      },
    ).cards.find(({ key }) => key === "own:last")!.display.recipe;
    expect(
      last.styles!.filter(({ style }) => style.valueDisplay === "country"),
    ).toEqual([expect.objectContaining({ field: last.bind.dimensions![1] })]);
    expect(
      JSON.stringify(
        planOf(
          readOf(
            links.map(({ link_name, country }) => ({
              link_name,
              "国家/地区": country,
            })),
          ),
        ).config,
      ),
    ).toContain('"valueDisplay":"country"');
    // Codes of states are none, whether by the name or by one of them.
    for (const [name, codes] of [
      ["country_state", ["CA", "DE"]],
      ["country", ["CA", "NY"]],
      ["国家_省份", ["CA", "DE"]],
      ["国家语言", ["CA", "DE"]],
    ] as const)
      expect(
        JSON.stringify(
          planOf(
            readOf(
              links.map(({ link_name }, i) => ({
                link_name,
                [name]: codes[i % 2],
              })),
            ),
          ).config,
        ),
        name,
      ).not.toContain('"valueDisplay":"country"');
    // A name or any other code is left as it was sent.
    const other = planOf(
      readOf(links.map((row) => ({ ...row, country: row.country + "1" }))),
      {},
      {},
      30,
    );
    expect(JSON.stringify(other.config)).not.toContain('"country"');
  });
});
