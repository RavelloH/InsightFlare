import { Hono } from "hono";

import {
  ChartExplainInputSchema,
  type ChartExplainResult,
  type ChartExplainStatus,
} from "@/lib/ai/chart-explanation";
import {
  type DescribeRuleStatus,
  RuleSentenceSchema,
} from "@/lib/ai/rule-description";
import { readBoundedJson } from "@/lib/api-v1/application/request-budget";
import {
  jsonError,
  jsonSuccess,
  methodNotAllowed,
} from "@/lib/api-v1/contract/wire-helpers";
import { canManageTeam } from "@/lib/edge/admin/access";
import { requireActor } from "@/lib/edge/admin/auth";
import { describeRule } from "@/lib/edge/ai/describe-rule";
import { explainChart } from "@/lib/edge/ai/explain-chart";
import { readSitesOfTeam } from "@/lib/edge/ai/known-names";
import {
  isAiUsable,
  isBackgroundAiUsable,
  readAiConfig,
} from "@/lib/edge/ai/workers-ai";
import { resolvePrivateSiteMiddleware } from "@/lib/hono/middleware/site";
import type { AppEnv } from "@/lib/hono/types";
import { requestUrl } from "@/lib/hono/utils/context";
import { forb } from "@/lib/response";

export const privateAiRoutes = new Hono<AppEnv>();

const invalid = (request: Request) =>
  jsonError(
    "validation_failed",
    "Request validation failed",
    400,
    undefined,
    request,
  );

/** Null for anything that is not a JSON body of a reasonable size. */
async function readJsonBody(request: Request): Promise<unknown> {
  // A JSON body cannot be sent cross-site without a CORS preflight.
  if (
    request.headers.get("content-type")?.split(";")[0]?.trim() !==
    "application/json"
  )
    return null;
  try {
    return await readBoundedJson(request);
  } catch {
    return null;
  }
}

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

    const parsed = ChartExplainInputSchema.safeParse(
      await readJsonBody(request),
    );
    if (!parsed.success) return invalid(request);

    let result: ChartExplainResult;
    try {
      result = await explainChart(c.env, session.userId, parsed.data);
    } catch (error) {
      // An unknown time zone.
      if (error instanceof RangeError) return invalid(request);
      throw error;
    }
    return jsonSuccess(result, { request });
  },
);

/**
 * GET says whether a sentence can be turned into a notification rule; POST
 * returns the settings. Nothing is saved: the form shows them to be checked.
 */
privateAiRoutes.all("/describe-rule", async (c) => {
  const request = c.req.raw;
  const actor = await requireActor(c.env, request);
  if (actor instanceof Response) return actor;
  const teamId = requestUrl(c).searchParams.get("teamId") ?? "";
  if (!teamId || teamId.length > 120) return invalid(request);
  if (!(await canManageTeam(c.env, actor, teamId))) return forb();
  if (request.method === "GET") {
    const config = await readAiConfig(c.env);
    const status: DescribeRuleStatus = {
      available: isAiUsable(c.env, config),
      reportSummaries: isBackgroundAiUsable(c.env, config),
    };
    return jsonSuccess(status, { request });
  }
  if (request.method !== "POST") return methodNotAllowed(request, "GET, POST");
  const parsed = RuleSentenceSchema.safeParse(await readJsonBody(request));
  if (!parsed.success) return invalid(request);
  const sites = await readSitesOfTeam(c.env, teamId);
  if (sites.length === 0) return invalid(request);
  return jsonSuccess(
    await describeRule(c.env, actor.user.id, parsed.data, teamId, sites),
    { request },
  );
});
