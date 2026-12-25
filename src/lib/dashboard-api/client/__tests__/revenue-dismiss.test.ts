import { afterEach, describe, expect, it, vi } from "vitest";

import type { TimeWindow } from "@/lib/dashboard/query-state";
import type { FilterDocument } from "@/lib/filter-contract";

const request = vi.hoisted(() => ({ read: vi.fn(), mutate: vi.fn() }));
vi.mock("@/lib/dashboard/client/request", () => ({
  fetchPrivateJson: request.read,
  fetchPrivateJsonMutate: request.mutate,
}));

const window = {
  from: 0,
  to: 1,
  interval: "day",
  timeZone: "UTC",
} as TimeWindow;
const filters: FilterDocument = { version: 1, root: null };
const report = {
  diagnostics: { conflictingReports: 1, issues: [{ conflictId: 1 }] },
};

describe("ignoring a rejected report in the demo", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("drops it from later reports of that site only", async () => {
    vi.stubEnv("VITE_DEMO_MODE", "1");
    request.read.mockResolvedValue({ data: report });
    const { dismissRevenueConflict, fetchRevenueReport } =
      await import("@/lib/dashboard/client/data/revenue");
    const read = (site: string) =>
      fetchRevenueReport(site, window, filters, null);

    await dismissRevenueConflict("one", 1);

    expect((await read("one")).diagnostics).toEqual({
      conflictingReports: 0,
      issues: [],
    });
    expect((await read("two")).diagnostics).toEqual(report.diagnostics);
  });
});
