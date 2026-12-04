import { describe, expect, it, vi } from "vitest";

import { sweepIngestAlarms } from "@/lib/edge/ingest/alarm-sweep";
import type { InvocationLogger } from "@/lib/edge/observability/logger";
import { DoReportCollector } from "@/lib/edge/performance-report/do";
import type { Env } from "@/lib/edge/types";

function logger(): InvocationLogger {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  } as unknown as InvocationLogger;
}

function createEnv(
  siteIds: string[],
  responses: Response[] = siteIds.map(
    () => new Response(null, { status: 200 }),
  ),
) {
  let responseIndex = 0;
  const fetch = vi.fn(async () => responses[responseIndex++]);
  const get = vi.fn(() => ({ fetch }));
  const env = {
    DB: {
      prepare: vi.fn(() => ({
        all: vi.fn(async () => ({
          results: siteIds.map((id) => ({ id })),
        })),
      })),
    },
    INGEST_DO: {
      idFromName: vi.fn((siteId: string) => siteId),
      get,
    },
  } as unknown as Env;
  return { env, fetch, get };
}

describe("sweepIngestAlarms", () => {
  it("reconciles every site without forcing a flush", async () => {
    const { env, fetch, get } = createEnv(["site-a", "site-b"]);

    await sweepIngestAlarms(env, logger());

    expect(get).toHaveBeenCalledTimes(2);
    expect(fetch).toHaveBeenNthCalledWith(
      1,
      "https://ingest.internal/reconcile",
      {
        method: "POST",
      },
    );
    expect(fetch).toHaveBeenNthCalledWith(
      2,
      "https://ingest.internal/reconcile",
      {
        method: "POST",
      },
    );
  });

  it("reuses reconcile requests for a bounded diagnostic collection", async () => {
    const { env, fetch } = createEnv(
      ["site-a", "site-b"],
      [
        Response.json({
          ok: true,
          diagnostic: {
            engine: "v2",
            complete: true,
            metrics: { cursorLag: 2 },
          },
        }),
        Response.json({
          ok: true,
          diagnostic: {
            engine: "v2",
            complete: true,
            metrics: { cursorLag: 5 },
          },
        }),
      ],
    );
    const collector = new DoReportCollector(Date.UTC(2026, 11, 3));
    await sweepIngestAlarms(env, logger(), collector);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch).toHaveBeenCalledWith(
      "https://ingest.internal/reconcile?diagnostic=summary",
      { method: "POST" },
    );
    expect(await collector.result()).toMatchObject({
      status: "ready",
      metrics: { cursorLag: { observed: 2, sum: 7, max: 5 } },
    });
  });
  it("retains successful diagnostics when a sampled response is malformed or a reconcile fails", async () => {
    const { env, fetch } = createEnv(
      ["a", "b", "c"],
      [
        Response.json({
          diagnostic: {
            engine: "v2",
            complete: true,
            metrics: { cursorLag: 4 },
          },
        }),
        new Response("not-json"),
        new Response(null, { status: 503 }),
      ],
    );
    const collector = new DoReportCollector(Date.UTC(2026, 11, 3));
    await sweepIngestAlarms(env, logger(), Promise.resolve(collector));
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(await collector.result()).toMatchObject({
      status: "partial",
      coverage: { requested: 3, observed: 1, failed: 2, complete: 1 },
      metrics: { cursorLag: { observed: 1, sum: 4, max: 4 } },
    });
  });
  it("marks the diagnostic unavailable on site enumeration failure without contacting DOs", async () => {
    const { env, fetch } = createEnv(["a"]);
    vi.mocked(env.DB.prepare).mockImplementationOnce(() => {
      throw new Error("synthetic database failure");
    });
    const collector = new DoReportCollector(Date.UTC(2026, 11, 3));
    const log = logger();
    await sweepIngestAlarms(env, log, Promise.resolve(collector));
    expect(log.error).toHaveBeenCalledWith(
      "scheduled.ingest_alarm_sweep_failed",
      expect.any(Object),
    );
    expect(fetch).not.toHaveBeenCalled();
    expect(await collector.result()).toMatchObject({ status: "failed" });
  });
  it("continues the sweep when one site cannot be reconciled", async () => {
    const { env, fetch } = createEnv(
      ["site-a", "site-b"],
      [
        new Response(null, { status: 500 }),
        new Response(null, { status: 200 }),
      ],
    );
    const observability = logger();

    await sweepIngestAlarms(env, observability);

    expect(fetch).toHaveBeenCalledTimes(2);
    expect(observability.warn).toHaveBeenCalledWith(
      "scheduled.ingest_alarm_sweep_site_failed",
      expect.objectContaining({ siteId: "site-a" }),
    );
  });
});
