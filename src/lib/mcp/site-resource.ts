import {
  CreateSiteInputSchema,
  UpdatePrivacySettingsBodySchema,
  UpdateSiteBodySchema,
  UpdateTrackingSettingsBodySchema,
} from "@/lib/api-v1/contract/resources";
import {
  createResourceApplicationService,
  privacySettings,
  resolvePrivacyTrackingStrength,
  siteVersion,
  trackingPlugins,
  trackingSettings,
} from "@/lib/api-v1/resources/application-service";
import { BLOCKING_FIELD_IDS, parseBlockingRules } from "@/lib/blocking";
import { createDatabaseRuntime } from "@/lib/db";
import { ensurePublicSlugAvailable } from "@/lib/edge/admin/sites/handler";
import {
  previewSiteTrackingConfig,
  readSiteTrackingConfigDirect,
  readSiteTrackingConfigVersioned,
  upsertSiteTrackingConfig,
  upsertSiteTrackingConfigVersioned,
} from "@/lib/edge/sites/settings-store";
import type { Env } from "@/lib/edge/types";
import { canonicalOrigin } from "@/lib/instance-origin";
import type { ResolvedGrantAccess } from "@/lib/oauth/grant-access";
import { createProjectSlug } from "@/lib/project-slug";
import { previewChanges } from "@/lib/resources/mutation/preview";
import { createWithReceipt } from "@/lib/resources/mutation/receipts";
import { assertExpectedVersion } from "@/lib/resources/mutation/version";
import {
  normalizeSiteDomain,
  normalizeSiteScriptSettings,
} from "@/lib/site-settings";

import { mcpResourceNotFoundError } from "./errors";

const previewMetadata = {
  validation: "configuration_only",
  versionReserved: false,
  analyticsExecuted: false,
  testTrafficSent: false,
} as const;

function siteContext(principal: ResolvedGrantAccess, siteId: string) {
  if (!principal.siteIds.includes(siteId)) throw Error("denied");
  return { teamId: principal.teamId, siteIds: [siteId] };
}

function siteIdFromDigest(digest: string): string {
  const chars = digest.slice(0, 32).split("");
  chars[12] = "4";
  chars[16] = ((Number.parseInt(chars[16]!, 16) & 3) | 8).toString(16);
  const value = chars.join("");
  return [
    value.slice(0, 8),
    value.slice(8, 12),
    value.slice(12, 16),
    value.slice(16, 20),
    value.slice(20, 32),
  ].join("-");
}

async function getCreatedSite(
  env: Env,
  principal: ResolvedGrantAccess,
  siteId: string,
  signal: AbortSignal,
) {
  const result = await createResourceApplicationService(env).execute(
    { teamId: principal.teamId, siteIds: [] },
    "sites.get",
    { siteId },
    { signal },
  );
  if (!result.ok) throw Error("conflict");
  const revision = await createDatabaseRuntime(env.DB).first<{
    site_version: number;
  }>({
    sql: "SELECT site_version FROM sites WHERE id=? AND team_id=?",
    bindings: [siteId, principal.teamId],
    tag: "mcp.site_create.version",
  });
  if (!revision) throw Error("conflict");
  return {
    data: result.value,
    version: await siteVersion(result.value, revision.site_version),
  };
}

export async function createManagedSite(
  env: Env,
  principal: ResolvedGrantAccess,
  input: {
    data: unknown;
    idempotencyKey?: string;
    dryRun: boolean;
  },
  signal: AbortSignal,
) {
  if (
    principal.siteIds.length !== 0 ||
    !principal.scopes.includes("site:write")
  )
    throw Error("denied");
  const data = CreateSiteInputSchema.parse(input.data);
  const publicSlug = data.publicEnabled ? (data.publicSlug ?? null) : null;
  if (input.dryRun) {
    if (publicSlug && !(await ensurePublicSlugAvailable(env, publicSlug)))
      throw Error("conflict");
    return {
      valid: true,
      executed: false,
      preview: {
        action: "create",
        site: {
          type: data.type ?? "web",
          name: data.name,
          domain: data.domain,
          effectiveTrackingHost: normalizeSiteDomain(data.domain),
          publicEnabled: data.publicEnabled,
          publicSlug,
        },
        ...previewMetadata,
      },
    };
  }
  if (!input.idempotencyKey) throw Error("invalid_input");
  if (signal.aborted) throw Error("cancelled");

  const db = createDatabaseRuntime(env.DB);
  const payload = {
    name: data.name,
    domain: data.domain,
    publicEnabled: data.publicEnabled,
    publicSlug,
  };
  const siteId = await createWithReceipt(
    db,
    {
      grantId: principal.grantId,
      siteId: null,
      scopeKey: "team:" + principal.teamId,
      kind: "site",
      key: input.idempotencyKey,
    },
    payload,
    (id) => {
      // Choose a stable, unshadowed path in the same statement as the receipt's
      // insert. A retry must not change the existing site's private slug.
      const baseSlug = createProjectSlug(data.name, id);
      return {
        sql: [
          "INSERT INTO sites(id,team_id,name,domain,public_enabled,public_slug,project_slug,created_at,updated_at)",
          "SELECT ?,?,?,?,?,?,candidate.slug,unixepoch(),unixepoch()",
          "FROM (SELECT ? AS slug, 1 AS priority UNION ALL SELECT ?, 2 UNION ALL SELECT ?, 3) AS candidate",
          "WHERE NOT EXISTS (SELECT 1 FROM sites WHERE team_id=? AND project_slug=candidate.slug)",
          "AND NOT EXISTS (SELECT 1 FROM sites WHERE team_id=? AND id=candidate.slug)",
          "ORDER BY candidate.priority LIMIT 1",
        ].join(" "),
        bindings: [
          id,
          principal.teamId,
          data.name,
          data.domain,
          data.publicEnabled ? 1 : 0,
          publicSlug,
          baseSlug,
          baseSlug + "-" + id.slice(0, 8),
          baseSlug + "-" + id,
          principal.teamId,
          principal.teamId,
        ],
        tag: "mcp.site_create.insert",
      };
    },
    {
      resourceId: siteIdFromDigest,
      mapCreateError: async (error) => {
        if (publicSlug && !(await ensurePublicSlugAvailable(env, publicSlug)))
          throw Error("conflict");
        throw error;
      },
      initialize: async (id) => {
        const site = await db.first<{ domain: string }>({
          sql: "SELECT domain FROM sites WHERE id=? AND team_id=?",
          bindings: [id, principal.teamId],
          tag: "mcp.site_create.verify",
        });
        if (!site) throw Error("conflict");
        const settings = await readSiteTrackingConfigDirect(env, id);
        if (!settings) {
          await upsertSiteTrackingConfig(env, id, {
            siteDomain: site.domain,
          });
        }
      },
    },
  );
  return getCreatedSite(env, principal, siteId, signal);
}

export async function readManagedSite(
  env: Env,
  principal: ResolvedGrantAccess,
  siteId: string,
  signal: AbortSignal,
) {
  const result = await createResourceApplicationService(env).execute(
    siteContext(principal, siteId),
    "sites.get",
    { siteId },
    { signal },
  );
  if (!result.ok)
    throw result.error.code === "not_found"
      ? mcpResourceNotFoundError()
      : Error("unavailable");
  const revision = await createDatabaseRuntime(env.DB).first<{
    site_version: number;
  }>({
    sql: "SELECT site_version FROM sites WHERE id=? AND team_id=?",
    bindings: [siteId, principal.teamId],
    tag: "mcp.site_read.version",
  });
  if (!revision) throw mcpResourceNotFoundError();
  return {
    data: result.value,
    version: await siteVersion(result.value, revision.site_version),
  };
}

export async function updateManagedSite(
  env: Env,
  principal: ResolvedGrantAccess,
  siteId: string,
  input: {
    id: string;
    data: unknown;
    expectedVersion: string;
    dryRun: boolean;
  },
  signal: AbortSignal,
) {
  const data = UpdateSiteBodySchema.parse(input.data);
  if (input.id !== siteId) throw Error("invalid_input");
  if (!principal.scopes.includes("site:write")) throw Error("denied");
  const current = await readManagedSite(env, principal, siteId, signal);
  assertExpectedVersion(input.expectedVersion, current.version);
  if (input.dryRun) {
    const enabled = data.publicEnabled ?? current.data.sharing.publicEnabled;
    const slug = enabled
      ? (data.publicSlug ?? current.data.sharing.publicSlug)
      : null;
    if (slug && !(await ensurePublicSlugAvailable(env, slug, siteId)))
      throw Error("conflict");
    const before = {
      name: current.data.name,
      domain: current.data.domain,
      publicEnabled: current.data.sharing.publicEnabled,
      publicSlug: current.data.sharing.publicSlug,
    };
    const after = {
      ...before,
      ...data,
      publicEnabled: enabled,
      publicSlug: slug,
    };
    return {
      valid: true,
      executed: false,
      version: current.version,
      preview: {
        changes: previewChanges(before, after),
        effectiveTrackingHost: normalizeSiteDomain(after.domain),
        ...previewMetadata,
      },
    };
  }
  const result = await createResourceApplicationService(env).execute(
    {
      ...siteContext(principal, siteId),
      expectedSiteVersion: input.expectedVersion,
    },
    "sites.update",
    { siteId, ...data },
    { signal },
  );
  if (!result.ok)
    throw Error(result.error.code === "conflict" ? "conflict" : "unavailable");
  return readManagedSite(env, principal, siteId, signal);
}

function blockingSettings(config: unknown) {
  const parsed = parseBlockingRules(config);
  return {
    valid: parsed.ok,
    fields: Object.fromEntries(
      BLOCKING_FIELD_IDS.map((field) => [
        field,
        {
          source: parsed.fields[field].source,
          lines: parsed.fields[field].lines,
        },
      ]),
    ),
    errors: parsed.errors,
  };
}

export async function readTrackingSettings(
  env: Env,
  principal: ResolvedGrantAccess,
  siteId: string,
) {
  siteContext(principal, siteId);
  const current = await readSiteTrackingConfigVersioned(env, siteId);
  if (!current.data) return current;
  const normalized = normalizeSiteScriptSettings(current.data);
  return {
    data: {
      tracking: trackingSettings(current.data, current.data.siteDomain),
      privacy: privacySettings(normalized, { includeDetails: true }),
      blocking: blockingSettings(current.data),
    },
    version: current.version,
  };
}

export async function updateTrackingSettings(
  env: Env,
  principal: ResolvedGrantAccess,
  siteId: string,
  input: {
    id: string;
    type: "tracking" | "privacy" | "blocking";
    data: unknown;
    expectedVersion: string;
    dryRun: boolean;
  },
  signal?: AbortSignal,
) {
  siteContext(principal, siteId);
  if (input.id !== siteId) throw Error("invalid_input");
  if (!principal.scopes.includes("tracking:write")) throw Error("denied");
  const current = await readSiteTrackingConfigVersioned(env, siteId);
  if (!current.data) throw Error("conflict");
  assertExpectedVersion(input.expectedVersion, current.version);
  if (signal?.aborted) throw Error("cancelled");

  function previewSettings(
    patch: {
      siteDomain?: unknown;
      settings?: unknown;
      blockingPatch?: unknown;
    },
    relatedChanges?: readonly string[],
  ) {
    const before = current.data!;
    const after = previewSiteTrackingConfig(siteId, before, patch);
    const publicSettings = (config: typeof before) => ({
      ...trackingSettings(config, config.siteDomain),
      ...privacySettings(normalizeSiteScriptSettings(config), {
        includeDetails: true,
      }),
      blocking: blockingSettings(config).fields,
    });
    return {
      valid: true,
      executed: false,
      version: current.version,
      preview: {
        changes: previewChanges(publicSettings(before), publicSettings(after)),
        ...previewMetadata,
        consistency: "best_effort",
        effectiveSettings: publicSettings(after),
        application: "after_successful_save_and_script_refresh",
        ...(relatedChanges && relatedChanges.length > 0
          ? { relatedChanges: [...relatedChanges] }
          : {}),
      },
    };
  }
  if (input.type === "blocking") {
    // Use exactly the Web settings rule parser. Do not silently truncate,
    // flatten or reinterpret rule layers.
    try {
      previewSiteTrackingConfig(siteId, current.data, {
        blockingPatch: input.data,
      });
    } catch {
      throw Error("validation_failed");
    }
    if (input.dryRun) return previewSettings({ blockingPatch: input.data });
    const next = await upsertSiteTrackingConfigVersioned(
      env,
      siteId,
      { blockingPatch: input.data },
      input.expectedVersion,
    );
    return { data: blockingSettings(next.data), version: next.version };
  }

  if (input.type === "tracking") {
    const data = UpdateTrackingSettingsBodySchema.parse(input.data);
    const rules = parseBlockingRules(current.data);
    if (
      data.allowedDomains !== undefined &&
      data.allowedDomains[0] !== current.data.siteDomain
    )
      throw Error("invalid_input");
    if (
      (data.allowedDomains !== undefined &&
        rules.fields.domains.source === "versioned") ||
      (data.excludedPaths !== undefined &&
        rules.fields.paths.source === "versioned")
    )
      throw Error("invalid_input");
    if (signal?.aborted) throw Error("cancelled");
    const settings: Record<string, unknown> = {};
    if (data.trackQuery !== undefined)
      settings.trackQueryParams = data.trackQuery;
    if (data.trackHash !== undefined) settings.trackHash = data.trackHash;
    if (data.trackingStrength !== undefined)
      settings.trackingStrength = data.trackingStrength;
    if (data.allowedDomains !== undefined)
      settings.domainWhitelist = data.allowedDomains.slice(1);
    if (data.excludedPaths !== undefined)
      settings.pathBlacklist = data.excludedPaths;
    settings.plugins = trackingPlugins(data);
    try {
      previewSiteTrackingConfig(siteId, current.data, { settings });
    } catch {
      throw Error("validation_failed");
    }
    if (input.dryRun)
      return previewSettings({ siteDomain: current.data.siteDomain, settings });
    const next = await upsertSiteTrackingConfigVersioned(
      env,
      siteId,
      { siteDomain: current.data.siteDomain, settings },
      input.expectedVersion,
    );
    return {
      data: trackingSettings(next.data, next.data.siteDomain),
      version: next.version,
    };
  }

  const data = UpdatePrivacySettingsBodySchema.parse(input.data);
  if (signal?.aborted) throw Error("cancelled");
  const settings: Record<string, unknown> = {};
  if (data.respectDoNotTrack !== undefined)
    settings.respectPrivacySignals = data.respectDoNotTrack;
  const currentPrivacy = normalizeSiteScriptSettings(current.data);
  const nextTrackingStrength = resolvePrivacyTrackingStrength(
    currentPrivacy.trackingStrength,
    data,
  );
  if (nextTrackingStrength !== undefined)
    settings.trackingStrength = nextTrackingStrength;
  if (input.dryRun)
    return previewSettings(
      { siteDomain: current.data.siteDomain, settings },
      data.euMode !== undefined
        ? ["eu_mode_selects_tracking_strength"]
        : undefined,
    );
  const next = await upsertSiteTrackingConfigVersioned(
    env,
    siteId,
    { siteDomain: current.data.siteDomain, settings },
    input.expectedVersion,
  );
  return {
    data: privacySettings(normalizeSiteScriptSettings(next.data), {
      includeDetails: true,
    }),
    version: next.version,
  };
}

export async function readTrackingSetup(
  env: Env,
  principal: ResolvedGrantAccess,
  siteId: string,
  origin: string,
  signal: AbortSignal,
) {
  if (!canonicalOrigin(origin)) throw Error("unavailable");
  const result = await createResourceApplicationService(env).execute(
    siteContext(principal, siteId),
    "settings.trackingScript.get",
    { siteId, origin },
    { signal },
  );
  if (!result.ok)
    throw result.error.code === "not_found"
      ? mcpResourceNotFoundError()
      : Error("unavailable");
  return { data: { type: "script", ...result.value } };
}
