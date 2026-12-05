import { createDatabaseRuntime } from "@/lib/db";
import type {
  ScheduledTaskContext,
  ScheduledTaskOutcome,
} from "@/lib/edge/scheduled-tasks/runner";
import { rootSecret } from "@/lib/secrets";

import { collectAePerformance, reportWindow } from "./ae";
import { readAutomaticIssueFeedbackConfig } from "./config";
import { type DoReport, emptyDoReport } from "./do";
import {
  derivePerformanceInstanceId,
  performanceBuildIdentity,
} from "./identity";
import { performanceReportSchema } from "./protocol";
import { collectScheduledTaskPerformance } from "./tasks";

export const PERFORMANCE_REPORT_ENDPOINT =
  "https://pulse.insightflare.net/api/v1/reports";
export const MAX_REPORT_BYTES = 128 * 1024;
const encoder = new TextEncoder();
export const reportByteLength = (body: string) =>
  encoder.encode(body).byteLength;

export async function sha256Report(body: string) {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", encoder.encode(body)),
  );
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}
type AeData = Awaited<ReturnType<typeof collectAePerformance>>;
type TaskData = Awaited<ReturnType<typeof collectScheduledTaskPerformance>>;
export interface PerformanceReportV1 {
  schemaVersion: 1;
  reportDate: string;
  identity: { instanceId: string; version: string; gitSha: string | null };
  overview: { status: AeData["status"]; builds: AeData["overview"] };
  routes: { status: AeData["status"]; items: AeData["routes"] };
  diagnostics: {
    status: AeData["status"];
    hotspots: AeData["hotspots"];
    errors: AeData["errors"];
    errorSamples: AeData["errorSamples"];
    slowSamples: AeData["slowSamples"];
    limited: string[];
  };
  durableObjects: DoReport;
  scheduledTasks: TaskData;
  truncated: boolean;
}
/** Encodes only the explicitly projected collectors. Never truncate JSON text. */
export function encodePerformanceReport(report: PerformanceReportV1): string {
  let body = JSON.stringify(report);
  const lists = [
    report.diagnostics.slowSamples,
    report.diagnostics.errorSamples,
    report.diagnostics.hotspots,
    report.routes.items,
    report.diagnostics.errors,
    report.overview.builds,
  ];
  for (const list of lists) {
    while (reportByteLength(body) > MAX_REPORT_BYTES && list.length) {
      report.truncated = true;
      list.pop();
      body = JSON.stringify(report);
    }
  }
  if (reportByteLength(body) > MAX_REPORT_BYTES)
    throw new Error("performance_report_size_exceeded");
  return body;
}

export async function runAutomaticIssueFeedback(
  context: ScheduledTaskContext,
  doDiagnostics?: Promise<DoReport>,
): Promise<ScheduledTaskOutcome> {
  const { env, logger, externalFetch } = context;
  const config = await readAutomaticIssueFeedbackConfig(env);
  if (!config.effective)
    return { status: "skipped", summary: { reason: config.reason } };
  const secret = rootSecret(env);
  if (!secret)
    return { status: "skipped", summary: { reason: "missing_secret" } };
  const now = context.scheduledTime ?? context.startedAt;
  const window = reportWindow(now);
  const instanceId = await derivePerformanceInstanceId(secret);
  // The scheduler owns the task claim. Within that claim, look for the exact
  // report day and identity, using the existing persisted audit, not a new table.
  const prior = await createDatabaseRuntime(env.DB).first<{
    data_json: string;
    status: string;
    summary_json: string | null;
  }>({
    sql: `SELECT l.data_json, r.status, r.summary_json
      FROM scheduled_task_runs r JOIN scheduled_task_run_logs l ON l.run_id = r.id
      WHERE r.task_key = 'performance_report' AND r.started_at_ms >= ?
        AND l.event = 'report.payload'
        AND json_extract(l.data_json, '$.reportDate') = ?
        AND json_extract(l.data_json, '$.instanceId') = ?
      ORDER BY CASE WHEN r.status IN ('success','partial') THEN 0 ELSE 1 END, r.started_at_ms DESC, l.sequence DESC LIMIT 1`,
    bindings: [window.to, window.reportDate, instanceId],
    tag: "scheduled_tasks.performance_report.previous_audit",
  });
  const { apiApp } = await import("@/lib/hono/app");
  const registeredRoutes = new Set(
    apiApp.routes
      .filter((route) => route.path.startsWith("/") && route.path !== "*")
      .map((route) => "api:" + route.path),
  );
  const schema = performanceReportSchema(registeredRoutes);
  let report: PerformanceReportV1;
  let body: string;
  if (prior) {
    const audit = JSON.parse(prior.data_json);
    if (
      typeof audit.body !== "string" ||
      audit.destination !== PERFORMANCE_REPORT_ENDPOINT ||
      audit.bytes !== reportByteLength(audit.body) ||
      audit.bytes > MAX_REPORT_BYTES ||
      audit.sha256 !== (await sha256Report(audit.body))
    )
      throw new Error("performance_report_previous_audit_invalid");
    const parsed = schema.safeParse(JSON.parse(audit.body));
    if (
      !parsed.success ||
      parsed.data.reportDate !== window.reportDate ||
      parsed.data.identity.instanceId !== instanceId
    )
      throw new Error("performance_report_previous_audit_invalid");
    const summary = prior.summary_json ? JSON.parse(prior.summary_json) : null;
    if (
      (prior.status === "success" || prior.status === "partial") &&
      summary?.reportDate === window.reportDate &&
      summary?.sha256 === audit.sha256 &&
      (summary?.httpStatus === 200 || summary?.httpStatus === 201)
    ) {
      return {
        status: "skipped",
        summary: { reason: "already_reported", reportDate: window.reportDate },
      };
    }
    // An accepted response may have been lost, or the local run finalization
    // may have failed. Reuse exact audited bytes so the receiver can dedupe.
    report = parsed.data as PerformanceReportV1;
    body = audit.body;
  } else {
    const [ae, durableObjects, scheduledTasks] = await Promise.all([
      collectAePerformance(env, now, externalFetch),
      doDiagnostics ?? Promise.resolve(emptyDoReport()),
      collectScheduledTaskPerformance(env, now),
    ]);
    await logger.info("report.collect.ae", "AE metrics collected", {
      status: ae.status,
    });
    await logger.info("report.collect.do", "DO diagnostics collected", {
      status: durableObjects.status,
      observed: durableObjects.coverage.observed,
    });
    await logger.info(
      "report.collect.tasks",
      "Scheduled task metrics collected",
      { status: scheduledTasks.status },
    );
    if (
      ![ae.status, durableObjects.status, scheduledTasks.status].some(
        (s) => s === "ready" || s === "partial",
      )
    ) {
      return {
        status: "skipped",
        summary: {
          reason: "no_diagnostic_data",
          ae: ae.status,
          do: durableObjects.status,
          tasks: scheduledTasks.status,
        },
      };
    }
    report = {
      schemaVersion: 1,
      reportDate: window.reportDate,
      identity: { instanceId, ...performanceBuildIdentity() },
      overview: { status: ae.status, builds: ae.overview },
      routes: { status: ae.status, items: ae.routes },
      diagnostics: {
        status: ae.status,
        hotspots: ae.hotspots,
        errors: ae.errors,
        errorSamples: ae.errorSamples,
        slowSamples: ae.slowSamples,
        limited: ae.limited,
      },
      durableObjects,
      scheduledTasks,
      truncated: false,
    };
    if (!schema.safeParse(report).success)
      throw new Error("performance_report_validation_failed");
    body = encodePerformanceReport(report);
  }
  const bytes = reportByteLength(body);
  const sha256 = await sha256Report(body);
  if (!logger.persistAudit)
    throw new Error("performance_report_audit_unavailable");
  await logger.persistAudit(
    "report.payload",
    "Automatic issue feedback payload",
    {
      destination: PERFORMANCE_REPORT_ENDPOINT,
      reportDate: window.reportDate,
      instanceId,
      body,
      bytes,
      sha256,
    },
  );
  // The same serialized bytes are reused for every attempt. No network call
  // may occur if the local permission or the audit write is unavailable.
  for (let attempt = 1; attempt <= 2; attempt++) {
    if (!(await readAutomaticIssueFeedbackConfig(env)).effective)
      return {
        status: "skipped",
        summary: {
          reason: "disabled_before_delivery",
          reportDate: window.reportDate,
        },
      };
    let status: number | null = null;
    const started = Date.now();
    try {
      const response = await externalFetch(PERFORMANCE_REPORT_ENDPOINT, {
        method: "POST",
        // Older Workers compatibility dates do not support redirect: "error".
        redirect: "manual",
        headers: { "content-type": "application/json" },
        body,
        signal: AbortSignal.timeout(5000),
      });
      status = response.status;
      // No response text is trusted or logged.
      void response.body?.cancel().catch(() => undefined);
      await logger.info(
        "report.delivery",
        "Automatic issue feedback delivery",
        {
          attempt,
          status,
          durationMs: Date.now() - started,
        },
      );
      if (status === 200 || status === 201) {
        const partial =
          report.truncated ||
          [
            report.overview.status,
            report.durableObjects.status,
            report.scheduledTasks.status,
          ].some((s) => s === "partial" || s === "failed");
        return {
          status: partial ? "partial" : "success",
          summary: {
            reportDate: window.reportDate,
            bytes,
            sha256,
            httpStatus: status,
            attempts: attempt,
          },
        };
      }
      // A 429 may have a long Retry-After; do not retry within this tick.
      if (status < 500) break;
    } catch {
      await logger.warn(
        "report.delivery",
        "Automatic issue feedback network failure",
        { attempt, status, durationMs: Date.now() - started },
      );
    }
  }
  throw new Error("performance_report_delivery_failed");
}
