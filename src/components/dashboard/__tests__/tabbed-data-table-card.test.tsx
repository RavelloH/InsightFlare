import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type * as Motion from "motion/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  TabbedDataTableLoader,
  TabbedDataTableLoaderOptions,
  TabbedDataTablePage,
  TabbedDataTableRowBase,
} from "@/components/dashboard/common/tabbed-data-table-card";

import type * as DataTableSwitchModule from "../../../../packages/ui/src/components/ui/data-table-switch";
vi.mock(
  "../../../../packages/ui/src/components/ui/tabbed-table/animated-data-table-row",
  () => ({
    AnimatedDataTableRow: ({
      children,
      reduceMotion: _reduceMotion,
      ...props
    }: {
      children: ReactNode;
      reduceMotion?: boolean;
    } & Record<string, unknown>) => (
      <tr data-testid="table-data-row" {...props}>
        {children}
      </tr>
    ),
  }),
);
vi.mock(
  "../../../../packages/ui/src/components/ui/tabbed-table/tabbed-scroll-mask-card",
  () => ({
    TabbedScrollMaskCard: ({
      children,
      headerRight,
    }: {
      children: ReactNode;
      headerRight?: ReactNode;
    }) => (
      <div>
        {headerRight}
        {children}
      </div>
    ),
  }),
);
vi.mock(
  "../../../../packages/ui/src/components/ui/data-table-switch",
  async (importOriginal) => ({
    ...(await importOriginal<typeof DataTableSwitchModule>()),
    DataTableSwitch: ({
      loading,
      hasContent,
      header,
      loadingLabel,
      loadingRows,
      rows,
      footer,
    }: {
      loading: boolean;
      hasContent: boolean;
      header: ReactNode;
      loadingLabel: string;
      loadingRows?: ReactNode;
      rows: ReactNode;
      footer?: ReactNode;
    }) =>
      loading ? (
        <table data-testid="loading">
          <thead>{header}</thead>
          <tbody>
            {loadingRows ?? (
              <tr>
                <td>
                  <span data-testid="loading-indicator">{loadingLabel}</span>
                </td>
              </tr>
            )}
          </tbody>
        </table>
      ) : hasContent ? (
        <table>
          <thead>{header}</thead>
          <tbody>
            {rows}
            {footer}
          </tbody>
        </table>
      ) : (
        <div data-testid="empty">Empty</div>
      ),
  }),
);
vi.mock("@insightflare/ui/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@insightflare/ui/tooltip", () => ({
  Tooltip: ({ children }: { children: ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ children }: { children: ReactNode }) => <>{children}</>,
  TooltipContent: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock("motion/react", async (importOriginal) => ({
  ...(await importOriginal<typeof Motion>()),
  AnimatePresence: ({ children }: { children: ReactNode }) => children,
  useReducedMotion: () => true,
}));
import { MAX_COMPLETED_DATASET_CACHE_ENTRIES } from "@insightflare/product-ui/tabbed-table";

import {
  TabbedDataTableCard,
  type TabbedDataTableColumn,
} from "@/components/dashboard/common/tabbed-data-table-card";
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
interface TestRow extends TabbedDataTableRowBase {
  value: number;
}
type TestSortKey = "value";
type TestTab = "all";
const tabs = [{ value: "all", label: "All" }] as const;
const columns: readonly TabbedDataTableColumn<TestRow, TestSortKey, TestTab>[] =
  [
    {
      key: "value",
      label: "Value",
      getValue: (row) => row.value,
    },
  ];
function page(
  items: readonly TestRow[],
  nextCursor: string | null = null,
): TabbedDataTablePage<TestRow> {
  return {
    items,
    pagination: {
      limit: 2,
      returned: items.length,
      hasMore: nextCursor !== null,
      nextCursor,
    },
  };
}
function renderTable(
  loader: TabbedDataTableLoader<TestTab, TestRow, TestSortKey>,
  delta?: {
    rows: readonly TestRow[];
    merge: (
      snapshot: readonly TestRow[],
      delta: readonly TestRow[],
      complete: boolean,
    ) => readonly TestRow[];
  },
) {
  const client = new QueryClient({
    defaultOptions: { queries: { gcTime: 0, retry: false } },
  });
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      <QueryClientProvider client={client}>
        <TabbedDataTableCard<TestTab, TestRow, TestSortKey>
          tabs={tabs}
          columns={columns}
          loader={loader}
          liveDeltaRows={delta ? { all: delta.rows } : undefined}
          mergeLiveDeltaRows={delta?.merge}
          liveSortKey="value"
          limit={2}
          sortActionLabel={(label) => `Sort by ${label}`}
          loadingLabel="Loading"
          emptyLabel="Empty"
          search={false}
          export={false}
        />
      </QueryClientProvider>,
    );
  });
  return { client, container, root };
}
async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
}
async function waitForTable(assertion: () => void) {
  for (let attempt = 0; attempt < 100; attempt++) {
    await settle();
    try {
      assertion();
      return;
    } catch (error) {
      if (attempt === 99) throw error;
    }
  }
}
function renderedLabels(container: HTMLDivElement) {
  return Array.from(
    container.querySelectorAll('tbody [data-testid="table-data-row"]'),
    (row) => row.querySelector("td")?.textContent?.trim(),
  ).filter((label): label is string => Boolean(label));
}
describe("TabbedDataTableCard loader contract", () => {
  let container: HTMLDivElement | undefined;
  let root: Root | undefined;
  let client: QueryClient | undefined;

  afterEach(() => {
    act(() => root?.unmount());
    client?.clear();
    container?.remove();
    root = undefined;
    client = undefined;
    container = undefined;
  });

  it("renders a loading indicator while the requested page is pending", () => {
    const loader = vi.fn(
      (_options: TabbedDataTableLoaderOptions<TestTab, TestSortKey>) =>
        new Promise<TabbedDataTablePage<TestRow>>(() => undefined),
    );
    ({ client, container, root } = renderTable(loader));

    expect(
      container!.querySelector('[data-testid="loading-indicator"]')
        ?.textContent,
    ).toBe("Loading");
  });

  it("renders rows in the order returned by the loader", async () => {
    const loader = vi.fn(
      async (_options: TabbedDataTableLoaderOptions<TestTab, TestSortKey>) =>
        page([
          { key: "low", value: 1 },
          { key: "high", value: 10 },
        ]),
    );
    ({ client, container, root } = renderTable(loader));

    await settle();

    expect(renderedLabels(container!)).toEqual(["low", "high"]);
  });

  it("tells card actions when the rows belong to the previous request", async () => {
    const finish: Array<(value: ReturnType<typeof page>) => void> = [];
    const loader = vi.fn(
      () =>
        new Promise<ReturnType<typeof page>>((resolve) => {
          finish.push(resolve);
        }),
    );
    let view:
      | {
          loading: boolean;
          rows: readonly TestRow[];
          getRowLabel: (row: TestRow, tab: TestTab) => string | Promise<string>;
        }
      | undefined;
    const show = (requestKey: string) =>
      act(() =>
        root!.render(
          <QueryClientProvider client={client!}>
            <TabbedDataTableCard<TestTab, TestRow, TestSortKey>
              tabs={tabs}
              columns={columns}
              loader={loader}
              requestKey={requestKey}
              loadingLabel="Loading"
              emptyLabel="Empty"
              search={false}
              export={false}
              rowAdapter={{
                getExportLabel: (row) => `raw ${row.key}`,
                getDisplayLabel: (row) =>
                  row.key === "new" ? "Shown name" : `shown ${row.key}`,
              }}
              renderAction={(current) => {
                view = current;
                return null;
              }}
            />
          </QueryClientProvider>,
        ),
      );
    client = new QueryClient();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    show("last week");
    finish[0]!(page([{ key: "old", value: 1 }]));
    await waitForTable(() => expect(view!.loading).toBe(false));

    show("this week");
    await waitForTable(() => expect(finish).toHaveLength(2));
    expect(view!.rows.map((row) => row.key)).toEqual(["old"]);
    expect(view!.loading).toBe(true);
    finish[1]!(page([{ key: "new", value: 2 }]));
    await waitForTable(() => expect(view!.loading).toBe(false));
    expect(view!.rows.map((row) => row.key)).toEqual(["new"]);
    // Actions get the name on screen, not the raw value of an export.
    expect(view!.getRowLabel(view!.rows[0]!, tabs[0].value)).toBe("Shown name");
  });

  it("sorts locally after the complete result has loaded", async () => {
    const loader = vi.fn(
      async (_options: TabbedDataTableLoaderOptions<TestTab, TestSortKey>) =>
        page([
          { key: "high", value: 10 },
          { key: "low", value: 1 },
        ]),
    );
    ({ client, container, root } = renderTable(loader));
    // A click before the result is complete is a request to the server.
    await waitForTable(() =>
      expect(renderedLabels(container!)).toEqual(["high", "low"]),
    );

    act(() => {
      container!
        .querySelector<HTMLButtonElement>('button[aria-label="Sort by Value"]')
        ?.click();
    });
    await settle();

    expect(loader).toHaveBeenCalledTimes(1);
    expect(renderedLabels(container!)).toEqual(["low", "high"]);
  });

  it("overlays only known candidates while paginated and keeps the original cursor", async () => {
    let resolveNext!: (value: TabbedDataTablePage<TestRow>) => void;
    const nextPage = new Promise<TabbedDataTablePage<TestRow>>((resolve) => {
      resolveNext = resolve;
    });
    const loader = vi.fn(
      async ({ cursor }: TabbedDataTableLoaderOptions<TestTab, TestSortKey>) =>
        cursor === null
          ? page(
              [
                { key: "a", value: 10 },
                { key: "b", value: 5 },
              ],
              "next",
            )
          : nextPage,
    );
    const delta = [
      { key: "b", value: 10 },
      { key: "new", value: 100 },
    ];
    const merge = vi.fn(
      (
        snapshot: readonly TestRow[],
        rows: readonly TestRow[],
        complete: boolean,
      ) => {
        const byKey = new Map(rows.map((row) => [row.key, row]));
        const result = snapshot.map((row) => ({
          ...row,
          value: row.value + (byKey.get(row.key)?.value ?? 0),
        }));
        if (complete)
          for (const row of rows)
            if (!snapshot.some((x) => x.key === row.key)) result.push(row);
        return result;
      },
    );
    ({ client, container, root } = renderTable(loader, { rows: delta, merge }));
    await waitForTable(() => {
      expect(renderedLabels(container!)).toEqual(["b", "a"]);
    });
    expect(merge.mock.calls.some((call) => call[2] === false)).toBe(true);
    await waitForTable(() => {
      expect(loader).toHaveBeenCalledTimes(2);
      expect(renderedLabels(container!)).toEqual(["b", "a"]);
      expect(container!.querySelector('[role="status"]')?.textContent).toBe(
        "Loading",
      );
    });
    await act(async () => {
      resolveNext(page([{ key: "c", value: 2 }]));
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    await waitForTable(() => {
      expect(renderedLabels(container!)).toContain("new");
    });
    expect(loader).toHaveBeenCalledTimes(2);
    expect(loader.mock.calls[1][0].cursor).toBe("next");
    expect(merge.mock.calls.some((call) => call[2] === true)).toBe(true);
  });
  it("appends pages without changing their loader order", async () => {
    const loader = vi.fn(
      async ({ cursor }: TabbedDataTableLoaderOptions<TestTab, TestSortKey>) =>
        cursor === null
          ? page(
              [
                { key: "page-one-a", value: 1 },
                { key: "page-one-b", value: 2 },
              ],
              "next",
            )
          : page([
              { key: "page-two-a", value: 3 },
              { key: "page-two-b", value: 4 },
            ]),
    );
    ({ client, container, root } = renderTable(loader));
    await waitForTable(() => {
      expect(renderedLabels(container!)).toHaveLength(4);
    });
    expect(loader).toHaveBeenCalledTimes(2);
    expect(loader.mock.calls[1]?.[0]).toMatchObject({ cursor: "next" });
    expect(renderedLabels(container!)).toEqual([
      "page-one-a",
      "page-one-b",
      "page-two-a",
      "page-two-b",
    ]);
  });

  it("bounds completedRowsByDatasetRef across changing requestKey revisions", async () => {
    const loader = vi.fn(
      async (_options: TabbedDataTableLoaderOptions<TestTab, TestSortKey>) =>
        page([{ key: "row-a", value: 1 }]),
    );
    const testClient = new QueryClient({
      defaultOptions: { queries: { gcTime: 0, retry: false } },
    });
    const testContainer = document.createElement("div");
    document.body.appendChild(testContainer);
    const testRoot = createRoot(testContainer);
    client = testClient;
    container = testContainer;
    root = testRoot;

    const renderWithKey = (requestKey: string) => {
      act(() => {
        testRoot.render(
          <QueryClientProvider client={testClient}>
            <TabbedDataTableCard<TestTab, TestRow, TestSortKey>
              tabs={tabs}
              columns={columns}
              loader={loader}
              requestKey={requestKey}
              limit={2}
              sortActionLabel={(label) => `Sort by ${label}`}
              loadingLabel="Loading"
              emptyLabel="Empty"
              search={false}
              export={false}
            />
          </QueryClientProvider>,
        );
      });
    };

    const totalRevisions = MAX_COMPLETED_DATASET_CACHE_ENTRIES + 6;
    for (let i = 0; i < totalRevisions; i++) {
      renderWithKey(`rev-${i}`);
      await waitForTable(() => {
        expect(loader).toHaveBeenCalledTimes(i + 1);
      });
    }

    // Revisiting a recent key within the bound hits the local completed cache
    renderWithKey(`rev-${totalRevisions - 2}`);
    await settle();
    expect(loader).toHaveBeenCalledTimes(totalRevisions);

    // Revisiting the oldest key (evicted past MAX_COMPLETED_DATASET_CACHE_ENTRIES) re-fetches
    renderWithKey("rev-0");
    await waitForTable(() => {
      expect(loader).toHaveBeenCalledTimes(totalRevisions + 1);
    });
  });
});
