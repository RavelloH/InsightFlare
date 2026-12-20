import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";

import { OutboundBreakdown } from "@/components/dashboard/site-pages/events/outbound-breakdown";
import { emptyEventFieldValues } from "@/lib/dashboard/client/data/empty";
import { fetchPrivateJson } from "@/lib/dashboard/client/request";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import { EMPTY_FILTER_DOCUMENT } from "@/lib/edge/analytics/contract";

vi.mock("@/lib/dashboard/client/request", () => ({
  fetchPrivateJson: vi.fn(),
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it("renders pending, empty, typed domain rows and a distinct request error", async () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const request = vi.mocked(fetchPrivateJson);
  const window: TimeWindow = {
    preset: "today",
    from: Date.UTC(2026, 11, 18),
    to: Date.UTC(2026, 11, 19),
    interval: "day",
    timeZone: "UTC",
  };
  const draw = (path: "/domain" | "/url" | "/detection") =>
    root.render(
      <QueryClientProvider client={client}>
        <OutboundBreakdown
          siteId="a"
          filters={EMPTY_FILTER_DOCUMENT}
          window={window}
          path={path}
          eventKey={path === "/detection" ? "system:#404" : undefined}
          valueLabels={
            path === "/detection" ? { http_status: "HTTP response" } : undefined
          }
          title="Destinations"
          empty="No clicks in this period"
          error="Could not load destinations"
          count="Clicks"
        />
      </QueryClientProvider>,
    );
  const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 15));
  try {
    let finish!: (value: unknown) => void;
    request.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    await act(async () => {
      draw("/domain");
    });
    expect(host.querySelector('[aria-busy="true"]')).not.toBeNull();
    expect(host.textContent).not.toContain("No clicks");
    expect(request).toHaveBeenCalledWith(
      "/api/private/event-type-field-values",
      expect.objectContaining({
        eventKey: "system:#outbound_click",
        fieldPath: "/domain",
        fieldValueType: "string",
        siteId: "a",
      }),
      { signal: expect.any(AbortSignal) },
    );
    await act(async () => {
      finish(emptyEventFieldValues("/domain", "string"));
      await flush();
    });
    expect(host.textContent).toContain("No clicks in this period");
    const urlPayload = emptyEventFieldValues("/url", "string");
    request.mockResolvedValueOnce({
      ...urlPayload,
      data: {
        ...urlPayload.data,
        pagination: { ...urlPayload.data.pagination, returned: 1 },
        items: [{ value: "https://example.org/path", events: 2 }],
      },
    });
    await act(async () => {
      draw("/url");
    });
    await act(flush);
    expect(host.textContent).toContain("https://example.org/path");
    expect(host.querySelector('[aria-label="Clicks: 2"]')?.textContent).toBe(
      "2",
    );
    request.mockRejectedValueOnce(new Error("request failed"));
    await act(async () => {
      await client.invalidateQueries({
        queryKey: ["event-field-breakdown"],
        refetchType: "active",
      });
      await flush();
    });
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(
      "Could not load destinations",
    );
    expect(host.textContent).not.toContain("No clicks");

    const evidence = emptyEventFieldValues("/detection", "string");
    request.mockResolvedValueOnce({
      ...evidence,
      data: {
        ...evidence.data,
        pagination: { ...evidence.data.pagination, returned: 1 },
        items: [{ value: "http_status", events: 3 }],
      },
    });
    await act(async () => {
      draw("/detection");
    });
    await act(flush);
    expect(request).toHaveBeenLastCalledWith(
      "/api/private/event-type-field-values",
      expect.objectContaining({
        eventKey: "system:#404",
        fieldPath: "/detection",
      }),
      { signal: expect.any(AbortSignal) },
    );
    expect(host.textContent).toContain("HTTP response");
    expect(host.textContent).not.toContain("http_status");
  } finally {
    await act(async () => root.unmount());
    client.clear();
    host.remove();
  }
});
