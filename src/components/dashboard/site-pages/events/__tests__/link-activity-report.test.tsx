import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";

import { LinkActivityReport } from "@/components/dashboard/site-pages/events/link-activity-report";
import { fetchEventTypeDetail } from "@/lib/dashboard/client/data/events";
import { fetchPrivateJson } from "@/lib/dashboard/client/request";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import { EMPTY_FILTER_DOCUMENT } from "@/lib/edge/analytics/contract";
import { getMessages } from "@/lib/i18n/messages";
vi.mock("@/lib/dashboard/client/request", () => ({
  fetchPrivateJson: vi.fn(),
}));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const window: TimeWindow = {
  preset: "today",
  from: 1,
  to: 20000,
  interval: "hour",
  timeZone: "UTC",
};
const labels = getMessages("en").events.linkActivity;
it("does not reinterpret identical ordinary event names as link report system keys", async () => {
  const request = vi.mocked(fetchPrivateJson);
  request.mockClear();
  request.mockResolvedValue({ ok: true, summary: { events: 1 } } as never);
  await fetchEventTypeDetail("site", window, "system:#share");
  const params = request.mock.calls[0][1] as Record<string, string>;
  expect(params).toMatchObject({ eventName: "system:#share" });
  expect(params).not.toHaveProperty("eventKey");
  request.mockClear();
});
it("queries exact private link identities one pane at a time and displays counts without conversion claims", async () => {
  const request = vi.mocked(fetchPrivateJson);
  request.mockClear();
  const props = (xs: [string, number][]) => ({
    ok: true,
    data: {
      items: xs.map(([value, events]) => ({ value, events })),
      pagination: {
        limit: 16,
        returned: xs.length,
        hasMore: false,
        nextCursor: null,
      },
    },
  });
  request.mockImplementation(async (path, params) => {
    const p = params as Record<string, string>;
    expect(p).not.toHaveProperty("eventName");
    expect(p).toMatchObject({
      siteId: "site",
      from: 1,
      to: 20000,
      timeZone: "UTC",
    });
    if (path.endsWith("event-type-detail"))
      return { ok: true, summary: { events: 4 } } as never;
    if (p.fieldPath === "/host") return props([["a.example.test", 1]]) as never;
    if (p.fieldPath === "/path") return props([["/docs", 1]]) as never;
    if (p.fieldPath === "/target")
      return props([
        ["same_tab", 3],
        ["new_tab", 1],
      ]) as never;
    if (p.fieldPath === "/action")
      return props([
        ["intent", 3],
        ["completed", 1],
      ]) as never;
    return props([["native", 4]]) as never;
  });
  const node = document.createElement("div");
  document.body.appendChild(node);
  const root = createRoot(node);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const draw = (siteId: string) =>
    root.render(
      <QueryClientProvider client={client}>
        <LinkActivityReport
          {...{ siteId, window, labels }}
          initialKind="internal"
          filters={EMPTY_FILTER_DOCUMENT}
          locale="en"
        />
      </QueryClientProvider>,
    );
  const flush = () => new Promise<void>((r) => setTimeout(r, 30));
  try {
    await act(async () => draw("site"));
    await act(flush);
    await act(flush);
    expect(node.textContent).toContain("/docs");
    expect(node.textContent).toContain("Same tab");
    expect(node.querySelector("select")).not.toBeNull();
    expect(
      request.mock.calls.every(
        ([, p]) =>
          (p as Record<string, string>).eventKey === "system:#internal_click",
      ),
    ).toBe(true);
    const select = node.querySelector("select")!;
    await act(async () => {
      select.value = "a.example.test";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(flush);
    expect((select as HTMLSelectElement).value).toBe("a.example.test");
    const callsBefore = request.mock.calls.length;
    const share = Array.from(node.querySelectorAll("button")).find(
      (b) => b.textContent === labels.tabs.share,
    )!;
    await act(async () => share.click());
    await act(flush);
    expect(
      request.mock.calls
        .slice(callsBefore)
        .every(
          ([, p]) => (p as Record<string, string>).eventKey === "system:#share",
        ),
    ).toBe(true);
    expect(node.textContent).toContain("App-reported completion");
    expect(node.textContent).not.toMatch(/25%/);
    request.mockClear();
    await act(async () => draw("public:site"));
    await act(flush);
    expect(node.textContent).toBe("");
    expect(request).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    node.remove();
    client.clear();
  }
});
