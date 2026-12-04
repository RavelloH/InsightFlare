import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it, vi } from "vitest";

import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import { DoReportCollector } from "@/lib/edge/performance-report/do";
import { derivePerformanceInstanceId } from "@/lib/edge/performance-report/identity";
import {
  PERFORMANCE_REPORT_ENDPOINT,
  runPerformanceReport,
  sha256Report,
} from "@/lib/edge/performance-report/sender";
import { runScheduledTask } from "@/lib/edge/scheduled-tasks/runner";
import type { Env } from "@/lib/edge/types";

const dims = {
  source: "worker",
  trigger: "request",
  routeKey: "api:/api/private/admin/sites",
  appVersion: "0.8.0+0123456789ab",
};
const metric = {
  retainedSamples: 20,
  estimatedInvocations: 40,
  maxSampleInterval: 2,
  handlerWeight: 40,
  p50: 12,
  p95: 40,
  p99: 50,
  invocationWallMs: 600,
  workerD1Statements: 80,
  doFetchCalls: 40,
  writeApplicable: 40,
  writeComplete: 40,
  writePartial: 0,
  writeObserved: 40,
  d1Failures: 0,
  d1Retries: 0,
  failureWeight: 2,
  ...Object.fromEntries(
    [
      "d1RowsRead",
      "d1SqlEngineMs",
      "d1ApiWallMs",
      "doFetchWallMs",
      "doSqlRowsRead",
    ].flatMap((key) => [
      [key + "Applicable", 40],
      [key + "Complete", 40],
      [key + "Partial", 0],
      [key + "Observed", 100],
    ]),
  ),
};
const diagId = "00000000-0000-4000-8000-000000000000";
const rawError = {
  category: "database",
  code: "d1_operation_failed",
  operation: "d1.all",
  name: "Error",
  message: "Missing database column",
  messageRedacted: true,
  stack: [
    { file: "worker.js", line: 12, column: 3 },
    { file: "/private/secret-path.ts", line: 1, column: 1 },
  ],
  causes: ["private.example"],
  context: { queryId: "private@example.com" },
  fingerprint: "badbeef0",
  count: 1,
  siteDomain: "private.example",
};
const sample = {
  ...dims,
  timestampSeconds: Math.floor(Date.now() / 1000) - 86400,
  flags: 3,
  resultClass: "failure",
  category: "database",
  code: "d1_operation_failed",
  operation: "d1.all",
  dominantPhase: "d1.all",
  sampleInterval: 2,
  invocationWallMs: 400,
  handlerWallMs: 350,
  httpStatus: 500,
  details: JSON.stringify({
    v: 2,
    errorDiagnostics: {
      version: 1,
      diagnosticId: diagId,
      errors: [rawError],
      dropped: 0,
    },
    phases: [
      { id: "d1.all", count: 1, wallMs: 300 },
      { id: "private.example", count: 1, wallMs: 1 },
    ],
    queries: [],
    unknown: "private@example.com",
  }),
};

const origin = process.env.PULSE_LOCAL_TEST_ORIGIN;
const adminToken = process.env.PULSE_LOCAL_TEST_TOKEN;
const suite = origin && adminToken ? describe : describe.skip;
suite("local Pulse receiver integration", () => {
  it("runs the real sender and audit runner against a local Workerd receiver", async () => {
    if (!origin || !adminToken || !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin))
      throw new Error("Only local loopback is allowed");
    const db = new DatabaseSync(":memory:");
    const realFetch = globalThis.fetch.bind(globalThis);
    const now = Date.now(),
      to = Math.floor(now / 86400000) * 86400000,
      date = new Date(to - 86400000).toISOString().slice(0, 10);
    const secret = "synthetic-local-pulse-integration-secret";
    const env = {
      DB: createSqliteD1Database(db),
      MAIN_SECRET: secret,
      INSIGHTFLARE_PERFORMANCE_REPORTING_RECEIVER_READY: "1",
    } as unknown as Env;
    const instance = await derivePerformanceInstanceId(secret);
    const definition = {
      key: "performance_report",
      name: "Performance reporting",
      triggerType: "cron" as const,
      scopeType: "system",
    };
    const deliveries: Array<{ body: string; status: number }> = [];
    let aeQueries = 0;
    try {
      db.exec(readFileSync("docs/schema.sql", "utf8"));
      db.prepare(
        "INSERT INTO scheduled_task_runs(id,invocation_id,task_key,task_name,trigger_type,status,started_at_ms,duration_ms,expires_at) VALUES(?,?,?,?,?,?,?,?,?)",
      ).run(
        "local-fixture",
        "local-invocation",
        "database_maintenance",
        "Database maintenance",
        "cron",
        "success",
        to - 3600000,
        42,
        Math.floor(now / 1000) + 86400,
      );
      vi.stubEnv("VITE_APP_VERSION", "0.8.0");
      vi.stubEnv("VITE_COMMIT_SHA", "0123456789abcdef0123456789abcdef01234567");
      vi.stubGlobal(
        "fetch",
        async (input: RequestInfo | URL, init?: RequestInit) => {
          if (
            String(input) ===
            "https://api.cloudflare.com/client/v4/accounts/" +
              "a".repeat(32) +
              "/analytics_engine/sql"
          ) {
            const sql = String(init?.body);
            aeQueries++;
            let rows: Record<string, unknown>[] = [];
            if (
              sql.includes("AS invocationWallMs") &&
              sql.includes("GROUP BY blob10")
            )
              rows = [{ ...metric, appVersion: dims.appVersion }];
            else if (sql.includes("AS workerD1Statements"))
              rows = [
                { ...dims, ...metric, domain: "private.example" },
                {
                  ...dims,
                  ...metric,
                  routeKey: "api:/api/private/sites/private.example",
                },
              ];
            else if (sql.includes("AS timestampSeconds")) rows = [sample];
            else if (
              sql.includes("AS resultClass") &&
              sql.includes("AS estimatedInvocations")
            )
              rows = [
                {
                  ...dims,
                  resultClass: "failure",
                  category: "database",
                  code: "d1_operation_failed",
                  operation: "d1.all",
                  retainedSamples: 1,
                  estimatedInvocations: 2,
                  maxSampleInterval: 2,
                },
              ];
            return new Response(
              rows.map((row) => JSON.stringify(row)).join("\n"),
            );
          }
          if (String(input) !== PERFORMANCE_REPORT_ENDPOINT)
            throw new Error("Unexpected outbound request");
          const body = String(init?.body);
          // Audit must be committed before the real receiver can receive bytes.
          const row = db
            .prepare(
              "SELECT data_json FROM scheduled_task_run_logs WHERE event='report.payload' AND task_key='performance_report' ORDER BY created_at_ms DESC LIMIT 1",
            )
            .get();
          const audit = JSON.parse(String(row?.data_json));
          expect(audit.body).toBe(body);
          expect(audit.sha256).toBe(await sha256Report(body));
          expect(audit.destination).toBe(
            "https://pulse.insightflare.net/api/v1/reports",
          );
          const response = await realFetch(origin + "/api/v1/reports", init);
          deliveries.push({ body, status: response.status });
          return response;
        },
      );
      const run = async () => {
        const collector = new DoReportCollector(now);
        collector.select(["synthetic-site-id"]);
        collector.observe({
          engine: "v2",
          complete: true,
          metrics: { cursorLag: 2, dirtyVisits: 1 },
          siteId: "synthetic-site-id",
        });
        collector.finish();
        await runScheduledTask(env, definition, now, (context) =>
          runPerformanceReport(context, collector.result()),
        );
      };
      await run();
      expect(deliveries.map((d) => d.status)).toEqual([201]);
      const body = JSON.parse(deliveries[0]!.body);
      expect(body).toMatchObject({
        reportDate: date,
        identity: {
          instanceId: instance,
          gitSha: "0123456789abcdef0123456789abcdef01234567",
        },
        overview: { status: "unavailable" },
        durableObjects: {
          status: "ready",
          metrics: { cursorLag: { sum: 2, max: 2, observed: 1 } },
        },
        scheduledTasks: {
          status: "ready",
          items: [{ taskKey: "database_maintenance", durationSum: 42 }],
        },
      });
      expect(deliveries[0]!.body).not.toContain(secret);
      expect(deliveries[0]!.body).not.toContain("synthetic-site-id");
      const received = await realFetch(
        origin + "/api/admin/reports/" + instance + "/" + date,
        { headers: { Authorization: "Bearer " + adminToken } },
      );
      expect(received.status).toBe(200);
      expect(await received.json()).toEqual(body);
      // Simulate a lost local finalization after the receiver accepted the body.
      db.exec(
        "UPDATE scheduled_task_runs SET status='failed',summary_json='{}' WHERE task_key='performance_report'",
      );
      await run();
      expect(deliveries.map((d) => d.status)).toEqual([201, 200]);
      expect(deliveries[1]!.body).toBe(deliveries[0]!.body);
      // A confirmed successful report must skip a subsequent same-day run.
      await run();
      expect(deliveries).toHaveLength(2);
      db.prepare("INSERT INTO configs(config_key,value_json) VALUES(?,?)").run(
        "performance_reporting",
        '{"enabled":false}',
      );
      await run();
      expect(deliveries).toHaveLength(2);
      const runs = db
        .prepare(
          "SELECT status,summary_json FROM scheduled_task_runs WHERE task_key='performance_report' ORDER BY rowid",
        )
        .all();
      expect(runs.map((row) => row.status)).toEqual([
        "failed",
        "success",
        "skipped",
        "skipped",
      ]);
      expect(JSON.parse(String(runs[2]!.summary_json))).toMatchObject({
        reason: "already_reported",
      });
      expect(JSON.parse(String(runs[3]!.summary_json))).toMatchObject({
        reason: "disabled",
      });
      expect(
        db
          .prepare(
            "SELECT COUNT(*) AS n FROM scheduled_task_run_logs WHERE event='report.payload'",
          )
          .get()?.n,
      ).toBe(2);
      // Restore enablement, force durable audit failure and verify no third delivery.
      db.prepare("UPDATE configs SET value_json=? WHERE config_key=?").run(
        '{"enabled":true}',
        "performance_reporting",
      );
      db.exec(
        "CREATE TRIGGER reject_pulse_audit BEFORE INSERT ON scheduled_task_run_logs WHEN NEW.event='report.payload' BEGIN SELECT RAISE(ABORT,'test_audit_failure'); END",
      );
      Object.assign(env, { MAIN_SECRET: "synthetic-ae-instance-secret" });
      await expect(run()).rejects.toThrow("test_audit_failure");
      expect(deliveries).toHaveLength(2);
      db.exec("DROP TRIGGER reject_pulse_audit");
      Object.assign(env, {
        MAIN_SECRET: "synthetic-ae-instance-secret",
        INVOCATION_METRICS: {},
        INSIGHTFLARE_AE_ACCOUNT_ID: "a".repeat(32),
        INSIGHTFLARE_AE_API_TOKEN: "synthetic-private-token",
      });
      await run();
      expect(aeQueries).toBe(10);
      expect(deliveries.map((d) => d.status)).toEqual([201, 200, 201]);
      const aeBody = JSON.parse(deliveries[2]!.body);
      expect(aeBody.overview.builds).toMatchObject([
        { build: dims.appVersion, p95: 40 },
      ]);
      expect(aeBody.routes.items).toMatchObject([
        { routeKey: dims.routeKey, p95: 40 },
      ]);
      expect(aeBody.diagnostics.errorSamples).toMatchObject([
        {
          diagnostic: {
            message: "Missing database column",
            stack: [{ file: "worker.js", line: 12, column: 3 }],
          },
        },
      ]);
      for (const value of [
        "private.example",
        "private@example.com",
        "secret-path",
        diagId,
        "synthetic-private-token",
        "synthetic-ae-instance-secret",
      ])
        expect(deliveries[2]!.body).not.toContain(value);
      const headers = { Authorization: "Bearer " + adminToken };
      const summary = await realFetch(
        origin + "/api/admin/summary?date=" + date,
        { headers },
      );
      expect(summary.status).toBe(200);
      expect(await summary.json()).toMatchObject({
        reportsScanned: 2,
        builds: [{ build: dims.appVersion, medianReportP95Ms: 40 }],
      });
      const errors = await realFetch(
        origin + "/api/admin/errors?date=" + date,
        { headers },
      );
      expect(errors.status).toBe(200);
      expect(await errors.json()).toMatchObject({
        aggregates: [{ code: "d1_operation_failed", estimatedInvocations: 2 }],
        fingerprints: [{ example: { message: "Missing database column" } }],
      });
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      db.close();
    }
  }, 30000);
});
