import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";

import { FileDownloadReport } from "@/components/dashboard/site-pages/events/file-download-report";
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
const report = {
  fileKeys: [{ value: "manual", intents: 5 }],
  extensions: [{ value: "pdf", intents: 5 }],
  localPaths: [{ value: "/docs/manual.pdf", intents: 4 }],
  externalHosts: [{ value: "downloads.example.test", intents: 1 }],
  referrers: [],
  withoutReferrer: 5,
};
const labels = getMessages("en").events.fileDownloads;

it("requests the registered typed identity and renders intent counts without inferring missing referrers", async () => {
  const request = vi.mocked(fetchPrivateJson);
  request.mockResolvedValueOnce({ ok: true, fileDownloadReport: report });
  const result = await fetchEventTypeDetail(
    "site1",
    window,
    "system:#file_download",
  );
  expect(request).toHaveBeenCalledWith(
    "/api/private/event-type-detail",
    expect.objectContaining({
      siteId: "site1",
      eventKey: "system:#file_download",
      includeContext: "false",
      includeBreakdowns: "false",
    }),
  );
  expect(request.mock.calls[0]?.[1]).not.toHaveProperty("eventName");
  expect(result.fileDownloadReport).toEqual(report);
  const html = renderToStaticMarkup(
    <FileDownloadReport
      report={result.fileDownloadReport}
      labels={labels}
      locale="en"
      loading={false}
    />,
  );
  expect(html).toContain("Download intents: 5");
  expect(html).toContain("downloads.example.test");
  expect(html).toContain("/docs/manual.pdf");
  expect(html).toContain("Intents without a recorded referring domain");
  expect(html).toContain("No values recorded in this period.");
  expect(html).toContain("does not attribute conversions");
  expect(html).not.toContain("Direct traffic");
  request.mockResolvedValueOnce({ ok: true });
  await fetchEventTypeDetail("site1", window, "#file_download");
  expect(request).toHaveBeenLastCalledWith(
    "/api/private/event-type-detail",
    expect.objectContaining({ eventName: "#file_download" }),
  );
});

it("does not convert a failed request into zero intents or an empty ranking", async () => {
  vi.mocked(fetchPrivateJson).mockRejectedValueOnce(new Error("Unavailable"));
  await expect(
    fetchEventTypeDetail("site1", window, "system:#file_download"),
  ).rejects.toThrow("Unavailable");
  const html = renderToStaticMarkup(
    <FileDownloadReport
      report={undefined}
      labels={labels}
      locale="en"
      loading={false}
    />,
  );
  expect(html).toContain(labels.unavailable);
  expect(html).not.toContain(labels.noValues);
});
