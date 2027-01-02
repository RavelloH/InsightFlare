import { PluginSettingsError } from "@insightflare/sdk-config/plugin-settings";
import { isRevenueCurrency } from "@insightflare/sdk-core/currencies";

import { BlockingRulesValidationError } from "@/lib/blocking";
import {
  add,
  and,
  compileD1Mutation,
  compileD1Query,
  createDatabaseRuntime,
  deleteFrom,
  eq,
  filter,
  insert,
  limit,
  neq,
  param,
  project,
  scan,
  schema,
  sort,
  unixepoch,
  update,
} from "@/lib/db";
import {
  canManageSite,
  canManageTeam,
  canReadSite,
  toSlug,
} from "@/lib/edge/admin/access";
import { requireActor } from "@/lib/edge/admin/auth";
import { siteTransferMutations } from "@/lib/edge/admin/owned-resources";
import {
  bad,
  bool,
  forb,
  type JsonRecord,
  jsonResponseFor,
  na,
  nf,
  parseJson,
} from "@/lib/edge/admin/response";
import { CloudflareSyncError } from "@/lib/edge/ai-requests/cloudflare-query";
import {
  attachCloudflareSite,
  cloudflareSiteStatus,
  detachCloudflareSite,
  disableCloudflareZone,
} from "@/lib/edge/ai-requests/cloudflare-settings";
import {
  fenceDeletedAiRequestSites,
  resetAiRequestData,
  retryAiRequestHour,
} from "@/lib/edge/ai-requests/lifecycle";
import { readTeamAccessForIdentity } from "@/lib/edge/auth/site-access";
import { deleteLegacyEventCopies } from "@/lib/edge/events/deletion";
import { IngestPathRulesValidationError } from "@/lib/edge/ingest/processing/path-rules";
import { fenceDeletedSiteStreams } from "@/lib/edge/ingest/v2/stream-receipt";
import { createAccessDatabaseClient } from "@/lib/edge/runtime/d1-overload";
import {
  deleteSiteScriptSettings,
  InertQueryRulesError,
  readSiteTrackingConfigDirect,
  upsertSiteScriptSettings,
  upsertSiteTrackingConfig,
  UrlParameterPolicyUnavailableError,
} from "@/lib/edge/sites/settings-store";
import { siteDeletionMutations } from "@/lib/edge/sites/site-deletion";
import type { Env } from "@/lib/edge/types";
import { clampString } from "@/lib/edge/utils";
import { OrdinaryEventRulesValidationError } from "@/lib/ordinary-event-rules";
import {
  createProjectSlug,
  getProjectSlug,
  normalizeExplicitProjectSlug,
} from "@/lib/project-slug";
import {
  hasProjectTypeField,
  isWebProjectInput,
  normalizeWebDomain,
} from "@/lib/project-type";
import {
  DEFAULT_SITE_SCRIPT_SETTINGS,
  DEFAULT_SITE_SETTINGS,
} from "@/lib/site-settings";

function database(env: Env) {
  return createAccessDatabaseClient(env.DB);
}

function siteByIdQuery(siteId: string) {
  const sites = scan(schema.sites);
  const matching = filter(sites, eq(sites.columns.id, param(siteId)));
  return limit(
    project(matching, {
      id: matching.columns.id,
      teamId: matching.columns.team_id,
      name: matching.columns.name,
      domain: matching.columns.domain,
      projectSlug: matching.columns.project_slug,
      projectType: matching.columns.project_type,
      publicEnabled: matching.columns.public_enabled,
      publicSlug: matching.columns.public_slug,
    }),
    1,
  );
}
export async function ensureProjectSlugAvailable(
  env: Env,
  teamId: string,
  slug: string,
  excludeSiteId?: string,
): Promise<boolean> {
  const sites = scan(schema.sites);
  const teamMatches = eq(sites.columns.team_id, param(teamId));
  const projectSlugMatches = filter(
    sites,
    and(teamMatches, eq(sites.columns.project_slug, param(slug))),
  );
  const projectSlugRows = excludeSiteId
    ? filter(
        projectSlugMatches,
        neq(projectSlugMatches.columns.id, param(excludeSiteId)),
      )
    : projectSlugMatches;
  const projectSlugRow = await database(env).first(
    compileD1Query(
      limit(project(projectSlugRows, { id: projectSlugRows.columns.id }), 1),
      { tag: "admin.sites.project_slug" },
    ),
  );
  if (projectSlugRow) return false;

  // A slug must not shadow another site ID fallback.
  const idMatches = filter(
    sites,
    and(teamMatches, eq(sites.columns.id, param(slug))),
  );
  const idRows = excludeSiteId
    ? filter(idMatches, neq(idMatches.columns.id, param(excludeSiteId)))
    : idMatches;
  const idRow = await database(env).first(
    compileD1Query(limit(project(idRows, { id: idRows.columns.id }), 1), {
      tag: "admin.sites.project_slug_id",
    }),
  );
  return idRow === null;
}
export async function ensurePublicSlugAvailable(
  env: Env,
  slug: string,
  excludeSiteId?: string,
): Promise<boolean> {
  const sites = scan(schema.sites);
  const slugMatches = eq(sites.columns.public_slug, param(slug));
  const matching = filter(
    sites,
    excludeSiteId
      ? and(slugMatches, neq(sites.columns.id, param(excludeSiteId)))
      : slugMatches,
  );
  const selected = project(matching, { id: matching.columns.id });
  const row = await database(env).first(
    compileD1Query(limit(selected, 1), { tag: "admin.sites.first" }),
  );
  return row === null;
}
export async function createSiteWithDefaultSettings(
  env: Env,
  input: {
    teamId: string;
    name: string;
    domain: string;
    type?: unknown;
    projectType?: unknown;
    publicEnabled: boolean;
    publicSlug: string | null;
  },
): Promise<string> {
  const domain = normalizeWebDomain(input.domain);
  if (!domain || !isWebProjectInput(input)) throw new Error("invalid_input");
  const siteId = crypto.randomUUID();
  const baseSlug = createProjectSlug(input.name, siteId);
  const candidates = [
    baseSlug,
    `${baseSlug}-${siteId.slice(0, 8)}`,
    `${baseSlug}-${siteId}`,
  ];
  let projectSlug = "";
  for (const candidate of candidates) {
    if (await ensureProjectSlugAvailable(env, input.teamId, candidate)) {
      projectSlug = candidate;
      break;
    }
  }
  if (!projectSlug) throw new Error("project_slug_unavailable");

  const insertSite = (slug: string) =>
    database(env).run(
      compileD1Mutation(
        insert(schema.sites, {
          id: siteId,
          team_id: input.teamId,
          name: input.name,
          domain,
          project_slug: slug,
          public_enabled: input.publicEnabled ? 1 : 0,
          public_slug: input.publicEnabled ? input.publicSlug : null,
          created_at: unixepoch(),
          updated_at: unixepoch(),
        }),
        { tag: "admin.sites.insert" },
      ),
    );
  try {
    await insertSite(projectSlug);
  } catch (error) {
    // Resolve a concurrent create that won the same human-readable base slug.
    if (
      await ensureProjectSlugAvailable(env, input.teamId, projectSlug, siteId)
    ) {
      throw error;
    }
    const fallbackCandidates = candidates.slice(1);
    let fallback = "";
    for (const candidate of fallbackCandidates) {
      if (
        await ensureProjectSlugAvailable(env, input.teamId, candidate, siteId)
      ) {
        fallback = candidate;
        break;
      }
    }
    if (!fallback) throw error;
    projectSlug = fallback;
    await insertSite(projectSlug);
  }
  try {
    await upsertSiteScriptSettings(env, siteId, {
      siteDomain: domain,
      settings: { ...DEFAULT_SITE_SCRIPT_SETTINGS, beforeSendEnabled: false },
    });
  } catch (error) {
    await database(env).run(
      compileD1Mutation(
        deleteFrom(schema.sites, (columns) => eq(columns.id, param(siteId))),
        { tag: "admin.sites.compensate_insert" },
      ),
    );
    throw error;
  }
  return siteId;
}
export async function deleteSiteData(env: Env, siteId: string): Promise<void> {
  const client = database(env);
  await fenceDeletedSiteStreams(createDatabaseRuntime(env.DB), [siteId]);
  await fenceDeletedAiRequestSites(env, [siteId]);
  await deleteLegacyEventCopies(createDatabaseRuntime(env.DB), [siteId]);
  for (const mutation of siteDeletionMutations(siteId))
    await client.run(mutation);
  try {
    await deleteSiteScriptSettings(env, siteId);
  } catch {
    // Best effort cleanup for KV-backed settings.
  }
}
export async function handleSitesAdmin(
  req: Request,
  env: Env,
  url: URL,
): Promise<Response> {
  const a = await requireActor(env, req);
  if (a instanceof Response) return a;
  if (req.method === "GET") {
    const teamId = clampString(url.searchParams.get("teamId") || "", 120);
    if (!teamId) return bad("Missing teamId", undefined, req);
    // Admins historically receive an empty list for nonexistent teams. Members
    // retain the management API's empty-scope-means-all semantics.
    const scope = a.isAdmin
      ? undefined
      : await readTeamAccessForIdentity(req, env, teamId, {
          userId: a.user.id,
          systemRole: "user",
        });
    if (scope === null) return forb("Team access denied", undefined, req);
    const allowed = scope?.allowedSiteIds?.length
      ? new Set(scope.allowedSiteIds)
      : null;
    const sites = scan(schema.sites);
    const matching = filter(sites, eq(sites.columns.team_id, param(teamId)));
    const selected = project(matching, {
      id: matching.columns.id,
      teamId: matching.columns.team_id,
      name: matching.columns.name,
      domain: matching.columns.domain,
      projectSlug: matching.columns.project_slug,
      projectType: matching.columns.project_type,
      publicEnabled: matching.columns.public_enabled,
      publicSlug: matching.columns.public_slug,
      createdAt: matching.columns.created_at,
      updatedAt: matching.columns.updated_at,
    });
    const rows = await database(env).all(
      compileD1Query(
        sort(selected, [
          { expression: selected.columns.createdAt, direction: "DESC" },
        ]),
        { tag: "admin.sites.all" },
      ),
    );
    const siteRows = rows.results.map((site) => {
      if (site.id === null) throw new Error("site_row_missing_id");
      return { ...site, id: site.id };
    });
    return jsonResponseFor(req, {
      ok: true,
      data: allowed
        ? siteRows.filter((site) => allowed.has(site.id))
        : siteRows,
    });
  }
  if (req.method === "POST") {
    const body = await parseJson(req);
    const teamId = clampString(String(body.teamId || ""), 120);
    const name = clampString(String(body.name || ""), 120);
    const domain = normalizeWebDomain(body.domain);
    const pub = bool(body.publicEnabled, false);
    const pubSlug = clampString(
      String(body.publicSlug || toSlug(name || domain || `site-${Date.now()}`)),
      120,
    );
    if (!teamId || !name)
      return bad("teamId and name are required", undefined, req);
    if (!isWebProjectInput(body))
      return bad("Only Web projects can be created", undefined, req);
    if (!domain) return bad("A valid Web domain is required", undefined, req);
    if (!(await canManageTeam(env, a, teamId)))
      return forb("Only team owner can create sites", undefined, req);
    if (pub && pubSlug && !(await ensurePublicSlugAvailable(env, pubSlug))) {
      return bad("Public slug already exists", undefined, req);
    }
    const siteId = await createSiteWithDefaultSettings(env, {
      teamId,
      name,
      domain,
      publicEnabled: pub,
      publicSlug: pub ? pubSlug : null,
    });
    const createdSite = await database(env).first(
      compileD1Query(siteByIdQuery(siteId), { tag: "admin.sites.first" }),
    );
    const projectSlug = String(createdSite?.projectSlug ?? "");
    return jsonResponseFor(req, {
      ok: true,
      data: {
        id: siteId,
        teamId,
        name,
        domain,
        projectSlug,
        projectType: createdSite?.projectType ?? "web",
        publicEnabled: pub,
        publicSlug: pub ? pubSlug : "",
      },
    });
  }
  if (req.method === "PATCH") {
    const body = await parseJson(req);
    const siteId = clampString(String(body.siteId || ""), 120);
    const intent = clampString(String(body.intent || ""), 20);
    if (!siteId) return bad("siteId is required", undefined, req);
    const existingRow = await database(env).first(
      compileD1Query(siteByIdQuery(siteId), { tag: "admin.sites.first" }),
    );
    if (!existingRow || existingRow.id === null)
      return nf("Site not found", undefined, req);
    const e = {
      ...existingRow,
      id: existingRow.id,
      teamId: existingRow.teamId ?? "",
      name: existingRow.name ?? "",
      domain: existingRow.domain ?? "",
      projectSlug: existingRow.projectSlug ?? null,
      publicEnabled: existingRow.publicEnabled ?? 0,
      publicSlug: existingRow.publicSlug,
    };
    if (!(await canManageTeam(env, a, e.teamId)))
      return forb("Only team owner can update sites", undefined, req);
    if (hasProjectTypeField(body))
      return bad("Project type is read-only", undefined, req);
    if (intent === "remove") {
      await deleteSiteData(env, siteId);
      return jsonResponseFor(req, {
        ok: true,
        data: { siteId, teamId: e.teamId, removed: true },
      });
    }
    if (intent === "reset_ai_requests") {
      if (!env.AI_REQUESTS_DO)
        return jsonResponseFor(
          req,
          { ok: false, error: "AI request ingestion is unavailable" },
          503,
        );
      const reset = await resetAiRequestData(env, siteId, e.teamId);
      if (!reset) return nf("Site not found", undefined, req);
      return jsonResponseFor(req, { ok: true, data: { siteId, ...reset } });
    }
    if (intent === "retry_ai_hour") {
      const hour = body.hourBucket;
      if (typeof hour !== "number" || !Number.isSafeInteger(hour) || hour < 0)
        return bad("hourBucket must be a UTC hour bucket", undefined, req);
      const retry = await retryAiRequestHour(env, siteId, e.teamId, hour);
      if (retry === "missing")
        return nf("No quarantined AI requests for this hour", undefined, req);
      if (retry === "unavailable")
        return jsonResponseFor(
          req,
          { ok: false, error: "The AI request buffer is unavailable" },
          503,
        );
      return jsonResponseFor(
        req,
        { ok: true, data: { siteId, hourBucket: hour } },
        202,
      );
    }
    const cfSite = { siteId, teamId: e.teamId, domain: e.domain };
    if (intent === "ai_cf_status")
      return jsonResponseFor(req, {
        ok: true,
        data: await cloudflareSiteStatus(env, cfSite),
      });
    if (intent === "ai_cf_disconnect") {
      await detachCloudflareSite(env, cfSite);
      return jsonResponseFor(req, { ok: true, data: { siteId } });
    }
    if (intent === "ai_cf_disable_zone" || intent === "ai_cf_connect") {
      const zoneId = body.zoneId;
      if (typeof zoneId !== "string" || !/^[a-f0-9]{32}$/iu.test(zoneId))
        return bad("A valid Cloudflare Zone ID is required", undefined, req);
      if (intent === "ai_cf_disable_zone") {
        await disableCloudflareZone(env, e.teamId, zoneId.toLowerCase());
        return jsonResponseFor(req, { ok: true, data: { siteId } });
      }
      const token = body.token;
      const hosts = body.hostnames;
      if (
        token !== undefined &&
        (typeof token !== "string" ||
          token.length < 12 ||
          token.length > 512 ||
          /[\s\p{Cc}]/u.test(token))
      )
        return bad("Invalid Cloudflare token", undefined, req);
      if (
        !Array.isArray(hosts) ||
        hosts.length < 1 ||
        hosts.length > 20 ||
        !hosts.every((host): host is string => typeof host === "string")
      )
        return bad(
          "Authorized Cloudflare hostnames are required",
          undefined,
          req,
        );
      try {
        await attachCloudflareSite(env, cfSite, {
          zoneId,
          token,
          hosts,
          primary: body.primary === true,
        });
      } catch (error) {
        if (!(error instanceof CloudflareSyncError)) throw error;
        return jsonResponseFor(
          req,
          { ok: false, error: error.code },
          error.code === "rate_limited"
            ? 429
            : error.code === "stale_binding"
              ? 409
              : 422,
        );
      }
      return jsonResponseFor(req, {
        ok: true,
        data: await cloudflareSiteStatus(env, cfSite),
      });
    }
    const nextTeamId = clampString(String(body.teamId ?? e.teamId), 120);
    if (!nextTeamId) return bad("teamId is required", undefined, req);
    if (nextTeamId !== e.teamId && !(await canManageTeam(env, a, nextTeamId))) {
      return forb("Only team owner can transfer sites", undefined, req);
    }
    const name = clampString(String(body.name ?? e.name), 120);
    const domain =
      body.domain === undefined ? e.domain : normalizeWebDomain(body.domain);
    if (domain === null)
      return bad("A valid Web domain is required", undefined, req);
    const pub = bool(body.publicEnabled, e.publicEnabled === 1);
    const projectSlug =
      body.projectSlug === undefined
        ? e.projectSlug || getProjectSlug(e)
        : normalizeExplicitProjectSlug(String(body.projectSlug ?? ""));
    if (!projectSlug) return bad("Invalid project slug", undefined, req);
    if (
      !(await ensureProjectSlugAvailable(env, nextTeamId, projectSlug, siteId))
    ) {
      return bad("Project slug already exists in this team", undefined, req);
    }
    const pubSlug = clampString(
      String(body.publicSlug ?? e.publicSlug ?? toSlug(name || domain)),
      120,
    );
    if (pub && pubSlug) {
      const available = await ensurePublicSlugAvailable(env, pubSlug, siteId);
      if (!available) return bad("Public slug already exists", undefined, req);
    }
    const siteUpdate = compileD1Mutation(
      update(schema.sites, (columns) => ({
        set: {
          team_id: nextTeamId,
          name,
          domain,
          project_slug: projectSlug,
          public_enabled: pub ? 1 : 0,
          public_slug: pub ? pubSlug : null,
          updated_at: unixepoch(),
          site_version: add(columns.site_version, param(1)),
        },
        where: eq(columns.id, param(siteId)),
      })),
      { tag: "admin.sites.update" },
    );
    if (nextTeamId === e.teamId) {
      await database(env).run(siteUpdate);
    } else {
      // Moving teams: owners outside the new team are treated as departed.
      await database(env).batch([
        siteUpdate,
        ...siteTransferMutations(siteId, nextTeamId),
      ]);
    }
    await upsertSiteScriptSettings(env, siteId, {
      siteDomain: domain,
    });
    return jsonResponseFor(req, {
      ok: true,
      data: {
        id: siteId,
        teamId: nextTeamId,
        name,
        domain,
        projectSlug,
        projectType: e.projectType ?? "web",
        publicEnabled: pub,
        publicSlug: pub ? pubSlug : "",
      },
    });
  }
  return na(req);
}
export async function handleSiteConfigAdmin(
  req: Request,
  env: Env,
  url: URL,
): Promise<Response> {
  const a = await requireActor(env, req);
  if (a instanceof Response) return a;
  if (req.method === "GET") {
    const siteId = clampString(url.searchParams.get("siteId") || "", 120);
    if (!siteId) return bad("Missing siteId", undefined, req);
    if (!(await canReadSite(env, a, siteId)))
      return forb("Site access denied", undefined, req);
    try {
      // Editors save whole plugin sets: never hand them a stale edge copy.
      const settings = await readSiteTrackingConfigDirect(env, siteId);
      return jsonResponseFor(req, {
        ok: true,
        data: settings ?? {
          siteId,
          siteDomain: "",
          allowedHostnames: [],
          ...DEFAULT_SITE_SETTINGS,
        },
      });
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "load_site_config_failed";
      return jsonResponseFor(req, { ok: false, error: message }, 500);
    }
  }
  if (req.method === "POST") {
    const body = await parseJson(req);
    const siteId = clampString(String(body.siteId || ""), 120);
    if (!siteId) return bad("siteId is required", undefined, req);
    if (!(await canManageSite(env, a, siteId)))
      return forb("Only team owner can update site config", undefined, req);
    const cfg = (
      body.config && typeof body.config === "object" ? body.config : {}
    ) as JsonRecord;
    if (
      cfg.pageUrlHookEnabled !== undefined &&
      typeof cfg.pageUrlHookEnabled !== "boolean"
    )
      return jsonResponseFor(
        req,
        { ok: false, error: "Invalid page URL hook setting" },
        422,
      );
    if (
      cfg.beforeSendEnabled !== undefined &&
      typeof cfg.beforeSendEnabled !== "boolean"
    )
      return jsonResponseFor(
        req,
        { ok: false, error: "Invalid beforeSend setting" },
        422,
      );
    if (
      cfg.revenueReportCurrency != null &&
      !isRevenueCurrency(cfg.revenueReportCurrency)
    )
      return jsonResponseFor(
        req,
        { ok: false, error: "Invalid report currency" },
        422,
      );
    // A page opened before an upgrade still sends these. Say so instead of
    // reporting a save that changed nothing.
    if (
      [
        "trackerFeatures",
        "autoTrackOutboundLinks",
        "performanceSampleRate",
        "ignoreDoNotTrack",
      ].some((key) => cfg[key] !== undefined)
    )
      return jsonResponseFor(
        req,
        {
          ok: false,
          error: "InsightFlare was updated. Reload this page and try again.",
        },
        422,
      );
    try {
      const sites = scan(schema.sites);
      const siteRows = filter(sites, eq(sites.columns.id, param(siteId)));
      const siteDomain = project(siteRows, { domain: siteRows.columns.domain });
      const site = await database(env).first(
        compileD1Query(limit(siteDomain, 1), { tag: "admin.sites.first" }),
      );
      if (!site) return nf("Site not found", undefined, req);
      if (cfg.plugins !== undefined && !site.domain.trim()) {
        return jsonResponseFor(
          req,
          { ok: false, error: "Browser plugins require a site domain" },
          422,
        );
      }
      const next = await upsertSiteTrackingConfig(env, siteId, {
        siteDomain: site.domain,
        settings: cfg,
        ...(body.blockingPatch !== undefined
          ? { blockingPatch: body.blockingPatch }
          : {}),
      });
      return jsonResponseFor(req, { ok: true, data: next });
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "save_site_config_failed";
      return jsonResponseFor(
        req,
        { ok: false, error: message },
        error instanceof BlockingRulesValidationError ||
          error instanceof IngestPathRulesValidationError ||
          error instanceof InertQueryRulesError ||
          error instanceof UrlParameterPolicyUnavailableError ||
          error instanceof OrdinaryEventRulesValidationError ||
          error instanceof PluginSettingsError
          ? 422
          : 500,
      );
    }
  }
  return na(req);
}
export async function handleScriptSnippetAdmin(
  req: Request,
  env: Env,
  url: URL,
): Promise<Response> {
  if (req.method !== "GET") return na(req);
  const a = await requireActor(env, req);
  if (a instanceof Response) return a;
  const siteId = clampString(url.searchParams.get("siteId") || "", 120);
  if (!siteId) return bad("Missing siteId", undefined, req);
  if (!(await canReadSite(env, a, siteId)))
    return forb("Site access denied", undefined, req);
  const site = await database(env).first(
    compileD1Query(siteByIdQuery(siteId), { tag: "admin.sites.first" }),
  );
  if (!site) return nf("Site not found", undefined, req);
  if (!site.domain.trim()) {
    return jsonResponseFor(req, {
      ok: true,
      data: { siteId, src: "", snippet: "" },
    });
  }
  const edgeBase = `${url.protocol}//${url.host}`;
  const src = `${edgeBase.replace(/\/$/, "")}/script.js?siteId=${encodeURIComponent(siteId)}`;
  return jsonResponseFor(req, {
    ok: true,
    data: { siteId, src, snippet: `<script defer src="${src}"></script>` },
  });
}
