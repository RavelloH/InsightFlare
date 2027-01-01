import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { readGuidedFields } from "@/lib/custom-dashboards/client/custom-analyses";
import { DEMO_CANVAS_EVENT_SITE_ID } from "@/lib/demo/realtime/canvas-events";
import { executeDemoBrowserQuery } from "@/lib/demo/runtime/browser-query";

let refused = "";
beforeEach(async () => {
  vi.stubEnv("VITE_DEMO_MODE", "1");
  refused = "";
  // The query Worker's own code, without a Worker.
  vi.spyOn(
    await import("@/lib/demo/transport/client"),
    "fetchDemoBrowserJson",
  ).mockImplementation(async (path, _signal, init) => {
    if (refused && path.includes(refused)) throw new Error("refused");
    const { payload } = await executeDemoBrowserQuery(
      path,
      init?.method,
      init?.body,
    );
    return payload as never;
  });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const to = Date.parse("2026-12-20T00:00:00Z");
const read = (eventKey: string) =>
  readGuidedFields(
    DEMO_CANVAS_EVENT_SITE_ID,
    eventKey,
    {
      from: to - 7 * 86_400_000,
      to,
      interval: "day",
      preset: "custom",
      timeZone: "UTC",
    },
    new AbortController().signal,
  );

it("answers the generator from the demo's own records", async () => {
  const { fields, context, open } = await read("custom:coupon_apply");
  expect(open).toBe(false);
  expect(fields.length).toBeGreaterThan(1);
  expect(fields.some(({ values }) => values.length > 1)).toBe(true);
  for (const { events, values, moreValues } of fields)
    if (values.length && !moreValues)
      expect(values.reduce((sum, value) => sum + value.events, 0)).toBe(events);
  expect(["all", "some", "none"]).toContain(context.visitors);
  refused = "/preview";
  await expect(read("custom:coupon_apply")).rejects.toThrow("refused");
});
