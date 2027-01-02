import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  QueryClient,
  QueryClientProvider,
  useQuery,
} from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { WrittenMetric } from "@/components/dashboard/custom-dashboards/metric-dialog";
import { PlanMemory } from "@/components/dashboard/custom-dashboards/plan-memory";
import { PlanPreview } from "@/components/dashboard/custom-dashboards/plan-preview";
import { PlanQuestions } from "@/components/dashboard/custom-dashboards/plan-questions";
import {
  type AnalysisDesign,
  useAnalysisPlan,
} from "@/components/dashboard/custom-dashboards/use-analysis-plan";
import type {
  Meaning,
  MeaningChange,
} from "@/lib/custom-dashboards/generator/meaning";
import {
  BUSINESS,
  fieldsOf,
} from "@/lib/custom-dashboards/presets/__tests__/business-events";
import type { GuidedFields } from "@/lib/custom-dashboards/presets/guided";
import type { Metric } from "@/lib/custom-dashboards/presets/metrics";
import { getMessages } from "@/lib/i18n/messages";

let written: WrittenMetric;
const saveMeaning = vi.hoisted(() => vi.fn());
vi.mock("@/lib/custom-dashboards/client/custom-analyses", () => ({
  saveEventMeaning: saveMeaning,
}));
const opened = vi.fn();
let mounts = 0;
vi.mock("@/components/dashboard/custom-dashboards/canvas-card", () => ({
  CanvasCard: ({ card }: { card: { id: string; title: string } }) => (
    <figure data-id={card.id}>{card.title}</figure>
  ),
}));
// The menu is drawn open, since what it does matters here and not how.
vi.mock("@insightflare/ui/dropdown-menu", () => {
  const Box = ({ children }: { children?: React.ReactNode }) => (
    <div>{children}</div>
  );
  const Item = ({
    children,
    onSelect,
  }: {
    children?: React.ReactNode;
    onSelect?: () => void;
  }) => (
    <button type="button" onClick={onSelect}>
      {children}
    </button>
  );
  const Content = ({
    children,
    onCloseAutoFocus,
  }: {
    children?: React.ReactNode;
    onCloseAutoFocus?: (event: { preventDefault: () => void }) => void;
  }) => (
    <div onClick={() => onCloseAutoFocus?.({ preventDefault: () => {} })}>
      {children}
    </div>
  );
  return {
    DropdownMenu: Box,
    DropdownMenuContent: Content,
    DropdownMenuItem: Item,
    DropdownMenuSeparator: () => null,
    DropdownMenuSub: Box,
    DropdownMenuSubContent: Box,
    DropdownMenuSubTrigger: Box,
    DropdownMenuTrigger: () => null,
  };
});
vi.mock("@/components/dashboard/custom-dashboards/card-shell", () => ({
  CardChromeProvider: ({
    value,
    children,
  }: {
    value: { actions: React.ReactNode };
    children: React.ReactNode;
  }) => (
    <>
      {children}
      {value.actions}
    </>
  ),
}));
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
      <button
        type="button"
        onClick={() => {
          onAdd(written);
          onOpenChange(false);
        }}
      >
        Write
      </button>
    ) : null;
  },
}));

const messages = getMessages("en");
const copy = messages.customAnalyses.metric;
const READS: Record<string, GuidedFields> = Object.fromEntries(
  Object.entries(BUSINESS).map(([name, rows]) => [
    name,
    {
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
  ]),
);
let host: HTMLDivElement;
let root: Root;
let design: AnalysisDesign;

function Page({ name, active }: { name: string; active: boolean }) {
  design = useAnalysisPlan({
    siteId: "site-a",
    eventKey: "custom:" + name,
    read: READS[name],
    messages,
  });
  return (
    <>
      <PlanQuestions design={design} messages={messages} />
      <PlanPreview
        key={name}
        design={design}
        active={active}
        siteId="site-a"
        viewer="viewer"
        selection={{}}
        locale="en"
        messages={messages}
      />
    </>
  );
}

/** The same event as the page reads it, with what is kept about it. */
function Remembering({ name }: { name: string }) {
  const eventKey = "custom:" + name;
  const { data } = useQuery({
    queryKey: ["analysis-guided-fields", "viewer", "site-a", eventKey, 1],
    queryFn: async () => READS[name]!,
    initialData: READS[name],
    staleTime: Infinity,
  });
  design = useAnalysisPlan({
    siteId: "site-a",
    eventKey,
    read: data,
    messages,
  });
  return (
    <>
      <PlanQuestions design={design} messages={messages} />
      <PlanMemory
        design={design}
        siteId="site-a"
        viewer="viewer"
        messages={messages}
      />
    </>
  );
}

const show = (name: keyof typeof BUSINESS, active = true) =>
  act(async () => root.render(<Page name={name} active={active} />));
const nameOf = (item: Element) =>
  item.getAttribute("aria-label") ??
  item.closest("label")?.textContent ??
  item.textContent;
/** Presses a control, within what has this text when several are alike. */
const press = async (name: string, within = "") => {
  const button = Array.from(
    host.querySelectorAll(
      "button, [role=button], [role=checkbox], [role=radio]",
    ),
  ).find(
    (item) =>
      nameOf(item) === name &&
      (
        item.closest("fieldset, [data-card-id], li")?.textContent ?? ""
      ).includes(within),
  );
  if (!button) throw new Error(`no ${name} in ${host.textContent}`);
  await act(async () => (button as HTMLElement).click());
};
const shown = () =>
  Array.from(host.querySelectorAll("figure")).map(
    ({ textContent }) => textContent,
  );
const titles = () => design.plan!.cards.map(({ title }) => title);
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
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  opened.mockReset();
  mounts = 0;
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("lets a field be taken back after all of them were chosen", async () => {
  const names = ["a", "b", "c"];
  const rows = Array.from({ length: 30 }, (_, index) => ({
    link: names[index % 3],
    target: `https://${[7, 8, 9][index % 3]}.example.net`,
    form: ["path", "host"][index % 2],
  }));
  READS.links = {
    ...READS.payment!,
    fields: fieldsOf(rows),
    context: {
      ...READS.payment!.context,
      records: 30,
      twins: [["/link", "/target"]],
    },
  };
  await act(async () => root.render(<Page name="links" active />));
  const chosen = () =>
    design
      .plan!.fields.splits.filter((choice) => choice.chosen)
      .map(({ path }) => path);
  // The address stands beside the name that it belongs to.
  const listed = () =>
    design.plan!.cards.some(({ candidate }) => candidate.detailed);
  expect(titles()).toContain("Records by link");
  expect(chosen()).toEqual(["/form", "/link", "/target"]);
  const before = titles();
  expect(listed()).toBe(true);
  await press("target");
  expect(chosen()).toEqual(["/form", "/link"]);
  expect(listed()).toBe(false);
  await press("target");
  expect(chosen()).toEqual(["/form", "/link", "/target"]);
  // Back where it was, and not with the name crossed by its own address.
  expect(titles()).toEqual(before);
  expect(listed()).toBe(true);
  await press("link");
  expect(chosen()).toEqual(["/form", "/target"]);
});

it("says where the records speak against an answer", async () => {
  const rows = Array.from({ length: 40 }, (_, index) => ({
    seconds: [60, 300][index % 2],
  }));
  READS.plays = {
    ...READS.payment!,
    fields: fieldsOf(rows),
    context: {
      ...READS.payment!.context,
      sessions: "all",
      records: 40,
      distinct: { visitors: 0, sessions: 8 },
    },
  };
  await act(async () => root.render(<Page name="plays" active />));
  const doubt = "20 records, but there are only 8";
  await act(async () => design.answer("role:/seconds", ["grows"]));
  expect(host.textContent).not.toContain(doubt);
  await act(async () => design.answer("carrier", ["session"]));
  expect(host.textContent).toContain(doubt);
  await act(async () => design.answer("carrier", ["none"]));
  expect(host.textContent).not.toContain(doubt);
});

it("goes on at the answer where somebody wants to change it", async () => {
  await show("payment");
  await press("An amount that each record adds", "amount");
  expect(document.activeElement).toBe(document.body);
  // Another one is answered, so that the first is only told in short.
  const next = design.plan!.questions[0]!;
  await act(async () => design.answer(next.id, [next.options[0]!.value]));
  await act(async () =>
    host
      .querySelector<HTMLElement>("fieldset[data-open] [role=radio]")!
      .click(),
  );
  const edit = Array.from(
    host.querySelectorAll<HTMLElement>("button, [role=button]"),
  ).find((item) =>
    item.getAttribute("aria-label")?.startsWith(copy.plan.edit + ": "),
  )!;
  const question = edit.closest("li")!.querySelector("p")!.textContent!;
  await act(async () => edit.click());
  const active = document.activeElement!;
  expect(active.closest("fieldset")?.textContent).toContain(question);
  expect(active.getAttribute("aria-checked")).toBe("true");
});

it("starts with what needs no answer, and grows with each one", async () => {
  await show("payment");
  expect(shown()).toEqual(titles());
  expect(titles()).toContain("Records");
  expect(titles().join()).not.toContain("Total");
  // A few at once, and the others when somebody asks for them.
  expect(host.querySelectorAll("fieldset[data-open]")).toHaveLength(3);
  expect(host.textContent).not.toContain("isTest = true");
  await press("More questions (2)");
  expect(host.textContent).toContain(
    "1 records have isTest = true. Should they count?",
  );
  expect(host.textContent).toContain(
    "The name suggests: An amount that each record adds",
  );
  // The unit only matters once the amounts are known to add up.
  expect(host.textContent).not.toContain("In which unit is amount");
  await press("An amount that each record adds", "amount");
  expect(host.textContent).toContain("In which unit is amount");
  await press("Given by currency", "amount");
  await press("Leave them out");
  await press("success14");
  expect(titles().join()).not.toContain("Total amount");
  await press("Once, with its latest record");
  expect(titles()).toContain(
    "Total amount by currency, one per orderId (latest), only status = success and isTest ≠ true",
  );
  // What was answered is one line, and can be taken up again.
  const said = host.querySelector(`ul[aria-label="${copy.plan.confirmed}"]`)!;
  expect(said.textContent).toContain("Given by currency");
  expect(said.textContent).toContain("success");
  const unit = design.plan!.asked.find(({ id }) => id === "unit:/amount")!;
  await press(
    `${copy.plan.edit}: In which unit is amount recorded? For example ${unit.seen.examples!.join(", ")}.`,
  );
  expect(said.textContent).not.toContain("In which unit is amount");
  // What is skipped takes its figures with it, and nothing else.
  await press(copy.skip, "In which unit is amount");
  expect(titles().join()).not.toContain("Total amount");
  expect(titles()).toContain("Records, only isTest ≠ true");
});

it("leaves out a direction with its questions, and keeps what was said", async () => {
  await show("payment");
  await press("An amount that each record adds", "amount");
  const { numbers, states } = copy.plan.directions;
  for (const { name } of [numbers, states]) await press(name);
  expect(host.textContent).not.toContain("What does amount hold");
  for (const { name } of [numbers, states]) await press(name);
  expect(host.textContent).toContain("In which unit is amount");
  for (const direction of design.directions) {
    const { name } = copy.plan.directions[direction];
    await press(name);
  }
  expect(design.plan!.config).toBeNull();
  expect(host.textContent).toContain(copy.plan.nothing);
});

it("offers what takes more than the records show, and waits for it", async () => {
  await show("api");
  const { states } = copy.plan.directions;
  const box = (name: string) =>
    host
      .querySelector(`[role=checkbox][aria-label="${name}"]`)
      ?.getAttribute("aria-checked");
  expect(box(copy.plan.directions.activity.name)).toBe("true");
  expect(box(states.name)).toBe("false");
  await press(states.name);
  expect(design.directions).toContain("states");
  await press(states.name);
  expect(design.directions).not.toContain("states");
});

it("looks at the fields that are picked, and at one at least", async () => {
  await show("wide");
  expect(host.textContent).not.toContain("What does m40 hold");
  await press("m40", copy.plan.numbers);
  await press("More questions (1)");
  expect(host.textContent).toContain("What does m40 hold");
  for (const { path } of design
    .plan!.fields.numbers.filter(({ chosen }) => chosen)
    .slice(1))
    await press(path.slice(1), copy.plan.numbers);
  const [last, ...more] = design.plan!.fields.numbers.filter(
    ({ chosen }) => chosen,
  );
  expect(more).toEqual([]);
  await press(last!.path.slice(1), copy.plan.numbers);
  expect(
    design.plan!.fields.numbers.filter(({ chosen }) => chosen),
  ).toHaveLength(1);
});

it("changes, adds, removes and puts back single cards", async () => {
  await show("quiz");
  const before = titles();
  const ids = () =>
    Array.from(host.querySelectorAll("figure")).map((item) => [
      item.textContent,
      item.dataset.id,
    ]);
  const first = new Map(ids() as [string, string][]);
  await press(messages.customDashboards.cardActions.remove, "Records by Day");
  expect(titles()).toHaveLength(before.length - 1);
  // The others stay what they are, so that nothing is read again.
  for (const [title, id] of ids()) expect(first.get(title!)).toBe(id);
  await press("Add: Records by Day");
  expect(titles()).toEqual(before);

  await press("Show first", "Records by isPassed");
  expect(titles().indexOf("Records by isPassed")).toBeLessThan(
    before.indexOf("Records by isPassed"),
  );
  await press("Table", "Records by 等级");
  const grades = () =>
    design.plan!.cards.find(({ title }) => title === "Records by 等级")!;
  expect(grades().display.id).toBe("table");

  written = count({ operation: "distinct", path: "/等级" });
  await press(copy.plan.change, "Records by 等级");
  expect(opened).toHaveBeenLastCalledWith(
    true,
    { metric: grades().metric, typed: [] },
    1,
  );
  await press("Write");
  expect(titles()).toContain("Unique 等级");
  expect(titles()).not.toContain("Records by 等级");

  written = count({ operation: "sum", path: "/课程名称" });
  await press(copy.add);
  await press("Write");
  expect(host.textContent).toContain("课程名称 holds no numbers.");
  // What was said about one event is no word about another.
  await show("level");
  expect(titles()).not.toContain("Unique 等级");
  await show("quiz");
  expect(titles()).toContain("Unique 等级");
});

it("lists a few of the figures that are left out, and all on demand", async () => {
  await show("shipment");
  for (let turn = 0; turn < 8; turn++)
    await act(async () => {
      for (const { id, options, hint } of design.plan!.questions)
        design.answer(id, [hint ?? options[0]!.value]);
    });
  const left = () =>
    host.querySelectorAll(`section[aria-label="${copy.plan.off}"] li`).length;
  expect(left()).toBe(5);
  const more = design.plan!.omitted.filter(({ reason }) => reason !== "same");
  await press(`Show ${more.length - 5} more`);
  expect(left()).toBe(more.length);
});

it("keeps answers only when it is asked to, and can forget them", async () => {
  let kept: Meaning = {};
  saveMeaning.mockImplementation(
    async (_site: string, _event: string, change?: MeaningChange) =>
      (kept = change
        ? (Object.fromEntries(
            Object.entries({ ...kept, ...change }).filter(([, item]) => item),
          ) as Meaning)
        : {}),
  );
  const page = (key: number) => (
    <QueryClientProvider key={key} client={client}>
      <Remembering name="shipment" />
    </QueryClientProvider>
  );
  const client = new QueryClient();
  await act(async () => root.render(page(1)));
  const open = design.plan!.questions.length;
  expect(host.textContent).not.toContain(copy.memory.save);
  const [asked] = design.plan!.questions;
  const answer = [asked!.hint ?? asked!.options[0]!.value];
  await act(async () => design.answer(asked!.id, answer));
  expect(saveMeaning).not.toHaveBeenCalled();
  // A read that began before the answers were kept comes back after that.
  let late = () => {};
  const stale = client
    .fetchQuery({
      queryKey: [
        "analysis-guided-fields",
        "viewer",
        "site-a",
        "custom:shipment",
        1,
      ],
      queryFn: () =>
        new Promise<GuidedFields>((done) => {
          late = () => done(READS.shipment!);
        }),
    })
    .catch(() => null);
  await press(copy.memory.save);
  await vi.waitFor(() => expect(design.remembers).toBe(true));
  await act(async () => {
    late();
    await stale;
  });
  expect(design.remembers).toBe(true);
  expect(Object.keys(kept)).toEqual([asked!.id]);
  expect(host.textContent).toContain(copy.memory.kept);

  // Somebody who comes back finds it answered.
  await act(async () => root.render(page(2)));
  expect(design.answers).toEqual({ [asked!.id]: answer });
  expect(design.unsaved).toEqual({});
  expect(design.plan!.questions.map(({ id }) => id)).not.toContain(asked!.id);

  // Forgotten for the next time, it still holds for this analysis.
  await press(copy.memory.forget);
  await vi.waitFor(() => expect(design.remembers).toBe(false));
  expect(kept).toEqual({});
  expect(design.answers).toEqual({ [asked!.id]: answer });
  await act(async () => root.render(page(3)));
  expect(design.plan!.questions).toHaveLength(open);

  saveMeaning.mockRejectedValueOnce(new Error("offline"));
  await act(async () => design.answer(asked!.id, answer));
  await press(copy.memory.save);
  await vi.waitFor(() =>
    expect(host.querySelector("[role=alert]")?.textContent).toBe(
      copy.memory.failed,
    ),
  );
  expect(design.answers).toEqual({ [asked!.id]: answer });
});

it("says what cannot be told about something that stands", async () => {
  await show("level");
  const level = design.plan!.asked.find(({ kind }) => kind === "role")!;
  expect(host.textContent).not.toContain("No field tells what");
  await act(async () => design.answer(level.id, ["stands"]));
  expect(host.textContent).toContain("No field tells what");
});

it("draws and reads nothing while the draft is open", async () => {
  await show("job", false);
  expect(shown()).toEqual([]);
  expect(design.plan!.cards.length).toBeGreaterThan(0);
});
