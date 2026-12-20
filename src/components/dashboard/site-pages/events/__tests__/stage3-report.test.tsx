import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";

import { Stage3Report } from "@/components/dashboard/site-pages/events/stage3-report";
import { fetchPrivateJson } from "@/lib/dashboard/client/request";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import {
  STAGE3_REPORT_KEYS,
  stage3ReportKind,
} from "@/lib/dashboard/stage3-report-keys";
import { analyticsFilterRegistry, parseFilterDsl } from "@/lib/filter-contract";
import { getMessages } from "@/lib/i18n/messages";
vi.mock("@/lib/dashboard/client/request", () => ({
  fetchPrivateJson: vi.fn(),
}));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
it("keeps typed selectors, units, unknowns and privacy in all four private panels", async () => {
  const host = document.createElement("div"),
    root = createRoot(host);
  document.body.appendChild(host);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const labels = getMessages("en").events.stage3Reports;
  const filters = parseFilterDsl(
    'event.payload("/previous") exists',
    analyticsFilterRegistry,
  );
  const window: TimeWindow = {
    preset: "today",
    from: 5000,
    to: 20000,
    interval: "hour",
    timeZone: "UTC",
  };
  const draw = (kind: keyof typeof STAGE3_REPORT_KEYS, siteId = "test") =>
    root.render(
      <QueryClientProvider client={client}>
        <Stage3Report
          {...{ kind, siteId, window, filters, labels }}
          locale="en"
        />
      </QueryClientProvider>,
    );
  const request = vi.mocked(fetchPrivateJson);
  const wait = () => act(() => new Promise<void>((r) => setTimeout(r, 25)));
  expect(stage3ReportKind("custom:#print")).toBeUndefined();
  request.mockImplementation(async (path, raw) => {
    const p = raw as Record<string, string>;
    expect(path).toContain("/api/private/");
    expect(p).not.toHaveProperty("eventName");
    expect(Object.values(STAGE3_REPORT_KEYS).flat()).toContain(p.eventKey);
    expect(p).toMatchObject({ from: 5000, to: 20000, timeZone: "UTC" });
    expect(
      Object.keys(p).some(
        (k) => k === "filter" || k.startsWith("filter[") || k === "filters",
      ),
    ).toBe(true);
    expect(JSON.stringify(p)).not.toMatch(
      /password|ipAddress|url|deviceId|fileName/,
    );
    if (p.siteId === "broken") throw Error("unavailable");
    const fixture: Record<string, unknown[]> = {
      "/outcome": ["accepted"],
      "/source": ["app_confirmed"],
      "/saveData": [false],
      "/offlineDurationMs": [0],
      "/action": ["dialog_closed"],
      "/count": [100],
      "/inputKey": ["resume", "name@example.com"],
      "/category": ["unknown"],
      "/sizeBucket": [],
    };
    const items = (fixture[p.fieldPath] ?? []).map((value) => ({
      value,
      events: 1,
    }));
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
    await act(async () => draw("pwa"));
    await wait();
    expect(host.textContent).toContain(labels.pwa.title);
    expect(host.textContent).toContain(labels.pwa.note);
    for (const label of labels.pwa.fields)
      expect(host.textContent).toContain(label);
    expect(host.textContent).toContain(labels.values.app_confirmed);
    expect(host.textContent).toContain(labels.values.accepted);
    await act(async () => draw("print"));
    await wait();
    expect(host.textContent).toContain(labels.values.dialog_closed);
    expect(host.textContent).toContain(labels.print.title);
    expect(host.textContent).toContain(labels.print.note);
    for (const label of labels.print.fields)
      expect(host.textContent).toContain(label);
    await act(async () => draw("network"));
    await wait();
    expect(host.textContent).toContain(labels.network.title);
    expect(host.textContent).toContain(labels.network.note);
    for (const label of labels.network.fields)
      expect(host.textContent).toContain(label);
    expect(host.textContent).toContain("0 ms");
    expect(host.textContent).toContain(labels.values["false"]);
    await act(async () => draw("files"));
    await wait();
    expect(host.textContent).toContain(labels.files.title);
    expect(host.textContent).toContain(labels.files.note);
    for (const label of labels.files.fields)
      expect(host.textContent).toContain(label);
    expect(host.textContent).toContain("100");
    expect(host.textContent).toContain("resume");
    expect(host.textContent).not.toContain("name@example.com");
    expect(host.textContent).toContain(labels.noValues);
    await act(async () => draw("print", "broken"));
    await wait();
    expect(host.textContent).toContain(labels.unavailable);
    const sent = request.mock.calls.length;
    await act(async () => draw("files", "public:synthetic"));
    await wait();
    expect(request.mock.calls).toHaveLength(sent);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    client.clear();
  }
});
