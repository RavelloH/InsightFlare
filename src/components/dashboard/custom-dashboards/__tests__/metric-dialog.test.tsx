import { act, type ReactNode, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MetricDialog } from "@/components/dashboard/custom-dashboards/metric-dialog";
import {
  BUSINESS,
  type BusinessRow,
  fieldsOf,
  times,
} from "@/lib/custom-dashboards/presets/__tests__/business-events";
import type { compileMetric } from "@/lib/custom-dashboards/presets/metrics";
import { type Metric } from "@/lib/custom-dashboards/presets/metrics";
import { getMessages } from "@/lib/i18n/messages";

const readFields = vi.hoisted(() => vi.fn());
vi.mock("@/lib/custom-dashboards/client/custom-analyses", () => ({
  readGuidedFields: readFields,
}));
const compiled = vi.hoisted(() => ({ metric: undefined as unknown }));
vi.mock(
  "@/lib/custom-dashboards/presets/metrics",
  async (original: () => Promise<{ compileMetric: typeof compileMetric }>) => {
    const module = await original();
    return {
      ...module,
      compileMetric: (input: Parameters<typeof compileMetric>[0]) => {
        compiled.metric = input.metric;
        return module.compileMetric(input);
      },
    };
  },
);
vi.mock("@insightflare/ui/responsive-dialog", () => {
  const Pass = ({ children }: { children: ReactNode }) => <div>{children}</div>;
  return {
    ResponsiveDialog: ({
      open,
      children,
    }: {
      open: boolean;
      children: ReactNode;
    }) => (open ? <div>{children}</div> : null),
    ResponsiveDialogBody: Pass,
    ResponsiveDialogContent: Pass,
    ResponsiveDialogDescription: Pass,
    ResponsiveDialogFooter: Pass,
    ResponsiveDialogHeader: Pass,
    ResponsiveDialogTitle: Pass,
  };
});
vi.mock("@insightflare/ui/select", async () => {
  const { createContext, useContext, useState } = await import("react");
  const Name = createContext<(label: string) => void>(() => undefined);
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
        <Name.Provider value={put}>
          <select
            aria-label={label}
            value={value}
            onChange={(event) => onValueChange(event.target.value)}
          >
            <option value="" />
            {children}
          </select>
        </Name.Provider>
      );
    },
    SelectTrigger: ({ "aria-label": label }: { "aria-label": string }) => {
      const put = useContext(Name);
      useEffect(() => put(label), [put, label]);
      return null;
    },
    SelectValue: () => null,
    SelectContent: ({ children }: { children: ReactNode }) => children,
    SelectItem: ({
      value,
      children,
    }: {
      value: string;
      children: ReactNode;
    }) => <option value={value}>{children}</option>,
  };
});
vi.mock("@/components/dashboard/common/searchable-picker", () => ({
  SearchablePicker: ({
    label,
    value,
    groups,
    action,
    onChange,
    onSearch,
  }: {
    label: string;
    value: string;
    groups: {
      items: { value: string; label: string; disabled?: boolean }[];
    }[];
    action?: { label: string; onSelect: () => void };
    onChange: (value: string) => void;
    onSearch?: (term: string) => void;
  }) => {
    useEffect(() => onSearch?.(""), [onSearch]);
    return (
      <>
        <select
          aria-label={label}
          value={value}
          onChange={(event) => onChange(event.target.value)}
        >
          <option value="" />
          {groups.flatMap(({ items }) =>
            items.map((item) => (
              <option
                key={item.value}
                value={item.value}
                disabled={item.disabled}
              >
                {item.label}
              </option>
            )),
          )}
        </select>
        {action && (
          <button type="button" onClick={action.onSelect}>
            {action.label}
          </button>
        )}
      </>
    );
  },
}));
vi.mock("@/components/dashboard/custom-dashboards/metric-preview", () => ({
  MetricPreview: ({ card }: { card: { title: string } }) => (
    <output>{card.title}</output>
  ),
}));
vi.mock("@/lib/dashboard/client/data/tabs", () => ({
  fetchEventTypesTab: async () => ({
    items: ["payment", "refund"].map((label) => ({
      label,
      eventKey: `custom:${label}`,
    })),
  }),
}));

const messages = getMessages("en");
const copy = messages.customAnalyses.metric;
let host: HTMLDivElement;
let root: Root;
const onAdd = vi.fn();

beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  onAdd.mockReset();
  readFields.mockReset();
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

async function open(rows: readonly BusinessRow[], event?: string) {
  readFields.mockResolvedValue({
    fields: fieldsOf(rows),
    context: { visitors: "some", sessions: "none", pages: false, twins: [] },
    open: false,
  });
  await act(async () =>
    root.render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <MetricDialog
          open
          onOpenChange={() => undefined}
          viewer="viewer"
          siteId="site"
          event={event}
          selection={{}}
          locale="en"
          messages={messages}
          onAdd={onAdd}
        />
      </QueryClientProvider>,
    ),
  );
  if (event) await vi.waitFor(() => at(copy.operation));
}

const all = <T = HTMLElement,>(selector: string) =>
  Array.from(host.querySelectorAll(selector)) as unknown as T[];
/** The nth control with this name. */
function at<T = HTMLSelectElement>(label: string, index = 0) {
  const found = all<T>(`[aria-label="${label}"]`)[index];
  if (!found) throw new Error(`no ${label} (${index}) in ${host.textContent}`);
  return found;
}
const option = (label: string, value: string, index = 0) =>
  Array.from(at(label, index).options).find((item) => item.value === value);
async function choose(label: string, value: string, index = 0) {
  const select = at(label, index);
  if (option(label, value, index)?.disabled !== false)
    throw new Error(`no ${value} in ${label}`);
  await act(async () => {
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}
async function type(label: string, text: string, index = 0) {
  const input = at<HTMLInputElement>(label, index);
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function press(text: string, index = 0) {
  const button = all<HTMLButtonElement>("button").filter(
    (item) =>
      item.textContent === text || item.getAttribute("aria-label") === text,
  )[index];
  if (!button) throw new Error(`no ${text} button`);
  await act(async () => button.click());
}
async function tick(value: string, index = 0) {
  const label = all("label").filter((item) => item.textContent === value)[
    index
  ];
  await act(async () =>
    (label!.querySelector("[role=checkbox]") as HTMLElement).click(),
  );
}
const said = () => all("[role=status]").at(-1)!;
const metric = () => compiled.metric as Metric;

describe("writing out a figure", () => {
  it("adds up real payments by currency, once every part is answered", async () => {
    await open(BUSINESS.payment, "custom:payment");
    expect(said().textContent).toBe("Records");
    await choose(copy.operation, "sum");
    expect(said().textContent).toBe(copy.incomplete.field);
    await choose(copy.field, "/amount");
    // The currency is plain, but not whether 1999 is 19.99.
    expect(at(copy.currencyFrom).value).toBe("/currency");
    expect(said().textContent).toBe(copy.incomplete.unit);
    await choose(copy.recorded, "major");
    await press(copy.addCondition);
    expect(said().textContent).toBe(copy.incomplete.conditions);
    await choose(copy.field, "/status", 1);
    await tick("success");
    await press(copy.addCondition);
    await choose(copy.field, "/isTest", 2);
    await choose(copy.condition, "isNot", 1);
    await tick("true");
    expect(said().textContent).toBe(
      "Total amount, only status = success and isTest ≠ true",
    );
    await press(copy.submit);
    expect(onAdd).toHaveBeenCalledOnce();
    const [written, { card, size }] = onAdd.mock.calls[0]!;
    expect(written.metric).toMatchObject({ operation: "sum", path: "/amount" });
    expect(card.id).toMatch(/^card_/);
    expect(size).toBe("fat");
    expect(JSON.stringify(card)).toContain("/isTest");
    // The next one starts from nothing.
    expect(metric()).toMatchObject({ operation: "count", conditions: [] });
  });

  it("offers no list and no text for a figure, and one typed path of a list", async () => {
    await open(BUSINESS.api, "custom:api");
    await press(copy.addCondition);
    expect(option(copy.field, "/tags/*")!.disabled).toBe(true);
    expect(option(copy.field, "/route")!.disabled).toBe(false);
    await press(copy.removeCondition);
    await choose(copy.operation, "avg");
    expect(option(copy.field, "/route")!.disabled).toBe(true);
    await press(copy.manual);
    await type(copy.path, "items[*].count");
    expect(
      all<HTMLButtonElement>("button").find(
        (item) => item.textContent === copy.usePath,
      )!.disabled,
    ).toBe(true);
    await type(copy.path, "items[0].count");
    await press(copy.usePath);
    expect(metric().path).toBe("/items/0/count");
    expect(said().textContent).toBe("Average items / 0 / count");
  });

  it("takes a share of a chosen base, split twice", async () => {
    await open(BUSINESS.api, "custom:api");
    await choose(copy.operation, "share");
    expect(said().textContent).toBe(copy.incomplete.share);
    await choose(copy.field, "/status_code");
    await choose(copy.condition, "gte");
    await type(copy.value, "500");
    await choose(copy.shareBase, "answered");
    await choose(copy.groupBy, "/route");
    await choose(copy.groupThen, "day");
    expect(metric()).toMatchObject({
      share: {
        base: "answered",
        conditions: [
          { path: "/status_code", operator: "gte", values: ["500"] },
        ],
      },
      groups: [
        { kind: "field", path: "/route" },
        { kind: "time", interval: "day" },
      ],
    });
    // The figure is by day and by route already.
    await expect(choose(copy.groupBy, "week")).rejects.toThrow("no week");
    await expect(choose(copy.groupThen, "/route")).rejects.toThrow("no /route");
    await choose(copy.groupBy, "none");
    expect(metric().groups).toEqual([{ kind: "time", interval: "day" }]);
    await choose(copy.operation, "count");
    expect(metric().share).toBeUndefined();
  });

  it("takes one value of each order, or counts the accounts that reach one", async () => {
    await open(
      BUSINESS.quota.map((row) => ({ ...row, low: false })),
      "custom:quota",
    );
    // A yes or no names nothing.
    expect(option(copy.each, "/low")!.disabled).toBe(true);
    await choose(copy.each, "/account_id");
    expect(said().textContent).toBe(copy.incomplete.each);
    await choose(copy.field, "/remaining");
    await choose(copy.condition, "lte");
    await type(copy.value, "3200");
    expect(said().textContent).toBe(
      "Different account_id, only Latest remaining ≤ 3200",
    );
    // What was compared is what is added up next, and the other way round.
    await choose(copy.keep, "count");
    expect(all(`[aria-label="${copy.field}"]`)).toHaveLength(0);
    await choose(copy.operation, "avg");
    expect(metric()).toMatchObject({
      operation: "avg",
      each: { by: "/account_id", keep: "count" },
    });
    expect(metric().each!.reach).toBeUndefined();
    expect(said().textContent).toBe("Average records per account_id");
    expect(all(`[aria-label="${copy.unit}"]`)).toHaveLength(0);
    await choose(copy.keep, "latest");
    await choose(copy.field, "/remaining");
    expect(said().textContent).toBe(
      "Average remaining, one per account_id (latest)",
    );
    await choose(copy.operation, "count");
    expect(metric().each!.reach).toEqual({
      path: "/remaining",
      operator: "gte",
      value: "",
    });
    // A visitor is no field to count by.
    await choose(copy.keep, "count");
    await choose(copy.each, "visitor");
    expect(metric().each).toMatchObject({ by: "visitor", keep: "latest" });
    await choose(copy.each, "every");
    expect(metric().each).toBeUndefined();
    expect(said().textContent).toBe("Records");
    await choose(copy.each, "/account_id");
    await choose(copy.operation, "distinct");
    expect(metric().each).toBeUndefined();
  });

  it("counts the orders in a state, or lists the state of each", async () => {
    await open(BUSINESS.orderStatus, "custom:orderStatus");
    await choose(copy.each, "/orderId");
    await choose(copy.field, "/to");
    // A text has no order to compare it in.
    expect(
      Array.from(at(copy.condition).options).map(({ value }) => value),
    ).toEqual(expect.not.arrayContaining(["gt"]));
    expect(metric().each!.reach!.operator).toBe("is");
    await choose(copy.value, "paid");
    expect(said().textContent).toBe("Different orderId, only Latest to = paid");
    await choose(copy.condition, "present");
    expect(all(`[aria-label="${copy.value}"]`)).toHaveLength(0);
    await choose(copy.groupBy, "/to");
    expect(said().textContent).toBe("Different orderId by Latest to");
    // The highest of texts is nothing to choose.
    await choose(copy.keep, "max");
    expect(metric().each!.reach!.operator).toBe("is");
    expect(said().textContent).toBe(copy.incomplete.each);

    await choose(copy.operation, "latest");
    await choose(copy.field, "/to");
    expect(all(`[aria-label="${copy.unit}"]`)).toHaveLength(0);
    // It is told of an object, which neither a day nor a source is.
    expect(option(copy.groupBy, "day")).toBeUndefined();
    expect(option(copy.groupBy, "source")).toBeUndefined();
    await choose(copy.groupBy, "/orderId");
    expect(all(`[aria-label="${copy.groupThen}"]`)).toHaveLength(0);
    expect(said().textContent).toBe("Latest to by orderId");
  });

  it("writes two figures with conditions of their own", async () => {
    await open(BUSINESS.account, "custom:account");
    await choose(copy.operation, "difference");
    expect(said().textContent).toBe(copy.incomplete.parts);
    await choose(copy.field, "/amount", 0);
    await choose(copy.field, "/amount", 1);
    await press(copy.addCondition, 0);
    await choose(copy.field, "/direction", 1);
    await tick("in");
    expect(said().textContent).toBe(
      "Total amount (direction = in) − Total amount",
    );
    await choose(copy.unit, "custom");
    await type(copy.unitName, "k");
    await choose(copy.recorded, "1000");
    expect(metric().unit).toEqual({
      kind: "custom",
      name: "k",
      divideBy: 1000,
    });
    await choose(copy.operation, "ratio");
    await choose(copy.unit, "percent");
    await choose(copy.recorded, "ratio");
    expect(metric().unit).toEqual({ kind: "percent", recorded: "ratio" });
  });

  it("divides by another event, with the fields and conditions of each", async () => {
    await open(BUSINESS.payment, "custom:payment");
    readFields.mockImplementation(async (_site: string, key: string) => {
      if (key !== "custom:refund") throw new Error("not asked for");
      return { fields: fieldsOf(BUSINESS.refund), context: {}, open: false };
    });
    await choose(copy.operation, "ratio");
    await vi.waitFor(() => expect(host.textContent).toContain("refund"));
    await choose("Pick an event", "refund", 0);
    await vi.waitFor(() =>
      expect(host.textContent).toContain("about records of payment"),
    );
    await choose(copy.operation, "sum", 1);
    await choose(copy.field, "/amount", 0);
    await choose(copy.operation, "sum", 2);
    await choose(copy.field, "/amount", 1);
    // Three currencies are not one amount.
    expect(said().textContent).toContain("currency says that the unit differs");
    await choose(copy.groupBy, "/method");
    expect(said().textContent).toContain("refund has no field method");
    await choose(copy.groupBy, "/currency");
    expect(said().textContent).toBe(
      "refund · Total amount ÷ Total amount by currency",
    );
    await press(copy.submit);
    const [written, { card }] = onAdd.mock.calls[0]!;
    expect(written.others["custom:refund"]).toHaveLength(4);
    expect(JSON.stringify(card)).toContain("custom:refund");
  });

  it("goes back to the one event, and says when the other cannot be read", async () => {
    await open(BUSINESS.payment, "custom:payment");
    readFields.mockRejectedValue(new Error("request_failed"));
    await choose(copy.operation, "difference");
    await vi.waitFor(() => expect(host.textContent).toContain("refund"));
    await choose("Pick an event", "refund", 1);
    await vi.waitFor(() =>
      expect(host.textContent).toContain(
        messages.customAnalyses.catalog.unavailable,
      ),
    );
    expect(said().textContent).toBe("");
    readFields.mockResolvedValue({ fields: [], context: {}, open: false });
    await press(messages.customDashboards.presets.retry);
    await vi.waitFor(() =>
      expect(said().textContent).toBe(copy.incomplete.parts),
    );
    await press(copy.manual, 1);
    await type(copy.path, "cost");
    await press(copy.usePath);
    expect(metric().parts![1]).toEqual({
      operation: "sum",
      event: "custom:refund",
      path: "/cost",
    });
    await choose("Pick an event", "payment", 1);
    expect(metric().parts![1]).toEqual({ operation: "sum" });
  });

  it("says that a card holds only part of many accounts", async () => {
    await open(
      Array.from({ length: 802 }, (_, index) => ({
        account: `a${index % 401}`,
        left: index,
      })),
      "custom:quota",
    );
    await choose(copy.operation, "latest");
    await choose(copy.field, "/left");
    await choose(copy.groupBy, "/account");
    expect(host.textContent).toContain("up to 401 groups and a card holds");
    await press(copy.submit);
    expect(onAdd).toHaveBeenCalledOnce();
  });

  it("compares the numbers of a mixed field, and drops a unit nothing is in", async () => {
    await open(BUSINESS.drift, "custom:drift");
    await press(copy.addCondition);
    await choose(copy.field, "/status_code");
    expect(metric().conditions[0]!.operator).toBe("gte");
    expect(
      Array.from(at(copy.condition).options).flatMap(
        ({ value }) => value || [],
      ),
    ).toEqual(["gt", "gte", "lt", "lte"]);
    await type(copy.value, "500");
    expect(said().textContent).toBe("Records, only status_code ≥ 500");
    // One that is not listed may be of any type.
    await press(copy.addCondition);
    await press(copy.manual, 2);
    await type(copy.path, "enabled");
    await choose(copy.type, "boolean");
    await press(copy.usePath);
    await tick("true");
    expect(said().textContent).toBe(
      "Records, only status_code ≥ 500 and enabled = true",
    );
    // Entered again, it can be of another type.
    await press(copy.manual, 2);
    await type(copy.path, "enabled");
    expect(at(copy.type).value).toBe("boolean");
    await choose(copy.type, "number");
    await press(copy.usePath);
    await choose(copy.condition, "lt", 1);
    await type(copy.value, "3", 1);
    expect(said().textContent).toBe(
      "Records, only status_code ≥ 500 and enabled < 3",
    );
    await press(copy.removeCondition, 1);

    await choose(copy.operation, "difference");
    await choose(copy.field, "/status_code", 0);
    await choose(copy.field, "/status_code", 1);
    await choose(copy.unit, "percent");
    await choose(copy.operation, "count", 1);
    expect(metric().unit.kind).toBe("percent");
    await choose(copy.operation, "count", 2);
    expect(metric().unit).toEqual({ kind: "none" });
  });

  it("asks for the factor of every unit", async () => {
    await open(BUSINESS.shipment, "custom:shipment");
    await choose(copy.operation, "sum");
    await choose(copy.field, "/weight");
    await choose(copy.unit, "convert");
    await type(copy.unitName, "kg");
    await choose(copy.unitFrom, "/weightUnit");
    const inputs = all<HTMLInputElement>("label input");
    expect(inputs).toHaveLength(3);
    expect(said().textContent).toBe(copy.incomplete.unit);
    for (const [index, factor] of ["1", "0.001", "0.45"].entries())
      await act(async () => {
        Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          "value",
        )!.set!.call(inputs[index], factor);
        inputs[index]!.dispatchEvent(new Event("input", { bubbles: true }));
      });
    expect(said().textContent).toBe("Total weight (kg)");
    // Nor is the heaviest known before all are in one unit.
    await choose(copy.each, "/weightUnit");
    expect(metric().unit.kind).toBe("convert");
    await choose(copy.keep, "max");
    expect(metric().unit).toEqual({ kind: "none" });
    await choose(copy.keep, "latest");
    await choose(copy.unit, "convert");
    // An average cannot be brought to one unit.
    await choose(copy.operation, "avg");
    expect(metric().unit).toEqual({ kind: "none" });
  });

  it("takes a value that begins like a listed one", async () => {
    await open(
      times(40, (index) => ({ code: index + 1 })),
      "custom:code",
    );
    await press(copy.addCondition);
    await choose(copy.field, "/code");
    await tick("2");
    for (const text of ["1", "10", "100"]) await type(copy.otherValue, text);
    expect(metric().conditions[0]!.values).toEqual(["2", "100"]);
    // What is ticked and typed counts once.
    await type(copy.otherValue, "2");
    expect(metric().conditions[0]!.values).toEqual(["2"]);
    await type(copy.otherValue, "7000");
    expect(metric().conditions[0]!.values).toEqual(["2", "7000"]);
    // Choosing the same field again keeps them.
    await choose(copy.field, "/code");
    expect(metric().conditions[0]!.values).toEqual(["2", "7000"]);
    // The next one takes the place of one that is removed, with its values.
    await press(copy.addCondition);
    await choose(copy.field, "/code", 1);
    await tick("3", 1);
    await press(copy.removeCondition);
    await tick("4");
    expect(metric().conditions).toEqual([
      { path: "/code", operator: "is", values: ["3", "4"] },
    ]);
  });

  it("says when a total means little, and what is skipped", async () => {
    await open(BUSINESS.drift, "custom:drift");
    await choose(copy.operation, "p95");
    await choose(copy.field, "/duration_ms");
    expect(host.textContent).toContain("without a number in this field: 1");
    await open(BUSINESS.quota, "custom:quota");
    await choose(copy.operation, "sum");
    await choose(copy.field, "/remaining");
    expect(host.textContent).toContain("remaining says how much there was");
  });

  it("lets the reader pick the event, and read it again after a failure", async () => {
    await open(BUSINESS.payment);
    expect(readFields).not.toHaveBeenCalled();
    readFields.mockRejectedValueOnce(new Error("request_failed"));
    await vi.waitFor(() => expect(host.textContent).toContain("payment"));
    const picker = all<HTMLSelectElement>("select")[0]!;
    await act(async () => {
      picker.value = "payment";
      picker.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await vi.waitFor(() =>
      expect(host.textContent).toContain(
        messages.customAnalyses.catalog.unavailable,
      ),
    );
    await press(messages.customDashboards.presets.retry);
    await vi.waitFor(() => at(copy.operation));
    expect(readFields.mock.calls[0]!.slice(0, 2)).toEqual([
      "site",
      "custom:payment",
    ]);
  });
});
