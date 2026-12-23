import { act, type ReactNode, useState } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";

import { makeCanvasQuery } from "@/components/dashboard/custom-dashboards/canvas-editor-model";
import { CanvasQueryEditor } from "@/components/dashboard/custom-dashboards/canvas-query-editor";
import {
  ObservedActivityResult,
  retainsPrivateVisitCardDraft,
  terminalPrivateVisitDraftError,
} from "@/components/dashboard/custom-dashboards/dashboard-page";
import type { SourceCatalog } from "@/components/dashboard/custom-dashboards/source-catalog";
import { SCOPED_EXPLORE_CAPABILITIES } from "@/lib/api-v1/contract/dto/explore";
import { DashboardRequestError } from "@/lib/custom-dashboards/client/api";
import type { DashboardQueryV2 } from "@/lib/custom-dashboards/contract/config-v2";
import { getMessages } from "@/lib/i18n/messages";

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
vi.mock("@insightflare/ui/auto-resizer", () => ({
  AutoResizer: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock("@insightflare/ui/auto-transition", () => ({
  AutoTransition: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock("@/components/dashboard/filters/filter-editor", () => ({
  FilterEditor: ({
    onApply,
    onCancel,
  }: {
    onApply: (dsl: string) => void;
    onCancel: () => void;
  }) => (
    <div>
      <button type="button" onClick={() => onApply('path eq "/"')}>
        apply-filter
      </button>
      <button type="button" onClick={onCancel}>
        cancel-filter
      </button>
    </div>
  ),
}));

const messages = getMessages("en");
const catalog: SourceCatalog = {
  teams: [{ id: "team", name: "Team" }],
  sites: [
    { id: "site", name: "Site", domain: "site.test", teamId: "team" },
    { id: "other", name: "Other", domain: "other.test", teamId: "team" },
  ],
  label: (source) => (source.type === "site" ? source.siteId : source.type),
  scopeTeamId: "team",
  loading: false,
};

describe("private Visits form draft reauthorization", () => {
  it("discards only known terminal write rejections, not a transport or generic error", () => {
    expect(
      terminalPrivateVisitDraftError(
        new DashboardRequestError(409, "dashboard_revision_conflict", 4),
      ),
    ).toBe("revision");
    expect(
      terminalPrivateVisitDraftError(
        new DashboardRequestError(404, "dashboard_not_found"),
      ),
    ).toBe("authority");
    expect(
      terminalPrivateVisitDraftError(
        new DashboardRequestError(400, "dashboard_source_out_of_scope"),
      ),
    ).toBe("source");
    for (const failure of [
      new TypeError("Failed to fetch"),
      new DashboardRequestError(404, "request_failed"),
      new DashboardRequestError(502, "request_failed"),
      new DashboardRequestError(400, "invalid_dashboard"),
      null,
    ]) {
      expect(terminalPrivateVisitDraftError(failure)).toBeNull();
    }
  });

  it("retains pending input and accepts only the same revision and complete scoped selection", () => {
    const draft = {
      revision: 3,
      open: true,
      title: "Unsaved",
      metric: "visitors" as const,
      choice: { wholeTeam: false, siteIds: ["site", "other"] },
    };
    const ready = { status: "ready", revision: 3, catalog } as const;
    expect(retainsPrivateVisitCardDraft(draft, { status: "pending" })).toBe(
      true,
    );
    expect(retainsPrivateVisitCardDraft(draft, ready)).toBe(true);
    expect(retainsPrivateVisitCardDraft(draft, { ...ready, revision: 4 })).toBe(
      false,
    );
    expect(retainsPrivateVisitCardDraft(draft, { status: "unavailable" })).toBe(
      false,
    );
    expect(
      retainsPrivateVisitCardDraft(draft, {
        ...ready,
        catalog: { ...catalog, sites: [], loading: true },
      }),
    ).toBe(true);
    for (const changed of [
      { ...catalog, sites: [catalog.sites[0]!] },
      { ...catalog, unavailable: true },
      {
        ...catalog,
        sites: catalog.sites.map((site) =>
          site.id === "other" ? { ...site, teamId: "different" } : site,
        ),
      },
    ]) {
      expect(
        retainsPrivateVisitCardDraft(draft, { ...ready, catalog: changed }),
      ).toBe(false);
    }
    expect(draft).toMatchObject({
      title: "Unsaved",
      metric: "visitors",
      choice: { siteIds: ["site", "other"] },
    });
  });
});

async function harness(
  start: DashboardQueryV2,
  action: (api: {
    click: (text: string, index?: number) => Promise<void>;
    choose: (label: string, value: string, index?: number) => Promise<void>;
    fill: (label: string, value: string) => Promise<void>;
    /** Toggle a site; null when its checkbox is locked. */
    toggle: (site: string) => Promise<boolean | null>;
    contents: () => string;
    query: () => DashboardQueryV2;
    removed: () => number;
  }) => Promise<void>,
  sources: SourceCatalog = catalog,
) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  let saved = start;
  let removed = 0;
  function Subject() {
    const [query, set] = useState(start);
    return (
      <CanvasQueryEditor
        query={query}
        index={0}
        catalog={sources}
        messages={messages}
        locale="en"
        removable
        onChange={(next) => {
          saved = next;
          set(next);
        }}
        onRemove={() => {
          removed += 1;
        }}
      />
    );
  }
  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={new QueryClient()}>
          <Subject />
        </QueryClientProvider>,
      ),
    );
    await action({
      click: async (label, index = 0) => {
        const item = Array.from(host.querySelectorAll("button")).filter(
          (b) =>
            b.textContent?.includes(label) ||
            b.getAttribute("aria-label") === label,
        )[index];
        expect(item, label).toBeDefined();
        await act(async () => item!.click());
      },
      choose: async (label, value, index = 0) => {
        const select = host.querySelectorAll(`select[aria-label="${label}"]`)[
          index
        ] as unknown as HTMLSelectElement | undefined;
        expect(select, label).toBeDefined();
        await act(async () => {
          select!.value = value;
          select!.dispatchEvent(new Event("change", { bubbles: true }));
        });
      },
      fill: async (label, value) => {
        const input = Array.from(host.querySelectorAll("label"))
          .find((item) => item.textContent?.startsWith(label))
          ?.querySelector("input");
        expect(input, label).toBeTruthy();
        await act(async () => {
          Object.getOwnPropertyDescriptor(
            HTMLInputElement.prototype,
            "value",
          )!.set!.call(input, value);
          input!.dispatchEvent(new Event("input", { bubbles: true }));
        });
      },
      toggle: async (site) => {
        const box = Array.from(host.querySelectorAll("fieldset label"))
          .find((item) => item.textContent === site)
          ?.querySelector<HTMLButtonElement>('[role="checkbox"]');
        expect(box, site).toBeTruthy();
        if (box!.disabled || box!.hasAttribute("data-disabled")) return null;
        await act(async () => box!.click());
        return box!.getAttribute("aria-checked") === "true";
      },
      contents: () => host.textContent ?? "",
      query: () => saved,
      removed: () => removed,
    });
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
}

describe("Canvas query editor", () => {
  it("explores visits with several metrics, groupings and an order", async () => {
    await harness(
      makeCanvasQuery("site", "explore", "q"),
      async ({ click, choose, fill, contents, query }) => {
        expect(contents()).toContain("Data 1");
        expect(contents()).toContain(
          messages.customDashboards.canvas.editor.noGrouping,
        );
        await choose("Metric 1", "visitors");
        await click("Add metric");
        await click("Add metric");
        const definition = () => {
          const current = query();
          if (
            current.kind !== "explore" ||
            current.definition.source !== "visit"
          )
            throw new Error("not a visit query");
          return current.definition;
        };
        expect(definition().measures.map((m) => m.id)).toEqual([
          "views",
          "views_2",
          "sessions",
        ]);
        await click("Remove · Metric 3");
        await click("Add grouping");
        expect(definition().dimensions).toEqual([
          { id: "pathname", field: { kind: "visit", field: "pathname" } },
        ]);
        await choose("Group by 1", "visitedAt");
        expect(definition().interval).toBe("day");
        await choose("Time bucket", "week");
        expect(definition().interval).toBe("week");
        await choose("Sort by", "views");
        await choose("Order", "asc");
        expect(definition().sort).toEqual({ id: "views", direction: "asc" });
        await choose("Sort by", "auto");
        expect(definition().sort).toBeUndefined();
        await click("Remove · Group by 1");
        expect(definition().dimensions).toEqual([]);
        expect(definition().interval).toBeUndefined();
        await fill("Data name", "Traffic");
        expect(query().label).toBe("Traffic");
        await fill("Data name", "");
        expect(query()).not.toHaveProperty("label");
      },
    );
  });

  it("reads selected sites or a whole team without losing the query", async () => {
    const sources: SourceCatalog = {
      ...catalog,
      teams: [...catalog.teams, { id: "solo", name: "Solo" }],
      sites: [
        ...catalog.sites,
        { id: "third", name: "Third", domain: "third.test", teamId: "team" },
        { id: "alone", name: "Alone", domain: "alone.test", teamId: "solo" },
      ],
    };
    const start = makeCanvasQuery("other", "explore", "q");
    await harness(
      start,
      async ({ choose, contents, query, toggle }) => {
        // A one-site team has no set to choose.
        expect(contents()).toContain("Team · Selected sites");
        expect(contents()).not.toContain("Solo · Selected sites");
        await choose("Source", "sites:team");
        expect(query()).toEqual({
          ...start,
          source: { type: "sites", siteIds: ["other", "site"] },
        });
        // Two are the least a set can hold.
        expect(await toggle("Site")).toBeNull();
        expect(await toggle("Third")).toBe(true);
        expect(await toggle("Other")).toBe(false);
        expect(query().source).toEqual({
          type: "sites",
          siteIds: ["site", "third"],
        });
        await choose("Source", "team:team");
        expect(query()).toEqual({
          ...start,
          source: { type: "team", teamId: "team" },
        });
        // Explore applies the filter; only fixed team reports ignore it.
        expect(contents()).not.toContain(
          messages.customDashboards.editor.teamNotice,
        );
        await choose("Data type", "event");
        expect(query()).toMatchObject({
          source: { type: "team", teamId: "team" },
          definition: { source: "event" },
        });
        // Realtime data exists per site only.
        await choose("Data type", "realtime");
        expect(query()).toMatchObject({
          kind: "realtime",
          source: { type: "site" },
        });
      },
      sources,
    );
  });

  it("builds a session query: depth by entry page, over time, and its distribution", async () => {
    await harness(
      makeCanvasQuery("site", "explore", "q"),
      async ({ click, choose, contents, query }) => {
        const definition = () => {
          const current = query();
          if (
            current.kind !== "explore" ||
            current.definition.source !== "session"
          )
            throw new Error("not a session query");
          return current.definition;
        };
        await choose("Data type", "session");
        expect(definition()).toMatchObject({
          grain: "session",
          measures: [{ operation: "metric", metric: "sessions" }],
        });
        expect(contents()).toContain(
          messages.customDashboards.canvas.editor.sessionRows,
        );
        await click("Add metric");
        await choose("Metric 2", "avg:views");
        expect(definition().measures[1]).toEqual({
          id: "views",
          operation: "avg",
          field: { kind: "session", field: "views" },
        });
        await click("Add grouping");
        expect(definition().dimensions).toEqual([
          { id: "entryPage", field: { kind: "session", field: "entryPage" } },
        ]);
        await choose("Group by 1", "startedAt");
        expect(definition().interval).toBe("day");
        await choose("Group by 1", "exitPage");
        expect(definition().interval).toBeUndefined();
        await click("Remove · Group by 1");
        await choose("Statistic", "histogram");
        expect(definition()).toMatchObject({
          measures: [],
          statistics: [
            {
              operation: "histogram",
              field: { kind: "session", field: "views" },
              bins: 12,
            },
          ],
        });
        await choose("Distribution of", "durationMs");
        expect(definition().statistics).toMatchObject([
          { field: { kind: "session", field: "durationMs" } },
        ]);
        await choose("Statistic", "none");
        expect(definition()).toMatchObject({
          measures: [{ operation: "metric", metric: "sessions" }],
        });
      },
    );
  });

  it("builds a visitor query and leaves its fields behind on a change of data", async () => {
    await harness(
      makeCanvasQuery("site", "explore", "q", "visitor"),
      async ({ click, choose, query }) => {
        await choose("Metric 1", "max:activeSpanMs");
        await click("Add grouping");
        await choose("Group by 1", "firstSeenAt");
        await choose("Time bucket", "week");
        expect(query()).toMatchObject({
          definition: {
            source: "visitor",
            interval: "week",
            measures: [
              {
                operation: "max",
                field: { kind: "visitor", field: "activeSpanMs" },
              },
            ],
            dimensions: [{ field: { field: "firstSeenAt" } }],
          },
        });
        await choose("Data type", "visit");
        expect(query()).toMatchObject({
          definition: {
            source: "visit",
            dimensions: [],
            measures: [{ operation: "metric", metric: "views" }],
          },
        });
      },
    );
  });

  it("switches the kind of data and the source, keeping the query's place", async () => {
    await harness(
      makeCanvasQuery("site", "explore", "q"),
      async ({ choose, contents, query }) => {
        await choose("Source", "site:other");
        expect(query().source).toEqual({ type: "site", siteId: "other" });
        await choose("Data type", "event");
        expect(query()).toMatchObject({
          id: "q",
          kind: "explore",
          definition: { source: "event" },
        });
        await choose("Data type", "fixed");
        expect(query()).toMatchObject({
          id: "q",
          kind: "fixed",
          source: { siteId: "other" },
        });
        await choose("Metric", "traffic.visitors");
        await choose("Data shape", "time-series");
        expect(query()).toMatchObject({
          definitionId: "traffic.visitors",
          shape: "time-series",
        });
        await choose("Source", "team:team");
        expect(query().source).toEqual({ type: "team", teamId: "team" });
        expect(contents()).toContain(
          messages.customDashboards.editor.teamNotice,
        );
        await choose("Data type", "realtime");
        expect(query()).toMatchObject({ kind: "realtime" });
        expect(contents()).toContain(
          messages.customDashboards.editor.realtimeNotice,
        );
      },
    );
  });

  it("shows date range, comparison and filters directly", async () => {
    await harness(
      makeCanvasQuery("site", "fixed", "q"),
      async ({ click, choose, contents, query, removed }) => {
        const editor = messages.customDashboards.canvas.editor;
        expect(contents()).toContain(editor.rangeAndFilters);
        await choose("Date range", "30d");
        expect(query().context.range).toEqual({ preset: "30d" });
        await choose("Date range", "inherit");
        expect(query().context.range).toBeUndefined();
        await choose("Comparison", "previous");
        expect(query().context.comparison).toBe("previous");
        await choose("Query filter", "independent");
        expect(query().context.filterMode).toBe("independent");
        await click("Add filter");
        await click("apply-filter");
        expect(query().context.filterDsl).toBe('path eq "/"');
        await click("Edit filter");
        await click("cancel-filter");
        await click("Clear");
        expect(query().context.filterDsl).toBe("");
        await click("Remove · Data 1");
        expect(removed()).toBe(1);
      },
    );
  });
});

describe("private observed activity preview", () => {
  it("renders exact measured zero bands, but no invented table for empty evidence", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    const client = new QueryClient();
    const timeRange = {
      kind: "absolute",
      from: "2026-11-01T05:00:00.000Z",
      to: "2026-11-01T07:00:00.000Z",
      timeZone: "America/New_York",
    } as const;
    const request = {
      capability: "visitor.observed_sessions_histogram",
      source: { type: "team", teamId: "team" },
      timeRange,
    } as const;
    const originalFetch = globalThis.fetch;
    const copy = messages.customDashboards.canvas.editor;
    const response = (status: "empty" | "observed") =>
      Response.json({
        data: {
          source: request.source,
          result: {
            mode: "execute",
            subjectType: "team",
            timeRange: {
              from: timeRange.from,
              to: timeRange.to,
              timeZone: timeRange.timeZone,
            },
            capability: SCOPED_EXPLORE_CAPABILITIES[request.capability],
            ...(status === "empty"
              ? {
                  status,
                  reason: "no_observed_visitors",
                  observedVisitorCount: 0,
                  buckets: null,
                }
              : {
                  status,
                  observedVisitorCount: 2,
                  buckets: { zero: 1, one: 0, two: 1, threePlus: 0 },
                }),
          },
        },
      });
    const render = (attempt: number) =>
      act(async () => {
        root.render(
          <QueryClientProvider client={client}>
            <ObservedActivityResult
              dashboardId="board"
              requestKey="same-authority"
              request={request}
              attempt={attempt}
              locale="en"
            />
          </QueryClientProvider>,
        );
      });
    try {
      globalThis.fetch = vi.fn(async () => response("observed"));
      await render(1);
      await vi.waitFor(async () => {
        await act(async () => {});
        expect(
          Array.from(host.querySelectorAll("tbody tr")).map(
            (row) => row.textContent,
          ),
        ).toEqual(["01", "10", "21", "3+0"]);
      });
      expect(host.textContent).toContain(copy.observedZeroVisitors);
      expect(host.textContent).toContain(timeRange.timeZone);
      expect(host.textContent).toContain(timeRange.from);
      let finishObsolete!: (value: Response) => void;
      const obsolete = new Promise<Response>((resolve) => {
        finishObsolete = resolve;
      });
      const fetch = vi.fn<typeof globalThis.fetch>();
      fetch.mockImplementationOnce(() => obsolete);
      fetch.mockImplementationOnce(async () => response("empty"));
      globalThis.fetch = fetch;
      await render(2);
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
      const oldSignal = fetch.mock.calls[0]?.[1]?.signal;
      await render(3);
      await vi.waitFor(async () => {
        await act(async () => {});
        expect(host.textContent).toContain(copy.observedEmptyVisitors);
      });
      expect(oldSignal?.aborted).toBe(true);
      await act(async () => {
        finishObsolete(response("observed"));
        await obsolete;
      });
      expect(host.textContent).toContain(copy.observedEmptyVisitors);
      expect(host.querySelector("table")).toBeNull();
    } finally {
      globalThis.fetch = originalFetch;
      await act(async () => root.unmount());
      client.clear();
      host.remove();
    }
  });
});
