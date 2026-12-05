import { afterEach, describe, expect, it, vi } from "vitest";

import type * as aeModule from "@/lib/edge/performance-report/ae";
import {
  reportWindow,
  safeReportRoute,
} from "@/lib/edge/performance-report/ae";
import {
  DoReportCollector,
  emptyDoReport,
  safeDoDiagnostic,
} from "@/lib/edge/performance-report/do";
import {
  derivePerformanceInstanceId,
  safeBuildVersion,
} from "@/lib/edge/performance-report/identity";
import { performanceReportSchema } from "@/lib/edge/performance-report/protocol";
import {
  encodePerformanceReport,
  MAX_REPORT_BYTES,
  PERFORMANCE_REPORT_ENDPOINT,
  type PerformanceReportV1,
  runAutomaticIssueFeedback,
  sha256Report,
} from "@/lib/edge/performance-report/sender";
import type { ScheduledTaskContext } from "@/lib/edge/scheduled-tasks/runner";
import type { Env } from "@/lib/edge/types";

const mocks = vi.hoisted(() => ({ ae: vi.fn(), tasks: vi.fn() }));
vi.mock("../ae", async (importOriginal) => ({
  ...(await importOriginal<typeof aeModule>()),
  collectAePerformance: mocks.ae,
}));
vi.mock("../tasks", () => ({ collectScheduledTaskPerformance: mocks.tasks }));
vi.mock("@/lib/hono/app", () => ({
  apiApp: { routes: [{ path: "/api/private/sites/:siteId" }] },
}));
const noAe = {
  status: "unavailable",
  overview: [],
  routes: [],
  hotspots: [],
  errors: [],
  errorSamples: [],
  slowSamples: [],
  limited: [],
};
const taskData = {
  status: "ready",
  items: [
    {
      taskKey: "database_maintenance",
      status: "success",
      runs: 1,
      durationSum: 5,
      durationMax: 5,
    },
  ],
};
const now = Date.UTC(2026, 11, 3, 14, 30);
function fixture(
  rows: Array<{ value_json: string } | null> = [null, null, null],
  prior: {
    data_json: string;
    status: string;
    summary_json: string | null;
  } | null = null,
) {
  mocks.ae.mockResolvedValue(structuredClone(noAe));
  mocks.tasks.mockResolvedValue(structuredClone(taskData));
  let index = 0;
  const env = {
    DB: {
      prepare: vi.fn((sql: string) => ({
        bind: () => ({
          first: async () =>
            sql.includes("previous_audit") ||
            sql.includes("scheduled_task_run_logs")
              ? prior
              : rows[Math.min(index++, rows.length - 1)],
        }),
      })),
    },
    MAIN_SECRET: "a-local-secret-not-for-transfer",
  } as unknown as Env;
  const persistAudit = vi.fn(async () => ({ logId: "local-audit-id" }));
  const externalFetch = vi.fn(async () => new Response(null, { status: 201 }));
  const ctx = {
    env,
    scheduledTime: now,
    startedAt: now,
    runId: "local-run-id",
    invocationId: "local-invocation-id",
    logger: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
      persistAudit,
    },
    externalFetch,
  } as unknown as ScheduledTaskContext;
  return { ctx, persistAudit, externalFetch };
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});
describe("performance reporting sender", () => {
  it("derives a stable UUIDv8 and changes it only when the secret changes", async () => {
    const id = await derivePerformanceInstanceId("secret-one");
    expect(id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(await derivePerformanceInstanceId("secret-one")).toBe(id);
    expect(await derivePerformanceInstanceId("secret-two")).not.toBe(id);
    await expect(derivePerformanceInstanceId("")).rejects.toThrow();
  });
  it.each([
    { value_json: '{"enabled":false}' },
    { value_json: "broken" },
    { value_json: '{"enabled":"false"}' },
  ])("fails closed for disabled or invalid config", async (row) => {
    const { ctx, persistAudit, externalFetch } = fixture([row]);
    expect((await runAutomaticIssueFeedback(ctx)).status).toBe("skipped");
    expect(mocks.ae).not.toHaveBeenCalled();
    expect(mocks.tasks).not.toHaveBeenCalled();
    expect(persistAudit).not.toHaveBeenCalled();
    expect(externalFetch).not.toHaveBeenCalled();
  });
  it("reports by default without a receiver readiness binding", async () => {
    const { ctx, externalFetch, persistAudit } = fixture();
    expect(await runAutomaticIssueFeedback(ctx)).toMatchObject({
      status: "success",
      summary: { httpStatus: 201 },
    });
    expect(persistAudit).toHaveBeenCalledOnce();
    expect(externalFetch).toHaveBeenCalledOnce();
  });
  it.each([
    "DISABLE_AUTOMATIC_ISSUE_FEEDBACK",
    "DISABLE_PERFORMANCE_REPORTING",
    "INSIGHTFLARE_E2E",
  ] as const)("does not collect or deliver when %s is enabled", async (key) => {
    const { ctx, externalFetch, persistAudit } = fixture();
    ctx.env[key] = "1";
    expect(await runAutomaticIssueFeedback(ctx)).toMatchObject({
      status: "skipped",
      summary: { reason: "environment_disabled" },
    });
    expect(mocks.ae).not.toHaveBeenCalled();
    expect(persistAudit).not.toHaveBeenCalled();
    expect(externalFetch).not.toHaveBeenCalled();
  });
  it("audits the exact bytes before sending and works without AE", async () => {
    vi.stubEnv("VITE_COMMIT_SHA", "0123456789abcdef0123456789abcdef01234567");
    vi.stubEnv("VITE_APP_VERSION", "0.8.0");
    const { ctx, persistAudit, externalFetch } = fixture();
    const diagnostic = emptyDoReport("ready");
    diagnostic.coverage = { requested: 1, observed: 1, complete: 1, failed: 0 };
    diagnostic.engines.v2 = 1;
    diagnostic.metrics.cursorLag = { observed: 1, sum: 2, max: 2 };
    const result = await runAutomaticIssueFeedback(
      ctx,
      Promise.resolve(diagnostic),
    );
    expect(result.status).toBe("success");
    expect(persistAudit).toHaveBeenCalledOnce();
    expect(externalFetch).toHaveBeenCalledOnce();
    const audit = persistAudit.mock.calls[0] as unknown as [
      string,
      string,
      { body: string; bytes: number; sha256: string },
    ];
    const sent = externalFetch.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(persistAudit.mock.invocationCallOrder[0]).toBeLessThan(
      externalFetch.mock.invocationCallOrder[0]!,
    );
    expect(sent[0]).toBe(PERFORMANCE_REPORT_ENDPOINT);
    expect(sent[1].redirect).toBe("manual");
    expect(sent[1].body).toBe(audit[2].body);
    expect(audit[2].sha256).toBe(await sha256Report(audit[2].body));
    expect(JSON.parse(audit[2].body)).toMatchObject({
      reportDate: "2026-12-02",
      identity: { gitSha: "0123456789abcdef0123456789abcdef01234567" },
      overview: { status: "unavailable" },
      durableObjects: { status: "ready" },
    });
    for (const forbidden of [
      "a-local-secret-not-for-transfer",
      "local-run-id",
      "local-invocation-id",
      "local-audit-id",
    ])
      expect(audit[2].body).not.toContain(forbidden);
  });
  it("never sends when durable audit fails", async () => {
    const { ctx, persistAudit, externalFetch } = fixture();
    persistAudit.mockRejectedValueOnce(new Error("D1 failed"));
    await expect(runAutomaticIssueFeedback(ctx)).rejects.toThrow("D1 failed");
    expect(externalFetch).not.toHaveBeenCalled();
  });
  it("checks permission again after the audit", async () => {
    const { ctx, persistAudit, externalFetch } = fixture([
      null,
      { value_json: '{"enabled":false}' },
    ]);
    expect(await runAutomaticIssueFeedback(ctx)).toMatchObject({
      status: "skipped",
      summary: { reason: "disabled_before_delivery" },
    });
    expect(persistAudit).toHaveBeenCalledOnce();
    expect(externalFetch).not.toHaveBeenCalled();
  });
  it("reuses the same body for a bounded retry", async () => {
    const { ctx, externalFetch } = fixture();
    externalFetch.mockResolvedValueOnce(new Response(null, { status: 503 }));
    expect((await runAutomaticIssueFeedback(ctx)).status).toBe("success");
    expect(externalFetch).toHaveBeenCalledTimes(2);
    expect(
      (externalFetch.mock.calls[0] as unknown as [string, RequestInit])[1].body,
    ).toBe(
      (externalFetch.mock.calls[1] as unknown as [string, RequestInit])[1].body,
    );
  });

  it("supports legacy DAILY_SALT_SECRET without rotating the existing root identity", async () => {
    const { ctx, persistAudit, externalFetch } = fixture();
    delete ctx.env.MAIN_SECRET;
    ctx.env.DAILY_SALT_SECRET = "existing-legacy-secret";
    expect(await runAutomaticIssueFeedback(ctx)).toMatchObject({
      status: "success",
    });
    const audit = (
      persistAudit.mock.calls[0] as unknown as [
        string,
        string,
        { body: string },
      ]
    )[2];
    expect(JSON.parse(audit.body).identity.instanceId).toBe(
      await derivePerformanceInstanceId("existing-legacy-secret"),
    );
    expect(audit.body).not.toContain("existing-legacy-secret");
    expect(externalFetch).toHaveBeenCalledOnce();
  });
  it("skips missing identity, no diagnostic data, and denies delivery without an audit writer", async () => {
    const a = fixture();
    delete a.ctx.env.MAIN_SECRET;
    expect(await runAutomaticIssueFeedback(a.ctx)).toMatchObject({
      status: "skipped",
      summary: { reason: "missing_secret" },
    });
    const b = fixture();
    mocks.tasks.mockResolvedValueOnce({ status: "no_data", items: [] });
    expect(await runAutomaticIssueFeedback(b.ctx)).toMatchObject({
      status: "skipped",
      summary: { reason: "no_diagnostic_data" },
    });
    const c = fixture();
    delete c.ctx.logger.persistAudit;
    await expect(runAutomaticIssueFeedback(c.ctx)).rejects.toThrow(
      "performance_report_audit_unavailable",
    );
    expect(c.externalFetch).not.toHaveBeenCalled();
  });
  it.each([301, 302, 303, 307, 308, 400, 409, 429])(
    "does not retry permanent HTTP status %i",
    async (status) => {
      const { ctx, externalFetch } = fixture();
      externalFetch.mockResolvedValueOnce(new Response(null, { status }));
      await expect(runAutomaticIssueFeedback(ctx)).rejects.toThrow(
        "performance_report_delivery_failed",
      );
      expect(externalFetch).toHaveBeenCalledTimes(1);
    },
  );
  it("retries a lost network response and preserves partial status", async () => {
    const { ctx, externalFetch } = fixture();
    externalFetch.mockRejectedValueOnce(new Error("synthetic timeout"));
    mocks.ae.mockResolvedValueOnce({ ...noAe, status: "partial" });
    expect(await runAutomaticIssueFeedback(ctx)).toMatchObject({
      status: "partial",
      summary: { httpStatus: 201, attempts: 2 },
    });
    expect(ctx.logger.warn).toHaveBeenCalledWith(
      "report.delivery",
      "Automatic issue feedback network failure",
      expect.objectContaining({ attempt: 1, status: null }),
    );
    expect(externalFetch).toHaveBeenCalledTimes(2);
  });
  it("reuses the exact prior audited body, skips confirmed delivery and rejects a damaged audit", async () => {
    const a = fixture();
    const first = await runAutomaticIssueFeedback(a.ctx);
    const audit = (
      a.persistAudit.mock.calls[0] as unknown as [
        string,
        string,
        Record<string, unknown>,
      ]
    )[2];
    const prior = {
      data_json: JSON.stringify(audit),
      status: "failed",
      summary_json: "{}",
    };
    const b = fixture(undefined, prior);
    mocks.ae.mockClear();
    mocks.tasks.mockClear();
    b.externalFetch.mockResolvedValueOnce(new Response(null, { status: 200 }));
    expect(await runAutomaticIssueFeedback(b.ctx)).toMatchObject({
      status: "success",
      summary: { httpStatus: 200 },
    });
    expect(mocks.ae).not.toHaveBeenCalled();
    expect(mocks.tasks).not.toHaveBeenCalled();
    expect(
      (b.externalFetch.mock.calls[0] as unknown as [string, RequestInit])[1]
        .body,
    ).toBe(audit.body);
    const c = fixture(undefined, {
      ...prior,
      status: "success",
      summary_json: JSON.stringify(first.summary),
    });
    expect(await runAutomaticIssueFeedback(c.ctx)).toMatchObject({
      status: "skipped",
      summary: { reason: "already_reported" },
    });
    expect(c.externalFetch).not.toHaveBeenCalled();
    expect(c.persistAudit).not.toHaveBeenCalled();
    const d = fixture(undefined, {
      ...prior,
      data_json: JSON.stringify({ ...audit, sha256: "invalid" }),
    });
    await expect(runAutomaticIssueFeedback(d.ctx)).rejects.toThrow(
      "performance_report_previous_audit_invalid",
    );
    const invalidBody = JSON.stringify({
      ...JSON.parse(String(audit.body)),
      reportDate: "2000-01-01",
    });
    const e = fixture(undefined, {
      ...prior,
      data_json: JSON.stringify({
        ...audit,
        body: invalidBody,
        bytes: new TextEncoder().encode(invalidBody).length,
        sha256: await sha256Report(invalidBody),
      }),
    });
    await expect(runAutomaticIssueFeedback(e.ctx)).rejects.toThrow(
      "performance_report_previous_audit_invalid",
    );
    expect(e.externalFetch).not.toHaveBeenCalled();
  });
  it("tracks successful and failed DO samples and stops accepting samples after completion", async () => {
    const collector = new DoReportCollector(now);
    collector.select(["a", "b", "c"]);
    collector.observe({
      engine: "v1",
      complete: true,
      metrics: { cursorLag: 1 },
    });
    collector.observe({
      engine: "v2",
      complete: false,
      metrics: { cursorLag: 5 },
    });
    collector.observe(null);
    expect(collector.active).toBe(false);
    collector.observe({
      engine: "v2",
      complete: true,
      metrics: { cursorLag: 999 },
    });
    expect(collector.select(["d"])).toEqual({ selected: [], rest: ["d"] });
    expect(await collector.result()).toMatchObject({
      status: "partial",
      coverage: { requested: 3, observed: 2, complete: 1, failed: 1 },
      engines: { v1: 1, v2: 1 },
      metrics: { cursorLag: { observed: 2, sum: 6, max: 5 } },
    });
    const failed = new DoReportCollector(now);
    failed.fail();
    expect(await failed.result()).toMatchObject({ status: "failed" });
    const empty = new DoReportCollector(now);
    empty.select([]);
    empty.finish();
    expect(await empty.result()).toMatchObject({ status: "no_data" });
  });
  it("rejects unexpected report fields before sending", async () => {
    const { ctx, externalFetch, persistAudit } = fixture();
    mocks.tasks.mockResolvedValueOnce({
      ...taskData,
      siteDomain: "private.example",
    });
    await expect(runAutomaticIssueFeedback(ctx)).rejects.toThrow(
      "performance_report_validation_failed",
    );
    expect(persistAudit).not.toHaveBeenCalled();
    expect(externalFetch).not.toHaveBeenCalled();
  });
  it("uses a prior complete UTC date and rejects user-controlled route or version strings", () => {
    expect(reportWindow(now)).toEqual({
      from: Date.UTC(2026, 11, 2),
      to: Date.UTC(2026, 11, 3),
      reportDate: "2026-12-02",
    });
    expect(
      safeReportRoute(
        "api:/api/private/sites/private.example",
        new Set(["api:/api/private/sites/:siteId"]),
      ),
    ).toBe("api.other");
    expect(
      safeReportRoute(
        "api:/api/private/sites/:siteId",
        new Set(["api:/api/private/sites/:siteId"]),
      ),
    ).toBe("api:/api/private/sites/:siteId");
    expect(safeBuildVersion("0.8.0+private.example")).toBe("unknown");
  });
  it("limits DO selection and projects only safe numeric diagnostics", async () => {
    const collector = new DoReportCollector(now);
    const selection = collector.select(
      Array.from({ length: 25 }, (_, i) => "private-site-" + i),
    );
    expect(selection.selected).toHaveLength(20);
    expect(selection.rest).toHaveLength(5);
    expect(
      safeDoDiagnostic({
        engine: "v2",
        complete: false,
        metrics: {
          cursorLag: 3,
          secret: "private.example",
          hotVisits: Infinity,
          dirtyVisits: -1,
        },
      }),
    ).toEqual({ engine: "v2", complete: false, metrics: { cursorLag: 3 } });
    collector.observe({
      engine: "v2",
      complete: true,
      siteDomain: "private.example",
      metrics: { cursorLag: 3, siteId: "private-site" },
    });
    collector.finish();
    const report = await collector.result();
    expect(report).toMatchObject({
      status: "partial",
      coverage: { requested: 20, observed: 1, complete: 1 },
      metrics: { cursorLag: { observed: 1, sum: 3, max: 3 } },
    });
    expect(JSON.stringify(report)).not.toContain("private");
  });
  it("ends diagnostic collection at its deadline even with outstanding samples", async () => {
    vi.useFakeTimers();
    try {
      const collector = new DoReportCollector(now);
      collector.select(["a", "b"]);
      collector.observe({
        engine: "v2",
        complete: true,
        metrics: { cursorLag: 2 },
      });
      const result = collector.result();
      await vi.advanceTimersByTimeAsync(8000);
      expect(await result).toMatchObject({
        status: "partial",
        coverage: { requested: 2, observed: 1 },
      });
      expect(collector.active).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
  it("rejects arbitrary strings inside protocol and caps the JSON body without truncating text", () => {
    const report: PerformanceReportV1 = {
      schemaVersion: 1,
      reportDate: "2026-12-02",
      identity: {
        instanceId: "00000000-0000-8000-8000-000000000000",
        version: "0.8.0",
        gitSha: null,
      },
      overview: { status: "no_data", builds: [] },
      routes: { status: "no_data", items: [] },
      diagnostics: {
        status: "no_data",
        hotspots: [],
        errors: [],
        errorSamples: [],
        slowSamples: [],
        limited: [],
      },
      durableObjects: emptyDoReport(),
      scheduledTasks: { status: "no_data", items: [] },
      truncated: false,
    };
    expect(performanceReportSchema(new Set()).safeParse(report).success).toBe(
      true,
    );
    expect(
      performanceReportSchema(new Set()).safeParse({
        ...report,
        identity: { ...report.identity, mainSecret: "private" },
      }).success,
    ).toBe(false);
    const oversized = structuredClone(report);
    oversized.identity.version = "x".repeat(MAX_REPORT_BYTES);
    expect(() => encodePerformanceReport(oversized)).toThrow(
      "performance_report_size_exceeded",
    );
    report.diagnostics.slowSamples.push({ huge: "x".repeat(MAX_REPORT_BYTES) });
    const body = encodePerformanceReport(report);
    expect(body.length).toBeLessThan(MAX_REPORT_BYTES);
    expect(JSON.parse(body)).toMatchObject({
      truncated: true,
      diagnostics: { slowSamples: [] },
    });
  });
});
