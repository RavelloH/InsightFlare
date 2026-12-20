import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";

import { SiteSearchReport } from "@/components/dashboard/site-pages/events/site-search-report";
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
const labels = getMessages("en").events.siteSearchReport;

it("uses the exact selector, preserves failing queries and keeps unknown distinct from zero", async () => {
  const mock = vi.mocked(fetchPrivateJson);
  const report = {
    searches: 3,
    results: 0,
    noResults: 0,
    unknown: 3,
    noResultRate: null,
    aliases: [{ key: "approved_alias", searches: 1 }],
  };
  mock.mockResolvedValueOnce({ ok: true, siteSearchReport: report });
  const d = await fetchEventTypeDetail("site1", window, "system:#site_search");
  expect(mock.mock.calls[0]?.[1]).toEqual(
    expect.objectContaining({ eventKey: "system:#site_search" }),
  );
  expect(mock.mock.calls[0]?.[1]).not.toHaveProperty("eventName");
  const row = renderToStaticMarkup(
    <SiteSearchReport
      report={d.siteSearchReport}
      locale="en"
      labels={labels}
      loading={false}
    />,
  );
  expect(row).toContain("No confirmed results");
  expect(row).toContain("approved_alias");
  expect(row).not.toContain("0%");
  const zero = renderToStaticMarkup(
    <SiteSearchReport
      report={{ ...report, results: 1, noResultRate: 0 }}
      locale="en"
      labels={labels}
      loading={false}
    />,
  );
  expect(zero).toContain("0%");
  const none = renderToStaticMarkup(
    <SiteSearchReport
      report={undefined}
      locale="en"
      labels={labels}
      loading={false}
    />,
  );
  expect(none).toContain(labels.unavailable);
  expect(none).not.toContain("0%");
  mock.mockRejectedValueOnce(new Error("fixture unavailable"));
  await expect(
    fetchEventTypeDetail("site1", window, "system:#site_search"),
  ).rejects.toThrow("fixture unavailable");
  mock.mockResolvedValueOnce({ ok: true });
  await fetchEventTypeDetail("site1", window, "system:legacy_name");
  expect(mock.mock.calls[2]?.[1]).toMatchObject({
    eventName: "system:legacy_name",
  });
});
