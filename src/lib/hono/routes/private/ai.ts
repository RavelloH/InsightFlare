import { Hono } from "hono";

import {
  ChartExplainInputSchema,
  type ChartExplainResult,
  type ChartExplainStatus,
} from "@/lib/ai/chart-explanation";
import { readBoundedJson } from "@/lib/api-v1/application/request-budget";
import {
  jsonError,
  jsonSuccess,
  methodNotAllowed,
} from "@/lib/api-v1/contract/wire-helpers";
import { explainChart } from "@/lib/edge/ai/explain-chart";
import { isAiUsable, readAiConfig } from "@/lib/edge/ai/workers-ai";
import { resolvePrivateSiteMiddleware } from "@/lib/hono/middleware/site";
import type { AppEnv } from "@/lib/hono/types";

export const privateAiRoutes = new Hono<AppEnv>();

/**
 * GET says whether charts can be explained; POST explains one. The card sends
 * the rows it already shows, so this route never runs an analytics query.
 */
privateAiRoutes.all(
  "/explain-chart",
  resolvePrivateSiteMiddleware(),
  async (c) => {
    const request = c.req.raw;
    const session = c.get("session");
    if (!session) throw new Error("private ai access missing");
    if (request.method === "GET") {
      const status: ChartExplainStatus = {
        available: isAiUsable(c.env, await readAiConfig(c.env)),
      };
      return jsonSuccess(status, { request });
    }
    if (request.method !== "POST")
      return methodNotAllowed(request, "GET, POST");

    const invalid = () =>
      jsonError(
        "validation_failed",
        "Request validation failed",
        400,
        undefined,
        request,
      );
    // A JSON body cannot be sent cross-site without a CORS preflight.
    if (
      request.headers.get("content-type")?.split(";")[0]?.trim() !==
      "application/json"
    )
      return invalid();
    let body: unknown;
    try {
      body = await readBoundedJson(request);
    } catch {
      return invalid();
    }
    const parsed = ChartExplainInputSchema.safeParse(body);
    if (!parsed.success) return invalid();

    let result: ChartExplainResult;
    try {
      result = await explainChart(c.env, session.userId, parsed.data);
    } catch (error) {
      // An unknown time zone.
      if (error instanceof RangeError) return invalid();
      throw error;
    }
    return jsonSuccess(result, { request });
  },
);
