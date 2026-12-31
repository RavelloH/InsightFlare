import { useMemo } from "react";
import { useQueries } from "@tanstack/react-query";

import type { DataSource } from "@/lib/custom-dashboards/contract/config";
import { fetchAdminSites } from "@/lib/dashboard-api/client/edge";
import { getProjectSlug } from "@/lib/project-slug";

export interface CatalogTeam {
  readonly id: string;
  readonly name: string;
}

export interface CatalogSite {
  readonly id: string;
  readonly name: string;
  readonly domain: string;
  readonly teamId: string;
  /** Its part of the address. */
  readonly slug?: string;
}

export interface SourceCatalog {
  readonly teams: readonly CatalogTeam[];
  readonly sites: readonly CatalogSite[];
  readonly loading: boolean;
  /** Authoring must not restore a draft from an unavailable scoped catalog. */
  readonly unavailable?: boolean;
  /** The team dashboard's own scope, not the viewer's other memberships. */
  readonly scopeTeamId?: string | null;
  /** Human label for a stored source; unknown ids stay visible as ids. */
  readonly label: (source: DataSource) => string;
}

/** Display names by site ID, one-to-one: two sites that share a name are
 * told apart by domain, then by ID, so a chart never merges them. */
export function uniqueSiteNames(
  sites: readonly CatalogSite[],
): ReadonlyMap<string, string> {
  const count = (names: readonly string[]) => {
    const seen = new Map<string, number>();
    for (const name of names) seen.set(name, (seen.get(name) ?? 0) + 1);
    return seen;
  };
  const named = count(sites.map(({ name }) => name));
  const label = ({ name, domain }: CatalogSite) =>
    (named.get(name) ?? 0) > 1 && domain && domain !== name
      ? `${name} · ${domain}`
      : name;
  const labelled = count(sites.map(label));
  return new Map(
    sites.map((site) => {
      const text = label(site);
      return [
        site.id,
        (labelled.get(text) ?? 0) > 1 ? `${text} · ${site.id}` : text,
      ];
    }),
  );
}

/**
 * Sites the viewer can read, grouped by team. Personal dashboards pass every
 * team the user belongs to; team dashboards pass only their own team. The
 * admin sites API applies the member's site restrictions.
 */
export function useSourceCatalog(
  userId: string,
  teams: readonly CatalogTeam[],
  scopeTeamId: string | null = null,
): SourceCatalog {
  const results = useQueries({
    queries: teams.map((team) => ({
      queryKey: ["custom-dashboard", "sites", userId, team.id],
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        fetchAdminSites(team.id, { signal }),
      staleTime: scopeTeamId ? 0 : 5 * 60_000,
    })),
  });
  const sites = useMemo(
    () =>
      results.flatMap((result, index) =>
        (scopeTeamId && result.isError ? [] : (result.data ?? [])).map(
          (site) => ({
            id: site.id,
            name: site.name || site.domain,
            domain: site.domain,
            teamId: teams[index]?.id ?? "",
            slug: getProjectSlug(site),
          }),
        ),
      ),
    [results, teams, scopeTeamId],
  );
  const loading = results.some(
    (result) => result.isPending || (Boolean(scopeTeamId) && result.isFetching),
  );
  const unavailable =
    Boolean(scopeTeamId) && results.some((result) => result.isError);
  return useMemo(() => {
    const siteNames = new Map(sites.map((site) => [site.id, site.name]));
    const teamNames = new Map(teams.map((team) => [team.id, team.name]));
    return {
      teams,
      sites,
      loading,
      unavailable,
      scopeTeamId,
      label: (source) => {
        if (source.type === "site")
          return siteNames.get(source.siteId) ?? source.siteId;
        if (source.type === "team")
          return teamNames.get(source.teamId) ?? source.teamId;
        return source.siteIds.map((id) => siteNames.get(id) ?? id).join(" + ");
      },
    };
  }, [loading, unavailable, sites, teams, scopeTeamId]);
}
