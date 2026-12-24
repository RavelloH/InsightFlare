import { describe, expect, it } from "vitest";

import { pushedCanvasFilter } from "@/lib/custom-dashboards/query/canvas-filter-pushdown";
import { parseBindingFilter } from "@/lib/custom-dashboards/query/effective-filters";

type Input = Parameters<typeof pushedCanvasFilter>;

const day = 86_400_000;
const visit = (id: string, field = id) => ({
  id,
  field: { kind: "visit", field },
});
const eq = (fieldId: string, value: unknown) => ({
  fieldId,
  operator: "eq",
  value,
});
const views = { id: "views", operation: "metric", metric: "views" };

function condition(
  change: {
    definition?: object;
    source?: object;
    predicates?: readonly object[];
    mode?: string;
    steps?: readonly object[];
    shown?: string;
    live?: readonly string[] | null;
    days?: number;
  } = {},
) {
  const {
    predicates = [eq("country", "US")],
    mode = "all",
    steps = [],
    shown = "kept",
    live = ["q", "kept"],
    days = 12,
  } = change;
  return pushedCanvasFilter(
    {
      transforms: [
        {
          id: "kept",
          kind: "filter",
          inputs: ["q"],
          params: { mode, predicates },
        },
        ...steps,
      ] as unknown as Input[0]["transforms"],
      visualization: {
        bindings: { measures: [{ datasetId: shown, fieldId: "views" }] },
      },
    },
    {
      id: "q",
      kind: "explore",
      source: { type: "site", siteId: "a", ...change.source },
      definition: {
        source: "visit",
        grain: "visit",
        dimensions: [visit("at", "visitedAt"), visit("country")],
        interval: "day",
        measures: [views],
        ...change.definition,
      },
    } as unknown as Input[1],
    live ? new Set(live) : undefined,
    { from: 0, to: days * day },
    100,
  );
}

describe("the condition a filtered query may read with", () => {
  it("names every fixed dimension in the filter language", () => {
    expect(condition()).toBe('geo.country eq "US"');
    // Quotes and backslashes come back from the filter language unchanged.
    const pageTitle = 'a "b" \\ c';
    const several = condition({
      definition: {
        dimensions: [visit("p", "pathname"), visit("t", "title")],
        interval: undefined,
      },
      predicates: [
        eq("t", pageTitle),
        { fieldId: "views", operator: "gt", value: 1 },
        eq("p", "/a"),
      ],
    });
    const root = JSON.stringify(parseBindingFilter(several!)?.root);
    expect(several).toMatch(/^page[.]path eq "[/]a" and page[.]title eq "/);
    expect(root).toContain(JSON.stringify(pageTitle));
    expect(root).toContain('"/a"');
    // One condition reads the same whichever way conditions combine, and a
    // step nothing shows is no reader.
    expect(condition({ mode: "any" })).toBe('geo.country eq "US"');
    expect(
      condition({ steps: [{ id: "unused", kind: "sort", inputs: ["q"] }] }),
    ).toBe('geo.country eq "US"');
  });

  it.each([
    ["an editor preview shows every result", { live: null }],
    ["several sites", { source: { type: "sites", siteIds: ["a", "b"] } }],
    ["Session rows", { definition: { source: "session" } }],
    ["a prepared analysis", { definition: { capability: "x" } }],
    ["statistics", { definition: { statistics: [{ id: "p" }] } }],
    [
      "bounces",
      {
        definition: {
          measures: [{ id: "b", operation: "metric", metric: "bounces" }],
        },
      },
    ],
    ["the chart shows the query itself", { shown: "q" }],
    [
      "two steps read it",
      {
        steps: [{ id: "other", kind: "sort", inputs: ["q"] }],
        live: ["q", "kept", "other"],
      },
    ],
    ["no step reads it", { live: ["q"] }],
    [
      "either condition is enough",
      { mode: "any", predicates: [eq("country", "US"), eq("at", 1)] },
    ],
    ["the dimension is open", { predicates: [eq("views", 1)] }],
    [
      "a condition other than equality",
      { predicates: [{ ...eq("country", "US"), operator: "ne" }] },
    ],
    ["a value that is no text", { predicates: [eq("country", null)] }],
    ["outer spaces", { predicates: [eq("country", " US")] }],
    ["an empty value", { predicates: [eq("country", "")] }],
    ["letters beyond ASCII", { predicates: [eq("country", "É")] }],
    [
      "a dimension its filter reads differently",
      { definition: { dimensions: [visit("country", "referrerHost")] } },
    ],
    [
      "utmSource uses session-entry attribution",
      { definition: { dimensions: [visit("country", "utmSource")] } },
    ],
    [
      "utmMedium uses session-entry attribution",
      { definition: { dimensions: [visit("country", "utmMedium")] } },
    ],
    [
      "utmCampaign uses session-entry attribution",
      { definition: { dimensions: [visit("country", "utmCampaign")] } },
    ],
    [
      "utmTerm uses session-entry attribution",
      { definition: { dimensions: [visit("country", "utmTerm")] } },
    ],
    [
      "utmContent uses session-entry attribution",
      { definition: { dimensions: [visit("country", "utmContent")] } },
    ],
    [
      "a utm dimension combined with another fixed dimension",
      {
        definition: {
          dimensions: [visit("p", "pathname"), visit("u", "utmSource")],
          interval: undefined,
        },
        predicates: [eq("p", "/a"), eq("u", "newsletter")],
      },
    ],
    ["time alone", { definition: { dimensions: [visit("at", "visitedAt")] } }],
    ["time without a period", { definition: { interval: undefined } }],
    ["more periods than a page holds", { days: 97 }],
    ["no dimension", { definition: { dimensions: undefined } }],
  ])("reads every page: %s", (_name, change) => {
    expect(condition(change)).toBeUndefined();
  });
});
