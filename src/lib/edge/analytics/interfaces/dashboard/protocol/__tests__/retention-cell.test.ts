import { describe, expect, it } from "vitest";

import { handleVisitorsContract } from "@/lib/edge/analytics/interfaces/dashboard/protocol/journeys";
import type { Env } from "@/lib/edge/types";

const CELL = {
  analysisType: "retention",
  granularity: "day",
  retentionCohort: "0",
  retentionPeriod: "1",
  analysisOutcome: "returned",
};

const status = async (change: Record<string, string>) => {
  const url = new URL("https://example.test/visitors?from=0&to=86400000");
  for (const [name, value] of Object.entries({ ...CELL, ...change }))
    url.searchParams.set(name, value);
  return (await handleVisitorsContract({} as Env, "site-1", url)).status;
};

describe("the retention cell of a visitor list", () => {
  it("refuses a cell that no report could have shown", async () => {
    for (const change of [
      { granularity: "year" },
      { analysisOutcome: "converted" },
      { retentionCohort: "first" },
      { retentionPeriod: "" },
      { retentionPeriod: "-1" },
      { startEvent: "signup" },
      { returnEvent: "signup" },
    ] as Record<string, string>[])
      await expect(status(change)).resolves.toBe(400);
  });
});
