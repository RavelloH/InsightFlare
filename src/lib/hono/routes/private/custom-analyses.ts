import { type Context, Hono } from "hono";

import {
  inspectJsonBudget,
  readBoundedBody,
} from "@/lib/api-v1/application/request-budget";
import { DASHBOARD_LIMITS } from "@/lib/custom-dashboards/contract/config";
import { customAnalysisIdSchema } from "@/lib/custom-dashboards/contract/custom-analysis";
import { resolvePrivateSiteForSession } from "@/lib/edge/auth/site-access";
import { checkOriginOrReferer } from "@/lib/hono/middleware/public-api-gate";
import type { AppEnv } from "@/lib/hono/types";
import { requestUrl } from "@/lib/hono/utils/context";

const failureStatus = {
  invalid_input: 400,
  invalid_cursor: 400,
  invalid_config: 400,
  forbidden: 403,
  not_found: 404,
  version_required: 428,
  conflict: 409,
  config_unavailable: 422,
} as const;
const noStore = {
  "cache-control": "private, no-store",
  vary: "authorization, cookie",
};

function fail(code: string, status: number) {
  return Response.json({ ok: false, code }, { status, headers: noStore });
}

async function readWriteBody(request: Request) {
  const type = request.headers
    .get("content-type")
    ?.split(";")[0]
    ?.trim()
    .toLowerCase();
  const encoding = request.headers.get("content-encoding");
  if (
    type !== "application/json" ||
    (encoding && encoding.toLowerCase() !== "identity")
  )
    return fail("unsupported_media_type", 415);
  const body = await readBoundedBody(
    request,
    DASHBOARD_LIMITS.configBytes + 16 * 1024,
  );
  if (!body.ok)
    return fail(body.reason, body.reason === "too_large" ? 413 : 400);
  try {
    const json: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(body.bytes),
    );
    if (
      inspectJsonBudget(json, {
        maxStringBytes: DASHBOARD_LIMITS.configBytes,
        maxNodes: 40_000,
      }).ok
    )
      return { json };
  } catch {
    return fail("invalid_json", 400);
  }
  return fail("invalid_input", 400);
}

async function customAnalyses(c: Context<AppEnv>) {
  const session = c.get("session");
  if (!session) throw new Error("private session context missing");
  const url = requestUrl(c);
  const ids = url.searchParams.getAll("siteId");
  if (ids.length !== 1 || !ids[0] || ids[0].startsWith("public:"))
    return fail("invalid_input", 400);
  const site = await resolvePrivateSiteForSession(
    c.req.raw,
    c.env,
    url,
    session,
  );
  if (site instanceof Response) return site;
  if (site.id !== ids[0]) return fail("invalid_input", 400);
  const method = c.req.method;
  const id = c.req.param("analysisId");
  const copy = c.req.routePath.endsWith("/copy");
  if (id && !customAnalysisIdSchema.safeParse(id).success)
    return fail("not_found", 404);
  if (method !== "GET") {
    if (!checkOriginOrReferer(c.req.raw) || site.canManage !== true)
      return fail("forbidden", 403);
  }
  if (import.meta.env.VITE_DEMO_MODE === "1")
    return fail("data_unavailable", 503);

  const body =
    method === "POST" || method === "PATCH"
      ? await readWriteBody(c.req.raw)
      : null;
  if (body instanceof Response) return body;
  const version = c.req.header("if-match")?.match(/^"([a-f0-9]{64})"$/)?.[1];
  const identity = [
    "private-custom-analysis",
    session.userId,
    session.credentialVersion ?? null,
    session.systemRole,
  ];
  const { runCustomAnalysisResource } =
    await import("@/lib/custom-dashboards/server/custom-analyses");
  const params = url.searchParams;
  const query = {
    search: params.get("search") ?? undefined,
    limit: params.has("limit") ? Number(params.get("limit")) : undefined,
    cursor: params.get("cursor") ?? undefined,
  };
  const result = await runCustomAnalysisResource(
    c.env,
    { site, identity },
    method === "GET"
      ? id
        ? { action: "read", id }
        : { action: "list", data: query }
      : method === "PATCH" && id
        ? { action: "update", id, version, data: body?.json }
        : method === "DELETE" && id
          ? { action: "archive", id, version }
          : copy && id
            ? { action: "copy", id, version, data: body?.json }
            : { action: "create", data: body?.json },
  );
  if (!result.ok)
    return Response.json(result, {
      status: failureStatus[result.code],
      headers: noStore,
    });
  return Response.json(result, {
    status: method === "POST" ? 201 : 200,
    headers: {
      ...noStore,
      ...("version" in result.data
        ? { etag: '"' + result.data.version + '"' }
        : {}),
    },
  });
}

export const privateCustomAnalysisRoutes = new Hono<AppEnv>();
privateCustomAnalysisRoutes.get("/", customAnalyses);
privateCustomAnalysisRoutes.post("/", customAnalyses);
privateCustomAnalysisRoutes.get("/:analysisId", customAnalyses);
privateCustomAnalysisRoutes.patch("/:analysisId", customAnalyses);
privateCustomAnalysisRoutes.delete("/:analysisId", customAnalyses);
privateCustomAnalysisRoutes.post("/:analysisId/copy", customAnalyses);
