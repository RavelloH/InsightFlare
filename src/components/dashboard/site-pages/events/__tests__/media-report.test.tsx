import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";

import { MediaReport } from "@/components/dashboard/site-pages/events/media-report";
import { fetchPrivateJson } from "@/lib/dashboard/client/request";
import {
  isMediaReportKey,
  MEDIA_REPORT_KEYS,
} from "@/lib/dashboard/media-report-keys";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import { analyticsFilterRegistry, parseFilterDsl } from "@/lib/filter-contract";
import { getMessages } from "@/lib/i18n/messages";
vi.mock("@/lib/dashboard/client/request", () => ({
  fetchPrivateJson: vi.fn(),
}));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
it("renders independent signals, explicit unknowns and measured zero, using exact private selectors", async () => {
  const host = document.createElement("div"),
    root = createRoot(host);
  document.body.appendChild(host);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const labels = getMessages("en").events.mediaReport;
  const filters = parseFilterDsl(
    'event.payload("/mediaKey") eq "demo"',
    analyticsFilterRegistry,
  );
  const window: TimeWindow = {
    preset: "today",
    from: 5000,
    to: 20000,
    interval: "hour",
    timeZone: "UTC",
  };
  const draw = (siteId: string) =>
    root.render(
      <QueryClientProvider client={client}>
        <MediaReport {...{ siteId, window, filters, labels }} locale="en" />
      </QueryClientProvider>,
    );
  const request = vi.mocked(fetchPrivateJson);
  expect(isMediaReportKey("ordinary:#media_start")).toBe(false);
  request.mockImplementation(async (path, raw) => {
    const p = raw as Record<string, string>;
    expect(p).not.toHaveProperty("eventName");
    expect(Object.values(MEDIA_REPORT_KEYS)).toContain(p.eventKey);
    expect(p).toMatchObject({ from: 5000, to: 20000, timeZone: "UTC" });
    expect(
      Object.keys(p).some(
        (k) => k === "filter" || k.startsWith("filter[") || k === "filters",
      ),
    ).toBe(true);
    if (p.siteId === "broken") throw Error("unavailable");
    if (path.endsWith("event-type-detail"))
      return {
        ok: true,
        summary: {
          events: p.eventKey === MEDIA_REPORT_KEYS.end ? 2 : 1,
          visitors: 0,
        },
      } as never;
    const value =
      p.fieldPath === "/provider"
        ? "html5"
        : p.fieldPath === "/playedMs"
          ? 0
          : p.fieldPath === "/milestone"
            ? 100
            : undefined;
    const items = value === undefined ? [] : [{ value, events: 1 }];
    return {
      ok: true,
      data: {
        items,
        pagination: {
          limit: 10,
          returned: items.length,
          hasMore: false,
          nextCursor: null,
        },
      },
    } as never;
  });
  try {
    await act(async () => draw("test"));
    await act(() => new Promise<void>((r) => setTimeout(r, 30)));
    expect(host.textContent).toContain(labels.note);
    expect(host.textContent).toContain("0 ms");
    expect(host.textContent).toContain("100%");
    expect(host.textContent).toContain("HTML5");
    expect(host.textContent).toContain(labels.noCapturedValues);
    const end = Array.from(host.querySelectorAll("dt")).find(
      (e) => e.textContent === labels.end,
    )?.nextElementSibling;
    expect(end?.textContent).toBe("2");
    await act(async () => draw("broken"));
    await act(() => new Promise<void>((r) => setTimeout(r, 30)));
    expect(host.textContent).toContain(labels.unavailable);
    expect(host.querySelectorAll("dt")).toHaveLength(0);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    client.clear();
  }
});
