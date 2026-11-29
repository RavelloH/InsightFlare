import { useMemo } from "react";
import { useQueries } from "@tanstack/react-query";

import { calculatedParamsSchema } from "@/lib/custom-dashboards/calc/formula";
import type {
  Binding,
  DataSource,
  Slot,
} from "@/lib/custom-dashboards/contract/config";
import { fetchAdminSites } from "@/lib/dashboard-api/client/edge";

export interface CatalogTeam {
  readonly id: string;
  readonly name: string;
}

export interface CatalogSite {
  readonly id: string;
  readonly name: string;
  readonly domain: string;
  readonly teamId: string;
}

export interface SourceCatalog {
  readonly teams: readonly CatalogTeam[];
  readonly sites: readonly CatalogSite[];
  readonly loading: boolean;
  /** The team dashboard's own scope, not the viewer's other memberships. */
  readonly scopeTeamId?: string | null;
  /** Human label for a stored source; unknown ids stay visible as ids. */
  readonly label: (source: DataSource) => string;
}

/** A team-scoped binding must retain its complete source, including fixed
 * calculation operands. Never silently shrink a multi-site aggregate. */
export function bindingSourcesInScope(
  binding: Binding,
  slot: Slot,
  catalog: SourceCatalog,
): boolean {
  if (!catalog.scopeTeamId) return true;
  const ids = new Set(
    catalog.sites
      .filter((site) => site.teamId === catalog.scopeTeamId)
      .map((site) => site.id),
  );
  const allowed = (source: DataSource) =>
    source.type === "team"
      ? source.teamId === catalog.scopeTeamId
      : source.type === "site"
        ? ids.has(source.siteId)
        : source.siteIds.every((id) => ids.has(id));
  if (!allowed(binding.source)) return false;
  if (slot.type?.definitionId !== "calculated") return true;
  const params = calculatedParamsSchema.safeParse(slot.type.semanticParams);
  return (
    params.success &&
    Object.values(params.data.operands).every(
      (operand) =>
        !operand || operand.source === "inherit" || allowed(operand.source),
    )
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
          }),
        ),
      ),
    [results, teams, scopeTeamId],
  );
  const loading = results.some(
    (result) => result.isPending || (Boolean(scopeTeamId) && result.isFetching),
  );
  return useMemo(() => {
    const siteNames = new Map(sites.map((site) => [site.id, site.name]));
    const teamNames = new Map(teams.map((team) => [team.id, team.name]));
    return {
      teams,
      sites,
      loading,
      scopeTeamId,
      label: (source) => {
        if (source.type === "site")
          return siteNames.get(source.siteId) ?? source.siteId;
        if (source.type === "team")
          return teamNames.get(source.teamId) ?? source.teamId;
        return source.siteIds.map((id) => siteNames.get(id) ?? id).join(" + ");
      },
    };
  }, [loading, sites, teams, scopeTeamId]);
}
