import { act, type ReactNode, useState } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";

import { makeCanvasQuery } from "@/components/dashboard/custom-dashboards/canvas-editor-model";
import {
  EventControls,
  parseEdges,
} from "@/components/dashboard/custom-dashboards/canvas-event-controls";
import type { DashboardQueryV2 } from "@/lib/custom-dashboards/contract/config-v2";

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
    SelectGroup: ({ children }: { children: ReactNode }) => children,
    SelectLabel: () => null,
    SelectItem: ({
      children,
      value,
    }: {
      children: ReactNode;
      value: string;
    }) => <option value={value}>{children}</option>,
  };
});
vi.mock(
  "@/components/dashboard/custom-dashboards/canvas-event-pickers",
  () => ({ EventPicker: () => null, PropertyPicker: () => null }),
);
vi.mock("@insightflare/ui/auto-resizer", () => ({
  AutoResizer: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock("@insightflare/ui/auto-transition", () => ({
  AutoTransition: ({
    children,
    className,
  }: {
    children: ReactNode;
    className?: string;
  }) => <div className={className}>{children}</div>,
}));

type Explore = Extract<DashboardQueryV2, { kind: "explore" }>;
const made = makeCanvasQuery("site", "explore", "q", "event") as Explore;

async function harness(
  action: (api: {
    click: (label: string) => Promise<void>;
    choose: (label: string, value: string) => Promise<void>;
    fill: (label: string, value: string) => Promise<void>;
    blur: (label: string) => Promise<void>;
    has: (label: string) => boolean;
    text: () => string;
    definition: () => Record<string, unknown>;
    changes: () => number;
  }) => Promise<void>,
  start: Explore = made,
) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  let saved: Explore = start;
  let changes = 0;
  function Subject() {
    const [query, set] = useState(start);
    return (
      <EventControls
        query={{ ...query, definition: query.definition as never }}
        locale="en"
        onChange={(next) => {
          saved = next;
          changes += 1;
          set(next);
        }}
      />
    );
  }
  const labelled = (label: string) =>
    host.querySelector(`[aria-label="${label}"]`);
  try {
    await act(async () => root.render(<Subject />));
    await action({
      click: async (label) => {
        const button = Array.from(host.querySelectorAll("button")).find(
          (item) =>
            item.textContent?.includes(label) ||
            item.getAttribute("aria-label") === label,
        );
        expect(button, label).toBeDefined();
        await act(async () => button!.click());
      },
      choose: async (label, value) => {
        const select = labelled(label) as unknown as HTMLSelectElement | null;
        expect(select, label).toBeTruthy();
        await act(async () => {
          select!.value = value;
          select!.dispatchEvent(new Event("change", { bubbles: true }));
        });
      },
      fill: async (label, value) => {
        const input = labelled(label) as unknown as HTMLInputElement | null;
        expect(input, label).toBeTruthy();
        await act(async () => {
          Object.getOwnPropertyDescriptor(
            HTMLInputElement.prototype,
            "value",
          )!.set!.call(input, value);
          input!.dispatchEvent(new Event("input", { bubbles: true }));
        });
      },
      blur: async (label) => {
        const input = labelled(label) as unknown as HTMLInputElement | null;
        await act(async () => {
          input!.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
        });
      },
      has: (label) => Boolean(labelled(label)),
      text: () => host.textContent ?? "",
      definition: () => saved.definition as unknown as Record<string, unknown>,
      changes: () => changes,
    });
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
}

describe("Event analysis controls", () => {
  it("reads bin edges separated by commas, spaces or lines", () => {
    expect(parseEdges("0, 10  20\n30")).toEqual([0, 10, 20, 30]);
    // A letter is a mistake, not one more separator.
    expect(parseEdges("0s10")).toBeNull();
  });

  it("edits several metrics and holds a property one until it has a path", async () => {
    await harness(async ({ click, choose, fill, definition, changes, has }) => {
      expect(definition()).toMatchObject({
        measures: [{ operation: "count", entity: "event" }],
      });
      await click("Add metric");
      expect(definition().measures).toHaveLength(2);
      await choose("Metric 2", "sum");
      // A sum needs a property: until it has one the query is unchanged.
      const before = changes();
      expect(definition().measures).toHaveLength(2);
      expect(has("Value property 2")).toBe(true);
      await fill("Value property 2", "amount");
      expect(changes()).toBe(before + 1);
      expect(definition().measures).toEqual([
        expect.objectContaining({ operation: "count", entity: "event" }),
        expect.objectContaining({
          operation: "sum",
          field: { kind: "property", path: "/amount", valueType: "number" },
        }),
      ]);
      await choose("Metric 1", "visitor");
      expect(definition().measures).toMatchObject([
        { entity: "visitor" },
        { operation: "sum" },
      ]);
      await choose("Metric 2", "distinct");
      await choose("Count distinct of 2", "property");
      await fill("Group property", "plan");
      expect(definition().measures).toMatchObject([
        {},
        {
          operation: "count_distinct",
          field: { kind: "property", path: "/plan", valueType: "string" },
        },
      ]);
      await click("Remove · Metric 2");
      expect(definition().measures).toHaveLength(1);
    });
  });

  it("keeps a sum out of the query while its path is missing", async () => {
    await harness(async ({ click, choose, definition, changes }) => {
      await click("Add metric");
      const before = changes();
      await choose("Metric 2", "avg");
      expect(changes()).toBe(before);
      // The query still has the count it had; the average joins it later.
      expect(definition().measures).toMatchObject([
        { operation: "count" },
        { operation: "count" },
      ]);
    });
  });

  it("adds statistics, a distribution replaces the metrics, and removing it starts over", async () => {
    await harness(async ({ click, choose, fill, definition, has, text }) => {
      await click("Add statistic");
      await fill("Value property · 1", "/amount");
      expect(definition().statistics).toMatchObject([
        { operation: "median", field: { path: "/amount" } },
      ]);
      await choose("Statistic 1", "p95");
      expect(definition().statistics).toMatchObject([
        { operation: "percentile", percentile: 0.95 },
      ]);
      await choose("Per visitor first", "sum");
      expect(definition().statisticRollup).toEqual({
        by: "visitor",
        operation: "sum",
      });
      await choose("Statistic 1", "histogram");
      // The distribution is the whole result: no metrics, no more additions.
      expect(definition().measures).toEqual([]);
      expect(definition().statistics).toMatchObject([
        { operation: "histogram", bins: 12 },
      ]);
      expect(text()).toContain("replaces the metrics");
      expect(has("Bins")).toBe(true);
      await choose("Bins", "20");
      expect(definition().statistics).toMatchObject([{ bins: 20 }]);
      await click("Remove · Statistics 1");
      expect(definition().statistics).toBeUndefined();
      expect(definition().measures).toMatchObject([
        { operation: "count", entity: "event" },
      ]);
    });
  });

  it("groups by event, visit field and property, with a time bucket and an order", async () => {
    await harness(async ({ click, choose, fill, definition, has }) => {
      await click("Add grouping");
      expect(definition().dimensions).toMatchObject([
        { field: { kind: "event", field: "key" } },
      ]);
      await click("Add grouping");
      await choose("Group by 2", "occurredAt");
      expect(definition().interval).toBe("day");
      await choose("Time bucket", "week");
      expect(definition().interval).toBe("week");
      await click("Add grouping");
      await choose("Group by 3", "property");
      expect(has("Group property")).toBe(true);
      await fill("Group property", "plan");
      expect(definition().dimensions).toMatchObject([
        {},
        { field: { kind: "event", field: "occurredAt" } },
        { field: { kind: "property", path: "/plan", valueType: "string" } },
      ]);
      await choose("Sort by", "value");
      await choose("Order", "asc");
      expect(definition().sort).toEqual({ id: "value", direction: "asc" });
      await click("Remove · Group by 2");
      expect(definition().interval).toBeUndefined();
      expect(definition().dimensions).toHaveLength(2);
    });
  });

  it("limits the query to named events and ignores system-target objects", async () => {
    await harness(async ({ fill, blur, definition }) => {
      await fill("Event names", "custom:purchase, custom:refund");
      await blur("Event names");
      expect(definition().eventTargets).toEqual([
        "custom:purchase",
        "custom:refund",
      ]);
      await fill("Event names", "");
      await blur("Event names");
      expect(definition().eventTargets).toBeUndefined();
    });
  });

  it("says what is taken of each object, and goes back to every record", async () => {
    const field = (path: string, valueType: "string" | "number") => ({
      kind: "property" as const,
      path,
      valueType,
    });
    const objects: Explore = {
      ...made,
      definition: {
        ...made.definition,
        perObject: {
          by: field("/orderId", "string"),
          operation: "last",
          field: field("/amount", "number"),
          having: { operator: "gte", value: 5 },
        },
      } as Explore["definition"],
    };
    await harness(async ({ click, text, definition }) => {
      expect(text()).toContain(
        "One value per: orderId · Its latest value · amount ≥ 5",
      );
      // Another change keeps it.
      await click("Add grouping");
      expect(definition()).toMatchObject({
        dimensions: [{ field: { kind: "event" } }],
        perObject: { operation: "last" },
      });
      await click("Every record counts");
      expect(definition()).not.toHaveProperty("perObject");
      expect(text()).not.toContain("One value per");
    }, objects);
  });
});
