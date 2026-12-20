import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";

import { ObservationReport } from "@/components/dashboard/site-pages/events/observation-reports";
import { fetchPrivateJson } from "@/lib/dashboard/client/request";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import { analyticsFilterRegistry, parseFilterDsl } from "@/lib/filter-contract";
import { getMessages } from "@/lib/i18n/messages";

vi.mock("@/lib/dashboard/client/request", () => ({
  fetchPrivateJson: vi.fn(),
}));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
it("renders current filtered typed metrics, partial capture, observed duration and genuine errors", async () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const labels = getMessages("en").events.observationReports;
  const request = vi.mocked(fetchPrivateJson);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const window: TimeWindow = {
    preset: "today",
    from: 5000,
    to: 20000,
    interval: "hour",
    timeZone: "UTC",
  };
  const filters = parseFilterDsl(
    'event.payload("/outcome") exists',
    analyticsFilterRegistry,
  );
  const draw = (kind: "form" | "clipboard") =>
    root.render(
      <QueryClientProvider client={client}>
        <ObservationReport
          {...{ kind, window, filters, labels }}
          siteId="test"
          locale="en"
        />
      </QueryClientProvider>,
    );
  const flush = () => new Promise<void>((r) => setTimeout(r, 25));
  const rows = (xs: [string | number, number][]) => ({
    ok: true,
    data: {
      items: xs.map(([value, events]) => ({ value, events })),
      pagination: {
        limit: 10,
        returned: xs.length,
        hasMore: false,
        nextCursor: null,
      },
    },
  });
  request.mockImplementation(async (path, raw) => {
    const params = raw as Record<string, string>;
    expect(params).not.toHaveProperty("eventName");
    expect(params).toMatchObject({
      siteId: "test",
      from: 5000,
      to: 20000,
      timeZone: "UTC",
    });
    expect(
      Object.keys(params).some(
        (k) => k === "filter" || k.startsWith("filter[") || k === "filters",
      ),
    ).toBe(true);
    if (path.endsWith("event-type-detail"))
      return {
        ok: true,
        summary:
          params.eventKey === "system:#form_start"
            ? { events: 2, visitors: 1 }
            : { events: 6, visitors: 4 },
      } as never;
    if (path.endsWith("event-type-fields"))
      return {
        ok: true,
        data: {
          items: [{ path: "/durationMs", valueType: "number", events: 2 }],
          pagination: {
            limit: 20,
            returned: 1,
            hasMore: false,
            nextCursor: null,
          },
        },
      } as never;
    const key = params.eventKey;
    if (key === "system:#copy") {
      if (params.fieldPath === "/method")
        return rows([
          ["native", 8],
          ["app", 4],
        ]) as never;
      if (params.fieldPath === "/outcome")
        return rows([
          ["confirmed", 3],
          ["intent", 1],
        ]) as never;
      if (params.fieldPath === "/elementKey")
        return rows([["sample", 2]]) as never;
      return rows([]) as never;
    }
    expect(["system:#form_start", "system:#form_submit"]).toContain(key);
    if (params.fieldPath === "/method")
      return rows([
        ["native", 3],
        ["app", 3],
      ]) as never;
    if (params.fieldPath === "/outcome")
      return rows([
        ["attempt", 4],
        ["success", 2],
      ]) as never;
    if (params.fieldPath === "/durationMs")
      return rows([
        [0, 1],
        [500, 1],
      ]) as never;
    return rows([["signup", 2]]) as never;
  });
  const value = (label: string) =>
    Array.from(host.querySelectorAll("dt")).find(
      (el) => el.textContent === label,
    )?.nextElementSibling?.textContent;
  try {
    await act(async () => draw("form"));
    await act(flush);
    expect(value(labels.nativeAttempts)).toBe("3");
    expect(value(labels.allAttempts)).toBe("4");
    expect(value(labels.submitVisitors)).toBe("4");
    expect(value(labels.durationSamples)).toBe("2");
    expect(host.textContent).toContain("0 ms");
    expect(host.textContent).toContain(labels.funnelUnavailable);
    await act(async () => draw("clipboard"));
    await act(flush);
    expect(value(labels.nativeCopies)).toBe("8");
    expect(value(labels.appCopies)).toBe("4");
    expect(value(labels.confirmedCopies)).toBe("3");
    expect(host.textContent).toContain(labels.noCapturedValues);
    request.mockRejectedValue(new Error("fault"));
    await act(async () => {
      await client.invalidateQueries({
        queryKey: ["observation-report", "clipboard"],
      });
      await flush();
    });
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(
      labels.loadError,
    );
    expect(value(labels.nativeCopies)).toBeUndefined();
  } finally {
    await act(async () => root.unmount());
    client.clear();
    host.remove();
  }
});
