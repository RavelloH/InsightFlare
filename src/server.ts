import handler from "@tanstack/react-start/server-entry";

import { maintainAiRequestBuffers } from "@/lib/edge/ai-requests/lifecycle";
import { registerInvocationMetrics } from "@/lib/edge/analytics-engine/invocation-writer";
import { sweepIngestAlarms } from "@/lib/edge/ingest/alarm-sweep";
import { IngestDurableObject as BaseIngestDurableObject } from "@/lib/edge/ingest/durable-object";
import {
  allowReplicaReads,
  instrumentEnv,
} from "@/lib/edge/observability/bindings";
import {
  createInvocationLogger,
  errorLogData,
  runWithInvocationLogger,
} from "@/lib/edge/observability/logger";
import { initializeE2eClock } from "@/lib/edge/runtime/e2e-clock";
import { framePolicy } from "@/lib/edge/runtime/frame-policy";
import { dispatchInternalScheduledTasks } from "@/lib/edge/scheduled-tasks/dispatcher";
import type { Env } from "@/lib/edge/types";
import apiApp from "@/lib/hono/app";
import { shouldUseHono } from "@/lib/hono/path-match";
import { localeCookie, resolvePageRequest } from "@/middleware";
export interface AppServerContext {
  env: Env;
  executionCtx: ExecutionContext;
}
declare module "@tanstack/react-router" {
  interface Register {
    server: {
      requestContext: AppServerContext;
    };
  }
}
export class IngestDurableObject extends BaseIngestDurableObject {}
export { ConversationAgent } from "@/lib/edge/ai/agent/durable-object";
export { AiUsageLedger } from "@/lib/edge/ai/ledger";
export { AiRequestBuffer } from "@/lib/edge/ai-requests/buffer";
export { EventAggregationStep } from "@/lib/edge/events/aggregation/step-entrypoint";
export { TaskRunner } from "@/lib/edge/scheduled-tasks/task-runner";
function withPageHeaders(
  response: Response,
  pathname: string,
  locale: string | null,
  demoMode: boolean,
  e2eTestSiteURL?: string,
): Response {
  const headers = new Headers(response.headers);
  headers.set("x-pathname", pathname);
  if (locale) headers.append("set-cookie", localeCookie(locale));
  headers.set(
    "Strict-Transport-Security",
    "max-age=31536000; includeSubDomains",
  );
  const consentPage = /^\/(en|zh|zh-tw|ja)\/authorize\/?$/.test(pathname);
  const frame = consentPage
    ? { frameOptions: "DENY", frameAncestors: "'none'" }
    : framePolicy(demoMode);
  if (consentPage) headers.set("Cache-Control", "no-store");
  if (frame.frameOptions) headers.set("X-Frame-Options", frame.frameOptions);
  else headers.delete("X-Frame-Options");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set(
    "Referrer-Policy",
    consentPage ? "no-referrer" : "strict-origin-when-cross-origin",
  );
  headers.set(
    "Permissions-Policy",
    "camera=(), microphone=(), geolocation=(), payment=()",
  );
  const connectSources = ["'self'", "https:", "wss:"];
  if (e2eTestSiteURL) {
    try {
      connectSources.push(new URL(e2eTestSiteURL).origin);
    } catch {
      // Keep the production CSP when the optional E2E URL is malformed.
    }
  }
  headers.set(
    "Content-Security-Policy",
    [
      "default-src 'self'",
      "script-src 'self' 'unsafe-inline' 'unsafe-eval' https://ajax.cloudflare.com https://challenges.cloudflare.com https://insight.ravelloh.com https://static.cloudflareinsights.com",
      "script-src-elem 'self' 'unsafe-inline' https://ajax.cloudflare.com https://challenges.cloudflare.com https://insight.ravelloh.com https://static.cloudflareinsights.com",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob: https:",
      "font-src 'self' data:",
      `connect-src ${connectSources.join(" ")}`,
      "worker-src 'self' blob:",
      "frame-src 'self' https:",
      `frame-ancestors ${frame.frameAncestors}`,
      "base-uri 'self'",
      "form-action 'self'",
      "object-src 'none'",
    ].join("; "),
  );
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
function shouldSkipScheduledTasks(env: Env): boolean {
  return env.DISABLE_CRON_TASKS === "1" || env.DEMO_MODE === "1";
}
function isServerFunctionRequest(pathname: string): boolean {
  return pathname === "/_serverFn" || pathname.startsWith("/_serverFn/");
}
function pageRouteForLog(pathname: string): string {
  return isServerFunctionRequest(pathname) ? "server_function" : "page";
}
export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    initializeE2eClock(env);
    const pathname = new URL(request.url).pathname;
    if (shouldUseHono(pathname)) {
      return apiApp.fetch(request, env, ctx);
    }

    const logger = createInvocationLogger({
      source: "worker",
      trigger: "request",
      waitUntil: (work) => ctx.waitUntil(work),
    });
    registerInvocationMetrics(env, logger);
    logger.setRouteKey(
      isServerFunctionRequest(pathname)
        ? "server_function.handler"
        : "page.other",
    );
    logger.info("request.started");
    allowReplicaReads(logger);
    const instrumentedEnv = instrumentEnv(env, logger);

    try {
      return await runWithInvocationLogger(logger, async () => {
        // Server functions are protocol requests, not localized page navigations.
        // Let Start see the original /_serverFn path before page middleware can
        // redirect it beneath a locale segment.
        if (isServerFunctionRequest(pathname)) {
          const response = await logger.measure(
            "server_function.handler",
            async () =>
              handler.fetch(request, {
                context: { env: instrumentedEnv, executionCtx: ctx },
              }),
          );
          const result = withPageHeaders(
            response,
            pathname,
            null,
            env.DEMO_MODE === "1",
            env.INSIGHTFLARE_E2E_TEST_SITE_URL,
          );
          logger.setRequest({
            route: pageRouteForLog(pathname),
            method: request.method,
            status: result.status,
            outcome: result.status >= 400 ? "error" : "ok",
          });
          return result;
        }

        const decision = await logger.measure("page.middleware", () =>
          resolvePageRequest(request, env),
        );
        const result = decision.response
          ? withPageHeaders(
              decision.response,
              new URL(decision.response.headers.get("location") || request.url)
                .pathname,
              decision.locale,
              env.DEMO_MODE === "1",
              env.INSIGHTFLARE_E2E_TEST_SITE_URL,
            )
          : withPageHeaders(
              await logger.measure("page.handler", async () =>
                handler.fetch(request, {
                  context: { env: instrumentedEnv, executionCtx: ctx },
                }),
              ),
              pathname,
              decision.locale,
              env.DEMO_MODE === "1",
              env.INSIGHTFLARE_E2E_TEST_SITE_URL,
            );
        logger.setRequest({
          route: pageRouteForLog(pathname),
          method: request.method,
          status: result.status,
          outcome: result.status >= 400 ? "error" : "ok",
        });
        return result;
      });
    } catch (error) {
      logger.error("request.unhandled_error", errorLogData(error));
      logger.setRequest({
        route: pageRouteForLog(pathname),
        method: request.method,
        status: 500,
        outcome: "error",
      });
      throw error;
    } finally {
      logger.info("request.completed");
      const completion = logger.emitWhenComplete();
      try {
        ctx.waitUntil(completion);
      } catch {
        // Ending the observation must never replace the original response.
        void completion;
      }
    }
  },

  async scheduled(
    controller: ScheduledController,
    env: Env,
    ctx: ExecutionContext,
  ) {
    const logger = createInvocationLogger({
      source: "worker",
      trigger: "scheduled",
      waitUntil: (work) => ctx.waitUntil(work),
    });
    registerInvocationMetrics(env, logger);
    logger.setRouteKey("scheduled.tasks");
    logger.info("scheduled.started");
    const instrumentedEnv = instrumentEnv(env, logger);
    if (shouldSkipScheduledTasks(env)) {
      logger.info("scheduled.skipped");
      logger.emit();
      return;
    }
    ctx.waitUntil(
      runWithInvocationLogger(logger, () =>
        Promise.allSettled([
          dispatchInternalScheduledTasks(
            instrumentedEnv,
            controller.scheduledTime,
            logger,
            (collector) =>
              sweepIngestAlarms(instrumentedEnv, logger, collector),
          ),
          maintainAiRequestBuffers(instrumentedEnv, controller.scheduledTime),
        ])
          .then((outcomes) => {
            const failed = outcomes.find(
              (result) => result.status === "rejected",
            );
            if (failed) throw failed.reason;
            logger.info("scheduled.completed");
          })
          .catch((error) => {
            void error;
            logger.error("scheduled.failed");
            throw error;
          })
          .finally(() => logger.emit()),
      ),
    );
  },
};
