import { act, type ReactNode, useState } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";

import type { BindableField } from "@/components/dashboard/custom-dashboards/canvas-editor-model";
import { CanvasLegacyFormulaControl } from "@/components/dashboard/custom-dashboards/canvas-legacy-formula-control";
import { CanvasTransformControls } from "@/components/dashboard/custom-dashboards/canvas-transform-controls";
import type { CanvasTransform } from "@/lib/analytics/canvas-transforms-schema";
import { dashboardCardV2Schema } from "@/lib/custom-dashboards/contract/config-v2";
import { getMessages } from "@/lib/i18n/messages";

vi.mock("@insightflare/ui/auto-resizer", () => ({
  AutoResizer: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock("@insightflare/ui/auto-transition", () => ({
  AutoTransition: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock("@insightflare/ui/select", async () => {
  const { createContext, useContext, useEffect } = await import("react");
  const Name = createContext<{ label: string; put: (label: string) => void }>({
    label: "",
    put: () => undefined,
  });
  return {
    Select: ({
      children,
      value,
      disabled,
      onValueChange,
    }: {
      children: ReactNode;
      value: string;
      disabled?: boolean;
      onValueChange: (value: string) => void;
    }) => {
      const [label, put] = useState("");
      return (
        <Name.Provider value={{ label, put }}>
          <select
            aria-label={label}
            value={value}
            disabled={disabled}
            onChange={(event) => onValueChange(event.target.value)}
          >
            {children}
          </select>
        </Name.Provider>
      );
    },
    SelectTrigger: ({ "aria-label": label }: { "aria-label": string }) => {
      const { label: stored, put } = useContext(Name);
      useEffect(() => {
        if (stored !== label) put(label);
      }, [stored, label, put]);
      return null;
    },
    SelectValue: () => null,
    SelectContent: ({ children }: { children: ReactNode }) => children,
    SelectItem: ({
      children,
      value,
    }: {
      children: ReactNode;
      value: string;
    }) => <option value={value}>{children}</option>,
  };
});

const fixture = dashboardCardV2Schema.parse({
  id: "r06",
  queries: [
    {
      id: "q",
      kind: "fixed",
      shape: "scalar",
      definitionId: "traffic.views",
      source: { type: "site", siteId: "site" },
      context: { filterMode: "inherit" },
    },
  ],
  transforms: [],
  visualization: {
    mode: "preset",
    presetId: "metric",
    presetVersion: 1,
    bindings: { value: [{ datasetId: "q", fieldId: "value" }] },
  },
});

async function harness(
  action: (api: {
    click: (text: string, index?: number) => Promise<void>;
    choose: (label: string, value: string, index?: number) => Promise<void>;
    fill: (label: string, value: string, index?: number) => Promise<void>;
    optionsOf: (label: string, index?: number) => string[];
    isDisabled: (label: string, index?: number) => boolean;
    hasInput: (label: string, index?: number) => boolean;
    contents: () => string;
    result: () => CanvasTransform[];
  }) => Promise<void>,
  starting: CanvasTransform[] = [],
  withQueries = true,
  extraFields: readonly BindableField[] = [],
  replaceDefaultFields = false,
) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  let saved = starting;
  function Subject() {
    const [transforms, set] = useState(starting);
    return (
      <CanvasTransformControls
        card={{
          ...fixture,
          queries: withQueries ? fixture.queries : [],
          transforms,
        }}
        locale="en"
        fields={
          replaceDefaultFields
            ? extraFields
            : [
                {
                  datasetId: "q",
                  column: {
                    id: "value",
                    label: "Views",
                    type: "integer",
                    role: "measure",
                    unit: null,
                    nullable: false,
                    aggregation: null,
                    additivity: "additive",
                    semanticType: null,
                  },
                },
                {
                  datasetId: "q",
                  column: {
                    id: "page",
                    label: "Page",
                    type: "string",
                    role: "dimension",
                    unit: null,
                    nullable: false,
                    aggregation: null,
                    additivity: "unknown",
                    semanticType: null,
                  },
                },
                {
                  datasetId: "q",
                  column: {
                    id: "at",
                    label: "Time",
                    type: "instant",
                    role: "dimension",
                    unit: "epoch-ms",
                    nullable: false,
                    aggregation: null,
                    additivity: "unknown",
                    semanticType: "time-bucket",
                    timeInterval: "day",
                  },
                },
                ...extraFields,
              ]
        }
        onChange={(next) => {
          saved = next;
          set(next);
        }}
      />
    );
  }
  try {
    await act(async () => root.render(<Subject />));
    const find = <T,>(selector: string, index: number) => {
      const item = host.querySelectorAll(selector)[index];
      expect(item, selector + " #" + index).toBeDefined();
      return item as unknown as T;
    };
    await action({
      click: async (label, index = 0) => {
        const item = Array.from(host.querySelectorAll("button")).filter(
          (b) =>
            b.textContent === label || b.getAttribute("aria-label") === label,
        )[index];
        expect(item, label + " #" + index).toBeDefined();
        await act(async () => item!.click());
      },
      choose: async (label, value, index = 0) => {
        const select = find<HTMLSelectElement>(
          `select[aria-label="${label}"]`,
          index,
        );
        await act(async () => {
          select.value = value;
          select.dispatchEvent(new Event("change", { bubbles: true }));
        });
      },
      fill: async (label, value, index = 0) => {
        const input = find<HTMLInputElement>(
          `input[aria-label="${label}"]`,
          index,
        );
        await act(async () => {
          Object.getOwnPropertyDescriptor(
            HTMLInputElement.prototype,
            "value",
          )!.set!.call(input, value);
          input.dispatchEvent(new Event("input", { bubbles: true }));
        });
      },
      optionsOf: (label, index = 0) => {
        const select = find<HTMLSelectElement>(
          `select[aria-label="${label}"]`,
          index,
        );
        return Array.from(select.options).map((option) => option.value);
      },
      isDisabled: (label, index = 0) =>
        find<HTMLSelectElement>(`select[aria-label="${label}"]`, index)
          .disabled,
      hasInput: (label, index = 0) =>
        host.querySelectorAll(`input[aria-label="${label}"]`)[index] !==
        undefined,
      contents: () => host.textContent ?? "",
      result: () => saved,
    });
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
}

/** What a stored card returns for these steps. */
const stored = (transforms: CanvasTransform[]) =>
  dashboardCardV2Schema.parse(
    JSON.parse(JSON.stringify({ ...fixture, transforms })),
  ).transforms;

describe("Canvas calculations", () => {
  it("builds, edits and removes a named formula with fields picked from the data", async () => {
    await harness(async ({ click, fill, choose, contents, result }) => {
      await click("Add calculation");
      expect(contents()).toContain("Compute new fields from variables");
      await click("Add");
      expect(contents()).toContain("This is required");
      expect(result()).toEqual([]);
      await click("Add Variable");
      await choose("Field · v1", "value");
      await fill("Expression", "v1 * 2");
      await fill("Display name", "Double views");
      await click("Add result");
      await fill("Expression", "42", 1);
      await fill("Result field name", "result_1", 1);
      await click("Add");
      expect(contents()).toContain("duplicate output ID");
      await fill("Result field name", "result_2", 1);
      await click("Add");
      expect(result()[0]).toMatchObject({
        kind: "formula",
        inputs: ["q"],
        params: {
          dialect: "expr-v1",
          outputs: [
            {
              fieldId: "result_1",
              label: "Double views",
              expression: "v1 * 2",
              variables: [
                { name: "v1", ref: { datasetId: "q", fieldId: "value" } },
              ],
            },
            { fieldId: "result_2", expression: "42" },
          ],
        },
      });
      expect(contents()).toContain("Step 1 · Formula");
      expect(contents()).toContain("Input: q");
      await click("Edit");
      await fill("Expression", "v1 + 1");
      await click("Cancel");
      expect(result()[0]).toMatchObject({
        params: { outputs: [{ expression: "v1 * 2" }, {}] },
      });
      await click(`Remove · ${result()[0]!.id}`);
      expect(result()).toEqual([]);
    });
  });

  it("appends two different same-query branches and edits their order after reopening", async () => {
    await harness(async ({ click, choose, contents, result }) => {
      await click("Add calculation");
      await choose("Calculation", "union");
      await click("Add");
      expect(result()).toEqual([]);
      expect(contents()).toContain("Choose two different inputs");
    });
    const branches: CanvasTransform[] = ["first", "second"].map((id) => ({
      id,
      kind: "filter",
      inputs: ["q"],
      params: {
        mode: "all",
        predicates: [{ fieldId: "value", operator: "isPresent" }],
      },
    }));
    let saved: CanvasTransform[] = [];
    await harness(async ({ click, choose, contents, result }) => {
      await click("Add calculation");
      await choose("Calculation", "union");
      await choose("Left data", "first");
      await choose("Right data", "second");
      expect(contents()).toContain("Overlapping rows appear twice");
      await click("Add");
      expect(result().at(-1)).toMatchObject({
        kind: "union",
        inputs: ["first", "second"],
        params: { mode: "append" },
      });
      saved = dashboardCardV2Schema.parse(
        JSON.parse(JSON.stringify({ ...fixture, transforms: result() })),
      ).transforms;
    }, branches);
    await harness(async ({ click, choose, result }) => {
      await click("Edit", 2);
      await choose("Left data", "second");
      await choose("Right data", "first");
      await click("Save");
      expect(result()).toEqual([
        ...branches,
        { ...saved[2], inputs: ["second", "first"] },
      ]);
    }, saved);
  });

  it("appends separate inputs under names, then reopens them", async () => {
    const before: CanvasTransform[] = [
      {
        id: "totals",
        kind: "group",
        inputs: ["q"],
        params: {
          keys: ["page"],
          measures: [{ as: "value", fieldId: "value", operator: "sum" }],
        },
      },
    ];
    let saved: CanvasTransform[] = [];
    await harness(async ({ click, fill, choose, contents, result }) => {
      await click("Add calculation");
      await choose("Calculation", "union");
      await choose("Left data", "q");
      await choose("Right data", "totals");
      // Unnamed inputs are not saved.
      await click("Add");
      expect(result()).toEqual(before);
      expect(contents()).toContain("This is required");
      await fill("Name for the left data", "Every row");
      await fill("Name for the right data", "Totals");
      await fill("Result field name", "origin");
      await click("Add");
      expect(result().at(-1)).toMatchObject({
        kind: "union",
        inputs: ["q", "totals"],
        params: {
          mode: "append",
          source: { as: "origin", labels: ["Every row", "Totals"] },
        },
      });
      saved = stored(result());
    }, before);
    await harness(async ({ click, fill, choose, contents, result }) => {
      await click("Edit", 1);
      await choose("Tell the inputs apart", "unnamed");
      await click("Save");
      // Separate results cannot be appended without names.
      expect(contents()).toContain("Choose two different inputs");
      expect(result()).toEqual(saved);
      await choose("Tell the inputs apart", "named");
      await fill("Name for the left data", "All");
      await fill("Name for the right data", "Sums");
      await click("Save");
      expect(result()[1]).toMatchObject({
        params: { source: { as: "source", labels: ["All", "Sums"] } },
      });
    }, saved);
  });

  it("fills missing periods of a query and combines days into weeks", async () => {
    const before: CanvasTransform[] = [
      {
        id: "first",
        kind: "sort",
        inputs: ["q"],
        params: {
          order: [{ fieldId: "value", direction: "asc", absent: "last" }],
        },
      },
    ];
    let saved: CanvasTransform[] = [];
    await harness(async ({ click, fill, choose, result }) => {
      await click("Add calculation");
      await choose("Input data", "first");
      await choose("Calculation", "gapFill");
      await choose("Time field", "at");
      await choose("Periods without data", "previous");
      await choose("Periods without data", "empty");
      await click("Add");
      // Only a query proves that nothing was recorded, so it is the input.
      expect(result().at(-1)).toMatchObject({
        kind: "gapFill",
        inputs: ["q"],
        params: { timeField: "at", missing: "empty" },
      });
      await click("Add calculation");
      await choose("Calculation", "group");
      await choose("Input data", "q");
      await click("Add Field");
      await choose("Field 1", "at", 0);
      await choose("Combine periods into", "month");
      await choose("Combine periods into", "week");
      await choose("Field 1", "value", 1);
      await fill("Result field name", "weekly");
      await click("Add");
      expect(result().at(-1)).toMatchObject({
        kind: "group",
        params: {
          keys: ["at"],
          time: { fieldId: "at", interval: "week" },
          measures: [{ as: "weekly", fieldId: "value", operator: "sum" }],
        },
      });
      saved = stored(result());
    }, before);
    await harness(async ({ click, choose, result }) => {
      await click("Edit", 2);
      await choose("Combine periods into", "asQueried");
      await click("Save");
      expect(result()[2]!.params).not.toHaveProperty("time");
      await click("Edit", 2);
      await choose("Combine periods into", "month");
      // Another key no longer has periods to combine.
      await choose("Field 1", "page", 0);
      await click("Save");
      expect(result()[2]!.params).toMatchObject({ keys: ["page"] });
      expect(result()[2]!.params).not.toHaveProperty("time");
    }, saved);
  });

  it("authors a ratio of totals and a combined spread, then reopens them", async () => {
    let saved: CanvasTransform[] = [];
    await harness(async ({ click, fill, choose, result }) => {
      await click("Add calculation");
      await choose("Calculation", "group");
      await choose("Summarize as", "ratioOfSums");
      await choose("Field 1", "value");
      await fill("Result field name", "rate");
      await click("Add");
      expect(result()).toEqual([]);
      await choose("Divide by 1", "value");
      await click("Add summary");
      await choose("Summarize as", "pooledVariance", 1);
      await choose("Field 2", "value");
      await choose("Average of the same field 2", "value");
      await choose("Known values of the same field 2", "value");
      await fill("Result field name", "spread", 1);
      await click("Add");
      expect(result()).toMatchObject([
        {
          kind: "group",
          params: {
            measures: [
              {
                operator: "ratioOfSums",
                fieldId: "value",
                denominatorFieldId: "value",
                as: "rate",
              },
              {
                operator: "pooledVariance",
                fieldId: "value",
                meanFieldId: "value",
                weightFieldId: "value",
                as: "spread",
              },
            ],
          },
        },
      ]);
      saved = stored(result());
    });
    await harness(async ({ click, choose, result }) => {
      await click("Edit");
      await choose("Summarize as", "sum", 0);
      await choose("Summarize as", "avg", 1);
      await click("Save");
      expect(result()[0]?.params).toEqual({
        keys: [],
        measures: [
          { operator: "sum", fieldId: "value", as: "rate" },
          { operator: "avg", fieldId: "value", as: "spread" },
        ],
      });
    }, saved);
  });

  it("authors an exact conversion without overwriting its source and reopens it for editing", async () => {
    let saved: CanvasTransform[] = [];
    await harness(async ({ click, fill, choose, contents, result }) => {
      await click("Add calculation");
      await choose("Calculation", "cast");
      await choose("Field", "page");
      // The draft started as integer → text. Changing the field must not silently
      // change its meaning, nor allow this mode to pass for a string column.
      await click("Add");
      expect(contents()).toContain("compatible types and units");
      expect(result()).toEqual([]);
      await choose("Conversion", "text-to-integer");
      await fill("Result field name", "value");
      await click("Add");
      expect(contents()).toContain("input already has this field");
      expect(result()).toEqual([]);
      await fill("Result field name", "page_as_number");
      await click("Add");
      expect(result()).toEqual([
        {
          id: expect.any(String),
          kind: "cast",
          inputs: ["q"],
          params: {
            fieldId: "page",
            mode: "text-to-integer",
            as: "page_as_number",
          },
        },
      ]);
      // Reopen the ordinary persisted config shape, not a retained React draft.
      saved = dashboardCardV2Schema.parse(
        JSON.parse(
          JSON.stringify({
            ...fixture,
            transforms: result(),
          }),
        ),
      ).transforms;
    });
    await harness(async ({ click, fill, choose, contents, result }) => {
      expect(contents()).toContain("Convert field type");
      await click("Edit");
      await choose("Field", "value");
      await choose("Conversion", "integer-to-text");
      await fill("Result field name", "views_as_text");
      await click("Save");
      expect(result()).toEqual([
        {
          id: saved[0]!.id,
          kind: "cast",
          inputs: ["q"],
          params: {
            fieldId: "value",
            mode: "integer-to-text",
            as: "views_as_text",
          },
        },
      ]);
    }, saved);
  });

  it("sets an optional row limit, preserves it while editing order, and removes it without changing the old sort contract", async () => {
    let saved: CanvasTransform[] = [];
    await harness(async ({ click, choose, fill, contents, result }) => {
      await click("Add calculation");
      await choose("Calculation", "sort");
      await choose("Sort field 1", "value");
      await fill("Maximum rows (optional)", "2");
      await choose("Direction", "desc");
      expect(contents()).toContain("Ties use the unique row key");
      await click("Add");
      const [created] = result();
      expect(created).toMatchObject({
        kind: "sort",
        inputs: ["q"],
        params: {
          limit: 2,
          order: [{ fieldId: "value", direction: "desc", absent: "last" }],
        },
      });
      saved = dashboardCardV2Schema.parse(
        JSON.parse(JSON.stringify({ ...fixture, transforms: result() })),
      ).transforms;
    });
    await harness(async ({ click, fill, result }) => {
      await click("Edit");
      await fill("Maximum rows (optional)", "51");
      await click("Save");
      expect(result()).toEqual(saved);
      await fill("Maximum rows (optional)", "");
      await click("Save");
      expect(result()).toEqual([
        {
          id: saved[0]!.id,
          kind: "sort",
          inputs: ["q"],
          params: {
            order: [{ fieldId: "value", direction: "desc", absent: "last" }],
          },
        },
      ]);
    }, saved);
  });

  it("lets a later result read an earlier one", async () => {
    await harness(async ({ click, fill, choose, result }) => {
      await click("Add calculation");
      await click("Add Variable");
      await choose("Field · v1", "value");
      await fill("Expression", "v1 * 2");
      await click("Add result");
      await fill("Result field name", "result_2", 1);
      await click("Add Variable", 1);
      const draft = document.querySelector(
        'select[aria-label="From"]',
      ) as unknown as HTMLSelectElement;
      const own = Array.from(draft.options).at(-1)!.value;
      await choose("From", own);
      await choose("Field · v1", "result_1", 1);
      await fill("Expression", "v1 + 1", 1);
      await click("Add");
      expect(result()[0]).toMatchObject({
        params: {
          outputs: [
            {},
            {
              fieldId: "result_2",
              variables: [{ ref: { datasetId: own, fieldId: "result_1" } }],
            },
          ],
        },
      });
    });
  });

  it("sorts and filters with worded choices", async () => {
    await harness(async ({ click, fill, choose, result, contents }) => {
      await click("Add calculation");
      await choose("Calculation", "sort");
      expect(contents()).toContain("Descending");
      await choose("Sort field 1", "value");
      await choose("Direction", "desc");
      await choose("Empty values", "first");
      await click("Add Sort field");
      await click("Remove · Sort field 2");
      await click("Add");
      expect(result()[0]).toMatchObject({
        kind: "sort",
        params: {
          order: [{ fieldId: "value", direction: "desc", absent: "first" }],
        },
      });
      await click("Add calculation");
      await choose("Calculation", "filter");
      await choose("Input data", result()[0]!.id);
      await choose("Match", "any");
      // The sorted step has not been read yet: fields are typed by ID.
      await fill("Field 1", "value");
      await choose("Comparison", "gt");
      await choose("Value type", "number");
      await choose("Value type", "boolean");
      await choose("Value", "true");
      await choose("Value type", "text");
      await fill("Value", "10");
      await click("Add condition");
      await fill("Field 2", "value");
      await choose("Comparison", "isMissing", 1);
      await click("Add");
      expect(result()[1]).toMatchObject({
        kind: "filter",
        inputs: [result()[0]!.id],
        params: {
          mode: "any",
          predicates: [
            { fieldId: "value", operator: "gt", value: "10" },
            { fieldId: "value", operator: "isMissing" },
          ],
        },
      });
      expect(contents()).toContain("Step 2 · Filter rows");
    });
  });

  it("authors a conditional and a weighted summary, then reopens and clears them", async () => {
    let saved: CanvasTransform[] = [];
    await harness(async ({ click, fill, choose, contents, result }) => {
      await click("Add calculation");
      await choose("Calculation", "group");
      await choose("Summarize as", "countRows");
      await choose("Rows to include 1", "matching");
      // An unfinished condition is not saved as "all rows".
      await click("Add");
      expect(result()).toEqual([]);
      expect(contents()).toContain("#1 · Rows to include · Conditions · #1");
      await choose("Condition field 1 · 1", "value");
      await choose("Comparison", "ge");
      await choose("Value type", "number");
      await fill("Value", "2");
      await fill("Result field name", "busy");
      await click("Add summary");
      await choose("Summarize as", "weightedAvg", 1);
      await choose("Field 2", "value");
      await fill("Result field name", "mean", 1);
      await click("Add");
      expect(result()).toEqual([]);
      await choose("Weight by 2", "value");
      await click("Add");
      expect(result()).toMatchObject([
        {
          kind: "group",
          params: {
            keys: [],
            measures: [
              {
                operator: "countRows",
                as: "busy",
                where: {
                  mode: "all",
                  predicates: [{ fieldId: "value", operator: "ge", value: 2 }],
                },
              },
              {
                operator: "weightedAvg",
                fieldId: "value",
                weightFieldId: "value",
                as: "mean",
              },
            ],
          },
        },
      ]);
      saved = dashboardCardV2Schema.parse(
        JSON.parse(JSON.stringify({ ...fixture, transforms: result() })),
      ).transforms;
    });
    await harness(async ({ click, choose, result }) => {
      await click("Edit");
      await choose("Rows to include 1", "every");
      // A weight never survives on a summary that cannot use it.
      await choose("Summarize as", "max", 1);
      await click("Save");
      expect(result()).toEqual([
        {
          ...saved[0],
          params: {
            keys: [],
            measures: [
              { operator: "countRows", as: "busy" },
              { operator: "max", fieldId: "value", as: "mean" },
            ],
          },
        },
      ]);
    }, saved);
  });

  it("authors group, window, pivot, normalize, series and combine steps", async () => {
    await harness(async ({ click, fill, choose, result }) => {
      await click("Add calculation");
      await choose("Calculation", "group");
      await click("Add Field");
      await choose("Field 1", "page");
      await choose("Summarize as", "countRows");
      await click("Add summary");
      await choose("Summarize as", "avg", 1);
      await choose("Field 2", "value");
      await fill("Result field name", "mean", 1);
      await click("Add");
      expect(result()[0]).toMatchObject({
        kind: "group",
        inputs: ["q"],
        params: {
          keys: ["page"],
          measures: [
            { operator: "countRows", as: "total" },
            { operator: "avg", fieldId: "value", as: "mean" },
          ],
        },
      });

      await click("Add calculation");
      await choose("Calculation", "window");
      await choose("Input data", "q");
      await choose("Calculation", "rank", 1);
      await choose("Calculation", "rollingSum", 1);
      await choose("Field", "value");
      await choose("Sort field 1", "page");
      await fill("Result field name", "rolling");
      await click("Add");
      expect(result()[1]).toMatchObject({
        kind: "window",
        params: {
          operation: "rollingSum",
          frame: 3,
          fieldId: "value",
          as: "rolling",
          order: [{ fieldId: "page" }],
        },
      });

      await click("Add calculation");
      await choose("Calculation", "pivot");
      await choose("Input data", "q");
      await choose("Field to spread into columns", "page");
      await choose("Field 1", "value");
      await click("Add");
      expect(result()[2]).toMatchObject({
        kind: "pivot",
        params: { columnField: "page", rowFields: [], measures: ["value"] },
      });

      await click("Add calculation");
      await choose("Calculation", "normalize");
      await choose("Input data", "q");
      await choose("Field", "value");
      await click("Add");
      expect(result()[3]).toMatchObject({
        kind: "normalize",
        params: { method: "percentOfTotal", fieldId: "value", as: "share" },
      });

      await click("Add calculation");
      await choose("Calculation", "seriesSplit");
      await choose("Input data", "q");
      await choose("Series field", "page");
      await choose("Rank by field", "value");
      await choose("Remaining series", "verified");
      await click("Add");
      expect(result()[4]).toMatchObject({
        kind: "seriesSplit",
        params: {
          seriesField: "page",
          weightField: "value",
          limit: 5,
          other: "verified",
        },
      });

      await click("Add calculation");
      await choose("Calculation", "align");
      await choose("Left data", "q");
      await choose("Right data", result()[3]!.id);
      await choose("Left field 1", "page");
      await fill("Right field 1", "page");
      await click("Add");
      expect(result()[5]).toMatchObject({
        kind: "align",
        inputs: ["q", result()[3]!.id],
        params: {
          mode: "left",
          broadcast: "none",
          keys: [{ left: "page", right: "page" }],
        },
      });
    });
  });

  it("names existing steps and offers nothing without data", async () => {
    await harness(
      async ({ contents, result }) => {
        expect(contents()).toContain("Step 1 · Choose fields");
        expect(result()[0]).toHaveProperty("id", "kept");
      },
      [
        {
          id: "kept",
          kind: "project",
          inputs: ["q"],
          params: { fields: [{ fieldId: "value" }] },
        },
      ],
    );
    await harness(
      async ({ contents }) => {
        expect(
          Array.from(document.querySelectorAll("button")).find(
            (button) => button.textContent === "Add calculation",
          ),
        ).toHaveProperty("disabled", true);
        expect(contents()).not.toContain("Compute new fields");
      },
      [],
      false,
    );
  });

  it("distinguishes additive vs equal-weight averageable columns and prevents raw ID fallback when a known schema has zero eligible columns", async () => {
    const nonAdditiveFields: readonly BindableField[] = [
      {
        datasetId: "q",
        column: {
          id: "visitors",
          label: "Visitors",
          type: "integer",
          role: "measure",
          unit: "count",
          nullable: true,
          aggregation: "traffic.visitors",
          additivity: "non-additive",
          semanticType: "count",
        },
      },
      {
        datasetId: "q",
        column: {
          id: "bounceRate",
          label: "Bounce rate",
          type: "number",
          role: "measure",
          unit: "ratio",
          nullable: true,
          aggregation: "ratio",
          additivity: "non-additive",
          semanticType: "ratio",
        },
      },
      {
        datasetId: "q",
        column: {
          id: "avgDuration",
          label: "Avg duration",
          type: "number",
          role: "measure",
          unit: "ms",
          nullable: true,
          aggregation: "avg",
          additivity: "non-additive",
          semanticType: "duration",
        },
      },
    ];

    await harness(
      async ({ click, choose, optionsOf, hasInput }) => {
        // WindowParameters: sums require additive columns; equal-weight averages
        // allow additive columns and per-row distinct counts while hiding ratios/averages.
        await click("Add calculation");
        await choose("Calculation", "window");
        await choose("Input data", "q");
        for (const operation of ["rollingSum", "cumulativeSum"]) {
          await choose("Calculation", operation, 1);
          expect(optionsOf("Field")).toEqual(["value"]);
        }
        for (const operation of ["rollingAvg", "cumulativeAvg"]) {
          await choose("Calculation", operation, 1);
          expect(optionsOf("Field")).toEqual(["value", "visitors"]);
        }
        // Other window operations keep all columns.
        for (const operation of ["difference", "rateOfChange", "lag"]) {
          await choose("Calculation", operation, 1);
          expect(optionsOf("Field")).toEqual([
            "value",
            "page",
            "at",
            "visitors",
            "bounceRate",
            "avgDuration",
          ]);
        }

        // GroupParameters: sum, ratioOfSums, and additive companion fields expose
        // only additive columns; avg exposes additive + per-row distinct counts.
        await choose("Calculation", "group");
        await choose("Summarize as", "sum");
        expect(optionsOf("Field 1")).toEqual(["value"]);
        await choose("Summarize as", "avg");
        expect(optionsOf("Field 1")).toEqual(["value", "visitors"]);
        await choose("Summarize as", "ratioOfSums");
        expect(optionsOf("Field 1")).toEqual(["value"]);
        expect(optionsOf("Divide by 1")).toEqual(["value"]);

        await choose("Summarize as", "weightedAvg");
        expect(optionsOf("Field 1")).toEqual([
          "value",
          "page",
          "at",
          "visitors",
          "bounceRate",
          "avgDuration",
        ]);
        expect(optionsOf("Weight by 1")).toEqual(["value"]);

        await choose("Summarize as", "pooledVariance");
        expect(optionsOf("Field 1")).toEqual([
          "value",
          "page",
          "at",
          "visitors",
          "bounceRate",
          "avgDuration",
        ]);
        expect(optionsOf("Average of the same field 1")).toEqual([
          "value",
          "page",
          "at",
          "visitors",
          "bounceRate",
          "avgDuration",
        ]);
        expect(optionsOf("Known values of the same field 1")).toEqual([
          "value",
        ]);

        await choose("Summarize as", "min");
        expect(optionsOf("Field 1")).toEqual([
          "value",
          "page",
          "at",
          "visitors",
          "bounceRate",
          "avgDuration",
        ]);

        // Before input columns are known, field selection remains editable by raw field ID.
        await choose("Input data", "prev");
        await choose("Summarize as", "avg");
        expect(hasInput("Field 1")).toBe(true);
        await choose("Calculation", "window");
        await choose("Input data", "prev");
        await choose("Calculation", "rollingAvg", 1);
        expect(hasInput("Field")).toBe(true);
      },
      [
        {
          id: "prev",
          kind: "filter",
          inputs: ["q"],
          params: {
            mode: "all",
            predicates: [{ fieldId: "value", operator: "isPresent" }],
          },
        },
      ],
      true,
      nonAdditiveFields,
    );

    // Known schema with zero eligible columns must NOT fall back to raw ID text input.
    const onlyRatios: readonly BindableField[] = [
      {
        datasetId: "q",
        column: {
          id: "at",
          label: "Date",
          type: "instant",
          role: "dimension",
          unit: "epoch-ms",
          nullable: false,
          aggregation: null,
          additivity: "unknown",
          semanticType: "time-bucket",
          timeInterval: "day",
        },
      },
      nonAdditiveFields[1]!,
      nonAdditiveFields[2]!,
    ];
    await harness(
      async ({ click, choose, optionsOf, isDisabled, hasInput }) => {
        await click("Add calculation");
        await choose("Calculation", "window");
        await choose("Input data", "q");
        for (const operation of [
          "rollingAvg",
          "cumulativeAvg",
          "rollingSum",
          "cumulativeSum",
        ]) {
          await choose("Calculation", operation, 1);
          expect(hasInput("Field")).toBe(false);
          expect(optionsOf("Field")).toEqual([]);
          expect(isDisabled("Field")).toBe(true);
        }

        await choose("Calculation", "group");
        for (const operator of ["sum", "avg", "ratioOfSums"]) {
          await choose("Summarize as", operator);
          expect(hasInput("Field 1")).toBe(false);
          expect(optionsOf("Field 1")).toEqual([]);
          expect(isDisabled("Field 1")).toBe(true);
        }
        expect(hasInput("Divide by 1")).toBe(false);
        expect(optionsOf("Divide by 1")).toEqual([]);
        expect(isDisabled("Divide by 1")).toBe(true);

        await choose("Summarize as", "weightedAvg");
        expect(hasInput("Weight by 1")).toBe(false);
        expect(optionsOf("Weight by 1")).toEqual([]);
        expect(isDisabled("Weight by 1")).toBe(true);
      },
      [],
      true,
      onlyRatios,
      true,
    );

    // Shifted (lag/lead) outputs preserve equal-weight average eligibility in
    // the editor for qualifying counts without offering shifted rates/durations
    // or making shifted columns additive for sums.
    for (const shiftOp of ["lag", "lead"] as const) {
      const shiftedMixedFields: readonly BindableField[] = [
        {
          datasetId: "shifted",
          column: {
            id: "at",
            label: "Date",
            type: "instant",
            role: "dimension",
            unit: "epoch-ms",
            nullable: false,
            aggregation: null,
            additivity: "unknown",
            semanticType: "time-bucket",
            timeInterval: "day",
          },
        },
        {
          datasetId: "shifted",
          column: {
            id: "shiftedVisitors",
            label: "Shifted visitors",
            type: "integer",
            role: "measure",
            unit: "count",
            nullable: true,
            aggregation: `result:${shiftOp}`,
            additivity: "non-additive",
            semanticType: "count",
            equalWeightAverageable: true,
          },
        },
        {
          datasetId: "shifted",
          column: {
            id: "shiftedBounceRate",
            label: "Shifted bounce rate",
            type: "number",
            role: "measure",
            unit: "ratio",
            nullable: true,
            aggregation: `result:${shiftOp}`,
            additivity: "non-additive",
            semanticType: "ratio",
          },
        },
        {
          datasetId: "shifted",
          column: {
            id: "shiftedAvgDuration",
            label: "Shifted average duration",
            type: "number",
            role: "measure",
            unit: "ms",
            nullable: true,
            aggregation: `result:${shiftOp}`,
            additivity: "non-additive",
            semanticType: "duration",
          },
        },
      ];

      await harness(
        async ({ click, choose, optionsOf, isDisabled, hasInput }) => {
          await click("Add calculation");
          await choose("Calculation", "window");
          await choose("Input data", "shifted");

          for (const operation of ["rollingAvg", "cumulativeAvg"]) {
            await choose("Calculation", operation, 1);
            expect(optionsOf("Field")).toEqual(["shiftedVisitors"]);
            expect(isDisabled("Field")).toBe(false);
          }

          // Shifted columns remain non-additive -> known schema with zero additive fields stays disabled.
          for (const operation of ["rollingSum", "cumulativeSum"]) {
            await choose("Calculation", operation, 1);
            expect(hasInput("Field")).toBe(false);
            expect(optionsOf("Field")).toEqual([]);
            expect(isDisabled("Field")).toBe(true);
          }

          await choose("Calculation", "group");
          await choose("Input data", "shifted");
          await choose("Summarize as", "avg");
          expect(optionsOf("Field 1")).toEqual(["shiftedVisitors"]);
          expect(isDisabled("Field 1")).toBe(false);

          await choose("Summarize as", "sum");
          expect(hasInput("Field 1")).toBe(false);
          expect(optionsOf("Field 1")).toEqual([]);
          expect(isDisabled("Field 1")).toBe(true);
        },
        [
          {
            id: "shifted",
            kind: "window",
            inputs: ["q"],
            params: {
              operation: shiftOp,
              fieldId: "visitors",
              as: "shiftedVisitors",
              offset: 1,
              partitionBy: [],
              order: [{ fieldId: "at", direction: "asc", absent: "last" }],
              warmup: "null",
              gap: "availableOnly",
              ties: "competition",
            },
          },
        ],
        true,
        shiftedMixedFields,
        true,
      );

      // Known schema with only shifted rates/durations keeps known-empty disabled selector.
      const shiftedOnlyIneligible = shiftedMixedFields.filter(
        ({ column }) => column.id !== "shiftedVisitors",
      );
      await harness(
        async ({ click, choose, optionsOf, isDisabled, hasInput }) => {
          await click("Add calculation");
          await choose("Calculation", "window");
          await choose("Input data", "shifted");
          for (const operation of ["rollingAvg", "cumulativeAvg"]) {
            await choose("Calculation", operation, 1);
            expect(hasInput("Field")).toBe(false);
            expect(optionsOf("Field")).toEqual([]);
            expect(isDisabled("Field")).toBe(true);
          }
          await choose("Calculation", "group");
          await choose("Input data", "shifted");
          await choose("Summarize as", "avg");
          expect(hasInput("Field 1")).toBe(false);
          expect(optionsOf("Field 1")).toEqual([]);
          expect(isDisabled("Field 1")).toBe(true);
        },
        [
          {
            id: "shifted",
            kind: "window",
            inputs: ["q"],
            params: {
              operation: shiftOp,
              fieldId: "bounceRate",
              as: "shiftedBounceRate",
              offset: 1,
              partitionBy: [],
              order: [{ fieldId: "at", direction: "asc", absent: "last" }],
              warmup: "null",
              gap: "availableOnly",
              ties: "competition",
            },
          },
        ],
        true,
        shiftedOnlyIneligible,
        true,
      );
    }

    // Estimated gapFill outputs (previous/next/linear) retain their source
    // aggregation name (e.g. traffic.visitors / traffic.sessions) but carry
    // explicit equalWeightAverageable: false provenance, so the editor must
    // exclude them from equal-weight average selectors (with disabled Pick and
    // no raw input fallback when zero eligible fields remain), while preserving
    // empty gapFill columns.
    const estimatedGapFillFields: readonly BindableField[] = [
      {
        datasetId: "filled",
        column: {
          id: "at",
          label: "Date",
          type: "instant",
          role: "dimension",
          unit: "epoch-ms",
          nullable: false,
          aggregation: null,
          additivity: "unknown",
          semanticType: "time-bucket",
          timeInterval: "day",
        },
      },
      {
        datasetId: "filled",
        column: {
          id: "visitors",
          label: "Visitors",
          type: "integer",
          role: "measure",
          unit: "count",
          nullable: true,
          aggregation: "traffic.visitors",
          additivity: "non-additive",
          semanticType: "count",
          equalWeightAverageable: false,
        },
      },
      {
        datasetId: "filled",
        column: {
          id: "sessions",
          label: "Sessions",
          type: "number",
          role: "measure",
          unit: "count",
          nullable: true,
          aggregation: "traffic.sessions",
          additivity: "non-additive",
          semanticType: "count",
          equalWeightAverageable: false,
        },
      },
    ];

    for (const missing of ["previous", "next", "linear"] as const) {
      await harness(
        async ({ click, choose, optionsOf, isDisabled, hasInput }) => {
          await click("Add calculation");
          await choose("Calculation", "window");
          await choose("Input data", "filled");

          for (const operation of ["rollingAvg", "cumulativeAvg"]) {
            await choose("Calculation", operation, 1);
            expect(hasInput("Field")).toBe(false);
            expect(optionsOf("Field")).toEqual([]);
            expect(isDisabled("Field")).toBe(true);
          }

          await choose("Calculation", "group");
          await choose("Input data", "filled");
          await choose("Summarize as", "avg");
          expect(hasInput("Field 1")).toBe(false);
          expect(optionsOf("Field 1")).toEqual([]);
          expect(isDisabled("Field 1")).toBe(true);
        },
        [
          {
            id: "filled",
            kind: "gapFill",
            inputs: ["q"],
            params: { timeField: "at", missing },
          },
        ],
        true,
        estimatedGapFillFields,
        true,
      );
    }

    const emptyGapFillFields: readonly BindableField[] =
      estimatedGapFillFields.map((entry) =>
        entry.column.role === "measure"
          ? {
              ...entry,
              column: {
                ...entry.column,
                equalWeightAverageable: undefined,
              },
            }
          : entry,
      );

    await harness(
      async ({ click, choose, optionsOf, isDisabled }) => {
        await click("Add calculation");
        await choose("Calculation", "window");
        await choose("Input data", "filled");

        for (const operation of ["rollingAvg", "cumulativeAvg"]) {
          await choose("Calculation", operation, 1);
          expect(optionsOf("Field")).toEqual(["visitors", "sessions"]);
          expect(isDisabled("Field")).toBe(false);
        }

        await choose("Calculation", "group");
        await choose("Input data", "filled");
        await choose("Summarize as", "avg");
        expect(optionsOf("Field 1")).toEqual(["visitors", "sessions"]);
        expect(isDisabled("Field 1")).toBe(false);
      },
      [
        {
          id: "filled",
          kind: "gapFill",
          inputs: ["q"],
          params: { timeField: "at", missing: "empty" },
        },
      ],
      true,
      emptyGapFillFields,
      true,
    );
  });
});

describe("migrated formula step", () => {
  const card = dashboardCardV2Schema.parse({
    ...fixture,
    transforms: [
      {
        id: "calc",
        kind: "formula",
        inputs: ["q"],
        params: {
          dialect: "legacy-af",
          outputs: [
            {
              fieldId: "value",
              expression: "A",
              variables: [
                { name: "A", ref: { datasetId: "q", fieldId: "value" } },
              ],
            },
          ],
        },
      },
    ],
  });

  it("applies valid text at once and keeps invalid text with its error", async () => {
    const onChange = vi.fn();
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const draw = (value: typeof card) =>
      act(async () => {
        root.render(
          <CanvasLegacyFormulaControl
            card={value}
            transform={value.transforms[0] as never}
            catalog={{ label: () => "Site" } as never}
            messages={getMessages("en")}
            onChange={onChange}
          />,
        );
      });
    const type = (text: string) =>
      act(async () => {
        const input = host.querySelector("input")!;
        Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          "value",
        )!.set!.call(input, text);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    await draw(card);
    expect(host.querySelector("button")).toBeNull();

    await type("A * 2");
    const next = onChange.mock.lastCall![0];
    expect(next.transforms[0].params.outputs[0].expression).toBe("A * 2");

    await type("A * B");
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(host.querySelector("input")!.value).toBe("A * B");
    expect(host.querySelector('[role="alert"]')!.textContent).toContain("(B)");

    await type("A + 1");
    expect(host.querySelector('[role="alert"]')).toBeNull();
    // A change from outside, such as undo, shows in the input.
    await draw(card);
    expect(host.querySelector("input")!.value).toBe("A");
    await act(async () => root.unmount());
    host.remove();
  });
});
