import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { WrittenMetric } from "@/components/dashboard/custom-dashboards/metric-dialog";
import {
  type MetricPlan,
  MetricPlanSection,
  useMetricPlan,
} from "@/components/dashboard/custom-dashboards/metric-plan";
import {
  BUSINESS,
  type BusinessRow,
  fieldsOf,
} from "@/lib/custom-dashboards/presets/__tests__/business-events";
import type { Metric } from "@/lib/custom-dashboards/presets/metrics";
import { getMessages } from "@/lib/i18n/messages";

let written: WrittenMetric;
const opened = vi.fn();
let mounts = 0;
vi.mock("@/components/dashboard/custom-dashboards/metric-dialog", () => ({
  MetricDialog: ({
    open,
    onOpenChange,
    initial,
    onAdd,
  }: {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    initial?: WrittenMetric;
    onAdd: (written: WrittenMetric) => void;
  }) => {
    const [mount] = useState(() => ++mounts);
    opened(open, initial, mount);
    return open ? (
      <>
        <button type="button" onClick={() => onAdd(written)}>
          Write
        </button>
        <button type="button" onClick={() => onOpenChange(false)}>
          Close
        </button>
      </>
    ) : null;
  },
}));

const messages = getMessages("en");
let host: HTMLDivElement;
let root: Root;
let plan: MetricPlan;

function Page({ name, rows }: { name: string; rows: readonly BusinessRow[] }) {
  plan = useMetricPlan({
    siteId: "site-a",
    eventKey: "custom:" + name,
    read: {
      fields: fieldsOf(rows),
      context: {
        visitors: "none",
        sessions: "none",
        pages: false,
        records: rows.length,
        twins: [],
      },
      open: false,
    },
    messages,
  });
  return (
    <MetricPlanSection
      plan={plan}
      siteId="site-a"
      viewer="viewer"
      selection={{}}
      locale="en"
      messages={messages}
    />
  );
}

const show = (name: keyof typeof BUSINESS) =>
  act(async () => root.render(<Page name={name} rows={BUSINESS[name]} />));
const press = async (name: string) => {
  const button = Array.from(
    host.querySelectorAll("button, [role=checkbox], [role=radio]"),
  ).find(
    (item) =>
      item.getAttribute("aria-label") === name ||
      item.textContent === name ||
      item.closest("label")?.textContent === name,
  );
  if (!button) throw new Error(`no ${name} in ${host.textContent}`);
  await act(async () => (button as unknown as { click(): void }).click());
};
const titles = () => plan.cards.map(({ title }) => title);
const count = (metric: Partial<Metric>): WrittenMetric => ({
  metric: {
    operation: "count",
    conditions: [],
    groups: [],
    unit: { kind: "none" },
    ...metric,
  },
  typed: [],
});

beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  opened.mockReset();
  mounts = 0;
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

describe("starting from suggested figures", () => {
  it("makes no card before the questions behind it are answered", async () => {
    await show("payment");
    expect(plan.cards).toEqual([]);
    expect(host.textContent).toContain(
      "1 records have isTest = true. Should they count?",
    );
    expect(host.textContent).toContain(
      "16 records hold 15 different orderId. Does each one count once?",
    );
    await press("Leave them out");
    // The figures that need nothing else are in, the others wait.
    expect(titles()).toEqual([
      "Records, only isTest ≠ true",
      "Records by Day, only isTest ≠ true",
      "Different orderId by Latest status, only isTest ≠ true",
      "Records by method, only isTest ≠ true",
    ]);
    expect(plan.rows.filter(({ open }) => open)).toHaveLength(2);
    await press("success14");
    expect(plan.rows.filter(({ open }) => open)).toHaveLength(1);
    await press("Once, with its latest record");
    expect(titles()).toContain(
      "Total amount, one per orderId (latest), only status = success and isTest ≠ true",
    );
    await press("Every record counts");
    expect(plan.rows.every(({ chosen }) => chosen)).toBe(true);
    expect(titles()).toContain(
      "Total amount, only status = success and isTest ≠ true",
    );
    await press("success14");
    expect(plan.rows.filter(({ open }) => open)).toHaveLength(2);
  });

  it("changes, adds and drops figures, and keeps them for each event", async () => {
    await show("quiz");
    const before = titles().length;
    await press("Records");
    expect(titles()).toHaveLength(before - 2);
    written = count({ groups: [{ kind: "field", path: "/等级" }] });
    await press("Change Records");
    const { written: first } = plan.rows[0]!;
    expect(opened).toHaveBeenLastCalledWith(true, first, 1);
    // Closed without saving, it starts from the figure again.
    await press("Close");
    expect(opened).toHaveBeenLastCalledWith(false, first, 1);
    await press("Change Records");
    expect(opened).toHaveBeenLastCalledWith(true, first, 2);
    await press("Write");
    // Its course over time follows the change.
    expect(titles().slice(0, 2)).toEqual([
      "Records by 等级",
      "Records by Day and 等级",
    ]);
    written = count({ operation: "distinct", path: "/等级" });
    await press(messages.customAnalyses.metric.add);
    expect(opened).toHaveBeenLastCalledWith(true, undefined, 3);
    await press("Write");
    expect(titles().at(-1)).toBe("Different 等级");
    await show("level");
    expect(titles()).not.toContain("Different 等级");
    await show("quiz");
    await press("Remove Different 等级");
    expect(titles()).not.toContain("Different 等级");
  });

  it("says why a changed figure cannot be made", async () => {
    await show("api");
    written = count({ operation: "sum", path: "/route" });
    await press("Change Records");
    await press("Write");
    expect(plan.rows[0]).toMatchObject({ chosen: false, cards: [] });
    expect(host.textContent).toContain("route holds no numbers.");
  });
});
