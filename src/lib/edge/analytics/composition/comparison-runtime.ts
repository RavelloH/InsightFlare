import type { ComparisonRuntime } from "@/lib/edge/analytics/application/comparison-runtime";
import { createComparisonProviders } from "@/lib/edge/analytics/providers/d1/comparison";
import { listTeamSites } from "@/lib/edge/analytics/providers/d1/internal/team";
import type { Env } from "@/lib/edge/types";

export interface ComparisonRuntimeOptions {
  readonly env: Env;
  readonly siteId?: string;
  readonly teamId?: string;
  readonly allowedSiteIds?: readonly string[];
}

/** Binds D1 comparison providers and the matching cost-estimate reader. */
export function createComparisonRuntime(
  options: ComparisonRuntimeOptions,
): ComparisonRuntime {
  const readAuthorizedSiteIds = async () => {
    if (options.siteId) return [options.siteId];
    if (!options.teamId) return [];
    const sites = await listTeamSites(options.env, options.teamId);
    const allowed =
      options.allowedSiteIds === undefined
        ? null
        : new Set(options.allowedSiteIds);
    return sites
      .filter((site) => !allowed || allowed.has(site.id))
      .map((site) => site.id)
      .sort();
  };
  return {
    providers: createComparisonProviders(options),
    readAuthorizedSiteIds,
    readSiteCount: async () =>
      Math.max(1, (await readAuthorizedSiteIds()).length),
  };
}
