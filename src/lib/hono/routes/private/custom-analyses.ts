import { type Context, Hono } from "hono";

import {
  inspectJsonBudget,
  readBoundedBody,
} from "@/lib/api-v1/application/request-budget";
import { parseCanvasCardBatchIds } from "@/lib/custom-dashboards/contract/canvas-http";
import { DASHBOARD_LIMITS } from "@/lib/custom-dashboards/contract/config";
import { customAnalysisIdSchema } from "@/lib/custom-dashboards/contract/custom-analysis";
import {
  parseCanvasCardSelection,
  previewCanvasCardSchema,
} from "@/lib/custom-dashboards/contract/resource-v2";
import { siteQueryContext } from "@/lib/edge/analytics/contract";
import { resolvePrivateSiteForSession } from "@/lib/edge/auth/site-access";
import { checkOriginOrReferer } from "@/lib/hono/middleware/public-api-gate";
import type { AppEnv } from "@/lib/hono/types";
import { requestUrl } from "@/lib/hono/utils/context";
import { resolveLocale } from "@/lib/i18n/config";
import { loadRuntimeMessages } from "@/lib/i18n/runtime-messages";

const failureStatus = {
  invalid_input: 400,
  invalid_cursor: 400,
  invalid_config: 400,
  forbidden: 403,
  not_found: 404,
  version_required: 428,
  conflict: 409,
  resource_limit: 429,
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
  if (import.meta.env.VITE_DEMO_MODE === "1")
    return fail("data_unavailable", 503);
  const method = c.req.method;
  const officialId = c.req.param("officialId");
  if (officialId) {
    const { getOfficialAnalysis, instantiateLocalizedOfficialAnalysis } =
      await import("@/lib/custom-dashboards/presets/official-analyses");
    const definition = getOfficialAnalysis(officialId);
    if (!definition) return fail("not_found", 404);
    if (url.searchParams.get("view") !== "data-batch") {
      const { readOfficialAnalysisStatus } =
        await import("@/lib/custom-dashboards/server/official-analysis-status");
      const data = await readOfficialAnalysisStatus(c.env, site.id, definition);
      return Response.json({ data }, { headers: noStore });
    }
    const cardIds = parseCanvasCardBatchIds(url.searchParams);
    if (!cardIds) return fail("invalid_input", 400);
    const locale = resolveLocale(url.searchParams.get("locale"));
    const config = instantiateLocalizedOfficialAnalysis(
      { id: definition.id, siteId: site.id },
      await loadRuntimeMessages(locale),
    );
    const { canvasSelectionReadInput, readPrivateCanvasBatch } =
      await import("@/lib/custom-dashboards/server/dashboards");
    const input = canvasSelectionReadInput(
      session,
      null,
      config,
      parseCanvasCardSelection(url.searchParams),
    );
    if (!input) return fail("invalid_input", 400);
    return readPrivateCanvasBatch(c.req.raw, c.env, config, cardIds, {
      ...input,
      project: {
        kind: "site",
        siteId: site.id,
        revision:
          "official:" + definition.id + ":" + definition.version + ":" + locale,
      },
    });
  }
  const id = c.req.param("analysisId");
  const copy = c.req.routePath.endsWith("/copy");
  const preview = c.req.routePath.endsWith("/preview");
  if (id && !customAnalysisIdSchema.safeParse(id).success)
    return fail("not_found", 404);
  if (
    method !== "GET" &&
    (!checkOriginOrReferer(c.req.raw) || site.canManage !== true)
  )
    return fail("forbidden", 403);
  const body =
    method === "POST" || method === "PATCH"
      ? await readWriteBody(c.req.raw)
      : null;
  if (body instanceof Response) return body;
  if (c.req.routePath.endsWith("/catalog")) {
    const [
      { prepareCustomAnalysisSchema },
      { readAnalysisGenerationCatalog, resolveAnalysisCatalogTime },
    ] = await Promise.all([
      import("@/lib/custom-dashboards/contract/custom-analysis-interfaces"),
      import("@/lib/custom-dashboards/server/custom-analysis-principal"),
    ]);
    const parsed = prepareCustomAnalysisSchema.safeParse(body?.json);
    if (!parsed.success || parsed.data.kind !== "events")
      return fail("invalid_input", 400);
    const time = resolveAnalysisCatalogTime(parsed.data.timeRange);
    if (!time) return fail("invalid_range", 400);
    const data = await readAnalysisGenerationCatalog(
      c.env,
      siteQueryContext(site.id, "private-dashboard"),
      parsed.data.eventKeys,
      time,
      c.req.raw.signal,
    );
    return Response.json({ data }, { headers: noStore });
  }
  if (c.req.routePath.endsWith("/fields")) {
    const [
      { guidedFieldsSchema },
      { resolveAnalysisCatalogTime },
      { readGuidedAnalysisFields },
      { readEventMeaning },
    ] = await Promise.all([
      import("@/lib/custom-dashboards/contract/custom-analysis-interfaces"),
      import("@/lib/custom-dashboards/server/custom-analysis-principal"),
      import("@/lib/custom-dashboards/server/guided-fields"),
      import("@/lib/custom-dashboards/server/event-meaning"),
    ]);
    const parsed = guidedFieldsSchema.safeParse(body?.json);
    if (!parsed.success) return fail("invalid_input", 400);
    const time = resolveAnalysisCatalogTime(parsed.data.timeRange);
    if (!time) return fail("invalid_range", 400);
    const { eventKey } = parsed.data;
    const [read, meaning] = await Promise.all([
      readGuidedAnalysisFields(
        c.env,
        siteQueryContext(site.id, "private-dashboard"),
        eventKey,
        time,
        c.req.raw.signal,
      ),
      // Without it, the questions are only asked once more.
      readEventMeaning(c.env, site.id, eventKey).catch(() => undefined),
    ]);
    return read.ok
      ? Response.json({ data: { ...read.data, meaning } }, { headers: noStore })
      : fail(read.code, read.code === "forbidden" ? 403 : 503);
  }
  if (c.req.routePath.endsWith("/meaning")) {
    const [
      { saveEventMeaningSchema },
      { analysisEventKey },
      { forgetEventMeaning, readEventMeaning, saveEventMeaning },
    ] = await Promise.all([
      import("@/lib/custom-dashboards/contract/event-meaning"),
      import("@/lib/custom-dashboards/contract/custom-analysis-interfaces"),
      import("@/lib/custom-dashboards/server/event-meaning"),
    ]);
    if (method === "DELETE") {
      const key = analysisEventKey.safeParse(url.searchParams.get("eventKey"));
      if (!key.success) return fail("invalid_input", 400);
      await forgetEventMeaning(c.env, site.id, key.data);
      return Response.json({ data: {} }, { headers: noStore });
    }
    const parsed = saveEventMeaningSchema.safeParse(body?.json);
    if (!parsed.success) return fail("invalid_input", 400);
    const { eventKey, change } = parsed.data;
    if (!(await saveEventMeaning(c.env, site.id, eventKey, change)))
      return fail("resource_limit", failureStatus.resource_limit);
    const data = await readEventMeaning(c.env, site.id, eventKey);
    return Response.json({ data }, { headers: noStore });
  }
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
  const view = params.get("view");
  if (preview || (method === "GET" && id && view === "data-batch")) {
    const [
      { validateProjectCanvasConfig },
      {
        canvasSelectionReadInput,
        readPrivateCanvasBatch,
        readSinglePrivateCanvasCard,
      },
    ] = await Promise.all([
      import("@/lib/custom-dashboards/server/canvas-project-config"),
      import("@/lib/custom-dashboards/server/dashboards"),
    ]);
    const request = c.req.raw;
    if (preview) {
      const draft = previewCanvasCardSchema.safeParse(body?.json);
      const cardId = params.get("cardId");
      if (!draft.success || !cardId || params.getAll("cardId").length !== 1)
        return fail("invalid_input", 400);
      const { config, ...selection } = draft.data;
      const project = {
        kind: "site",
        siteId: site.id,
        revision: "draft",
      } as const;
      const checked = await validateProjectCanvasConfig(
        config,
        project,
        async () => identity,
        { preview: true },
      );
      if (!checked.ok) return fail("invalid_config", 400);
      const input = canvasSelectionReadInput(
        session,
        null,
        checked.config,
        selection,
      );
      const card = checked.config.cards.find(
        (candidate) => candidate.id === cardId,
      );
      if (!input || !card) return fail("invalid_input", 400);
      return readSinglePrivateCanvasCard(request, c.env, {
        ...input,
        project,
        card,
      });
    }
    const cardIds = parseCanvasCardBatchIds(params);
    const selection = parseCanvasCardSelection(params);
    if (!cardIds || !selection || !id) return fail("invalid_input", 400);
    const result = await runCustomAnalysisResource(
      c.env,
      { site, identity },
      { action: "read", id },
    );
    if (!result.ok) return fail(result.code, failureStatus[result.code]);
    if (!("config" in result.data))
      throw new Error("custom analysis detail missing");
    const { config, version } = result.data;
    const input = canvasSelectionReadInput(session, null, config, selection);
    if (!input) return fail("invalid_input", 400);
    return readPrivateCanvasBatch(request, c.env, config, cardIds, {
      ...input,
      project: { kind: "site", siteId: site.id, revision: version },
    });
  }
  const query = {
    search: params.get("search") ?? undefined,
    sort: params.get("sort") ?? undefined,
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
privateCustomAnalysisRoutes.post("/preview", customAnalyses);
privateCustomAnalysisRoutes.post("/catalog", customAnalyses);
privateCustomAnalysisRoutes.post("/fields", customAnalyses);
privateCustomAnalysisRoutes.post("/meaning", customAnalyses);
privateCustomAnalysisRoutes.delete("/meaning", customAnalyses);
privateCustomAnalysisRoutes.get("/official/:officialId", customAnalyses);
privateCustomAnalysisRoutes.get("/:analysisId", customAnalyses);
privateCustomAnalysisRoutes.patch("/:analysisId", customAnalyses);
privateCustomAnalysisRoutes.delete("/:analysisId", customAnalyses);
privateCustomAnalysisRoutes.post("/:analysisId/copy", customAnalyses);
