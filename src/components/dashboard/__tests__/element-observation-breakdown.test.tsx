import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { ElementObservationBreakdowns } from "@/components/dashboard/site-pages/events/element-observation-breakdown";
import { fetchEventTypeFieldValues } from "@/lib/dashboard/client/data/events";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import { ELEMENT_IMPRESSION_KEY } from "@/lib/edge/analytics/contract/element-observation-report";
import { analyticsFilterRegistry, parseFilterDsl } from "@/lib/filter-contract";
import type { AppMessages } from "@/lib/i18n/messages";

vi.mock("@/lib/dashboard/client/data/events", () => ({
  fetchEventTypeFieldValues: vi.fn(),
}));
const fetchValues = vi.mocked(fetchEventTypeFieldValues);
const currentWindow = {
  preset: "custom",
  from: 1000,
  to: 2000,
  timeZone: "UTC",
  interval: "hour",
} satisfies TimeWindow;
const filters = parseFilterDsl(
  'event.payload("/elementKey") eq "primary"',
  analyticsFilterRegistry,
);
const referenceFilters = parseFilterDsl(
  'event.payload("/elementKey") eq "secondary"',
  analyticsFilterRegistry,
);
const referenceWindow = { ...currentWindow, from: 100, to: 999 };
const labels = {
  loadError: "Could not load",
  triggerCount: "Events",
  elementObservations: {
    report: "Element reports",
    keys: "Key ranking",
    groups: "Group ranking",
    elementKey: "Key",
    group: "Group",
    knownVisitors: "Visitors with ID",
    unlinkedEvents: "Events without visitor ID",
    noGroups: "No groups",
    empty: "No events",
    topTen: "Top ten",
    ctrUnavailable: "Click-through rate unavailable",
    coverage: "Limited visitor coverage",
  },
} as AppMessages["events"];
let container: HTMLDivElement;
let root: Root;
let client: QueryClient;
function setup(compare = false) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  act(() =>
    root.render(
      <QueryClientProvider client={client}>
        <ElementObservationBreakdowns
          siteId="site"
          eventKey={ELEMENT_IMPRESSION_KEY}
          labels={labels}
          filters={filters}
          window={currentWindow}
          comparison={
            compare
              ? { window: referenceWindow, filters: referenceFilters }
              : null
          }
          currentLabel="Current"
          comparisonLabel="Reference"
        />
      </QueryClientProvider>,
    ),
  );
}
afterEach(() => {
  act(() => root?.unmount());
  client?.clear();
  container?.remove();
});
async function waitFor(check: () => void) {
  for (let i = 0; i < 50; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    try {
      check();
      return;
    } catch (error) {
      if (i === 49) throw error;
    }
  }
}
const cells = (value: string) =>
  Array.from(container.querySelectorAll("td,th")).filter(
    (node) => node.textContent === value,
  );
beforeEach(() => {
  fetchValues.mockReset();
});

it("runs the key and group rankings with separate current and reference filters", async () => {
  fetchValues.mockImplementation(async (_id, range, _key, path) => ({
    ok: true,
    fieldPath: path,
    fieldValueType: "string",
    data: {
      items: [
        {
          value:
            range.from === currentWindow.from ? "current-key" : "reference-key",
          events: 8,
          identifiableVisitors: 2,
          eventsWithoutVisitor: 6,
          occurrences: 8,
          firstSeenAt: 1200,
          lastSeenAt: 1700,
        },
      ],
      pagination: { limit: 10, returned: 1, hasMore: false, nextCursor: null },
    },
  }));
  setup(true);
  await waitFor(() => expect(fetchValues).toHaveBeenCalledTimes(4));
  for (const [range, filter] of [
    [currentWindow, filters],
    [referenceWindow, referenceFilters],
  ] as const)
    for (const path of ["/elementKey", "/group"])
      expect(fetchValues).toHaveBeenCalledWith(
        "site",
        range,
        ELEMENT_IMPRESSION_KEY,
        path,
        "string",
        filter,
        expect.objectContaining({ limit: 10, preserveErrors: true }),
      );
  await waitFor(() => expect(cells("reference-key")).toHaveLength(2));
  expect(
    container.querySelector("[data-ctr-status=unavailable]")?.textContent,
  ).toContain("Click-through rate unavailable");
  expect(cells("6")).toHaveLength(4);
});

it("does not make missing data zero or disguise failed rankings as empty", async () => {
  fetchValues.mockImplementation(async (_id, _range, _key, path) => {
    if (path === "/group") throw new Error("no access");
    return {
      ok: true,
      fieldPath: path,
      fieldValueType: "string",
      data: {
        items: [
          {
            value: "main",
            events: 1,
            occurrences: 1,
            firstSeenAt: 1000,
            lastSeenAt: 1000,
          },
        ],
        pagination: {
          limit: 10,
          returned: 1,
          hasMore: false,
          nextCursor: null,
        },
      },
    };
  });
  setup();
  await waitFor(() =>
    expect(container.querySelector("[role=alert]")?.textContent).toContain(
      "Could not load",
    ),
  );
  expect(container.textContent).not.toContain("No groups");
  await waitFor(() => expect(cells("\u2014")).toHaveLength(2));
});
