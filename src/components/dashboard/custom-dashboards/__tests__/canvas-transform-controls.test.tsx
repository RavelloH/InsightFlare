import { act, type ReactNode, useState } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";

import { CanvasTransformControls } from "@/components/dashboard/custom-dashboards/canvas-transform-controls";
import type { CanvasTransform } from "@/lib/analytics/canvas-transforms-schema";
import { dashboardCardV2Schema } from "@/lib/custom-dashboards/contract/config-v2";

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
      onValueChange,
    }: {
      children: ReactNode;
      value: string;
      onValueChange: (value: string) => void;
    }) => {
      const [label, put] = useState("");
      return (
        <Name.Provider value={{ label, put }}>
          <select
            aria-label={label}
            value={value}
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
    contents: () => string;
    result: () => CanvasTransform[];
  }) => Promise<void>,
  starting: CanvasTransform[] = [],
  withQueries = true,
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
        fields={[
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
        ]}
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
          (b) => b.textContent === label,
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
      contents: () => host.textContent ?? "",
      result: () => saved,
    });
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
}

describe("Canvas Standard transformations", () => {
  it("rejects incomplete and duplicate formula outputs; builds, edits and removes a typed named formula", async () => {
    await harness(async ({ click, fill, choose, contents, result }) => {
      await click("Add transform");
      await click("Apply transform");
      expect(contents()).toContain("outputs.0.expression");
      await fill("Expression", "views * 2");
      await click("+ Operand");
      await fill("Operand", "views");
      await fill("Field", "value");
      await click("+ Output field ID");
      await fill("Expression", "42", 1);
      await fill("Output field ID", "result_1", 1);
      await click("Apply transform");
      expect(contents()).toContain("duplicate output ID");
      await fill("Output field ID", "result_2", 1);
      await click("+ Operand", 1);
      const draftId =
        document.querySelector<HTMLInputElement>("input[readonly]")!.value;
      await choose("Input dataset", draftId, 2);
      await fill("Field", "result_1", 1);
      await click("Apply transform");
      expect(result()[0]).toMatchObject({
        kind: "formula",
        inputs: ["q"],
        params: {
          dialect: "expr-v1",
          outputs: [
            {
              fieldId: "result_1",
              expression: "views * 2",
              variables: [
                { name: "views", ref: { datasetId: "q", fieldId: "value" } },
              ],
            },
            {
              fieldId: "result_2",
              expression: "42",
              variables: [{ ref: { datasetId: draftId, fieldId: "result_1" } }],
            },
          ],
        },
      });
      await click("Edit transform");
      await fill("Expression", "views + 1");
      await click("Cancel");
      expect(result()[0]).toMatchObject({
        params: { outputs: [{ expression: "views * 2" }, {}] },
      });
      await click("Remove");
      expect(result()).toEqual([]);
    });
  });

  it("uses structured sort and numeric/missing-value filter operators", async () => {
    await harness(async ({ click, fill, choose, result }) => {
      await click("Add transform");
      await choose("Transform type", "sort");
      await fill("Field", "value");
      await choose("Direction", "desc");
      await choose("Missing values", "first");
      await click("+ Order");
      await click("Remove · Order 2");
      await click("Apply transform");
      expect(result()[0]).toMatchObject({
        kind: "sort",
        params: {
          order: [{ fieldId: "value", direction: "desc", absent: "first" }],
        },
      });
      await click("Add transform");
      await choose("Transform type", "filter");
      await choose("Input dataset", result()[0]!.id);
      await choose("Operation", "any");
      await fill("Field", "value");
      await choose("Operation", "gt", 1);
      await choose("Value type", "number");
      await choose("Value type", "boolean");
      await choose("Value", "true");
      await choose("Value type", "text");
      await fill("Value", "10");
      await click("+ Field");
      await fill("Field", "value", 1);
      await choose("Operation", "isMissing", 2);
      await click("Apply transform");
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
    });
  });

  it("authors group, pivot, rolling and series controls and preserves legacy transforms", async () => {
    await harness(
      async ({ click, fill, choose, result, contents }) => {
        expect(contents()).toContain("Edit this transform in Advanced.");
        await click("Add transform");
        await choose("Transform type", "group");
        await click("+ Key");
        await fill("Key", "category");
        await choose("Operation", "countRows");
        await fill("Output field ID", "total", 0);
        await click("+ Output field ID");
        await fill("Field", "value");
        await choose("Operation", "avg", 1);
        await fill("Output field ID", "mean", 1);
        await click("Apply transform");
        expect(result()[1]).toMatchObject({
          kind: "group",
          params: {
            keys: ["category"],
            measures: [
              { operator: "countRows", as: "total" },
              { operator: "avg", fieldId: "value", as: "mean" },
            ],
          },
        });
        await click("Add transform");
        await choose("Transform type", "window");
        await choose("Operation", "rank");
        await choose("Operation", "rollingSum");
        await fill("Field", "value");
        await fill("Field", "time", 1);
        await fill("Output field ID", "rolling", 0);
        await click("Apply transform");
        expect(result()[2]).toMatchObject({
          kind: "window",
          params: {
            operation: "rollingSum",
            frame: 3,
            fieldId: "value",
            as: "rolling",
          },
        });
        await click("Add transform");
        await choose("Transform type", "pivot");
        await fill("Field", "category");
        await fill("Field", "value", 1);
        await click("+ Key");
        await fill("Key", "time");
        await click("Apply transform");
        expect(result()[3]).toMatchObject({
          kind: "pivot",
          params: {
            columnField: "category",
            rowFields: ["time"],
            measures: ["value"],
          },
        });
        await click("Add transform");
        await choose("Transform type", "seriesSplit");
        await fill("Key", "category");
        await fill("Field", "value");
        await click("+ Key");
        await fill("Key", "time", 1);
        await choose("Operation", "verified");
        await click("Apply transform");
        expect(result()[4]).toMatchObject({
          kind: "seriesSplit",
          params: {
            seriesField: "category",
            periodKeys: ["time"],
            weightField: "value",
            limit: 5,
            other: "verified",
          },
        });
        expect(result()[0]).toHaveProperty("id", "legacy");
      },
      [
        {
          id: "legacy",
          kind: "project",
          inputs: ["q"],
          params: { fields: [{ fieldId: "value" }] },
        },
      ],
    );
  });

  it("does not offer a formula without a query", async () => {
    await harness(
      async ({ click, contents }) => {
        await click("Add transform");
        expect(contents()).not.toContain("Apply transform");
      },
      [],
      false,
    );
  });
});
