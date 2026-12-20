import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";

import { WebMcpReport } from "@/components/dashboard/site-pages/events/webmcp-call-report";
import { fetchEventTypeDetail } from "@/lib/dashboard/client/data/events";
import { fetchPrivateJson } from "@/lib/dashboard/client/request";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import { getMessages } from "@/lib/i18n/messages";

vi.mock("@/lib/dashboard/client/request", () => ({
  fetchPrivateJson: vi.fn(),
}));

const window: TimeWindow = {
  preset: "today",
  from: Date.UTC(2026, 11, 20),
  to: Date.UTC(2026, 11, 21),
  interval: "day",
  timeZone: "UTC",
};
it("uses the typed selector for only the registered system event and reports missing latency without substituting zero", async () => {
  const mock = vi.mocked(fetchPrivateJson);
  const report = {
    calls: 1,
    outcomes: { success: 0, failure: 0, cancelled: 1, unknown: 0 },
    failureRate: null,
    durationSamples: 0,
    p50Ms: null,
    p95Ms: null,
    tools: [{ key: "docs", calls: 1 }],
  };
  mock.mockResolvedValueOnce({ ok: true, webMcpReport: report });
  const data = await fetchEventTypeDetail(
    "site1",
    window,
    "system:#webmcp_call",
  );
  expect(mock.mock.calls[0]?.[1]).toMatchObject({
    eventKey: "system:#webmcp_call",
  });
  expect(mock.mock.calls[0]?.[1]).not.toHaveProperty("eventName");
  const html = renderToStaticMarkup(
    <WebMcpReport
      report={data.webMcpReport}
      labels={getMessages("en").events.webMcpReport}
      locale="en"
      loading={false}
    />,
  );
  expect(html).toContain("docs");
  expect(html).toContain("Unavailable");
  expect(html).not.toContain("0 ms");
  mock.mockResolvedValueOnce({ ok: true });
  await fetchEventTypeDetail("site1", window, "system:legacy_name");
  expect(mock.mock.calls[1]?.[1]).toMatchObject({
    eventName: "system:legacy_name",
  });
});
