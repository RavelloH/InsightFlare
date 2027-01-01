import { createDatabaseRuntime } from "@/lib/db";
import {
  EVENT_KEY_FILTER_SCOPE,
  PLACES_FILTER_SCOPE,
} from "@/lib/edge/analytics/contract/filter-access";
import {
  canAccessMemberSite,
  parseMemberSiteIdsJson,
} from "@/lib/edge/auth/member-site-access";
import type { OAuthPrincipal } from "@/lib/edge/auth/principal";
import { repeatRefusedReads } from "@/lib/edge/runtime/d1-overload";
import type { Env } from "@/lib/edge/types";

/** A project that the user of a conversation may read. */
export interface AgentSite {
  id: string;
  name: string;
  domain: string;
  teamId: string;
  teamName: string;
  /** Whether the user may add goals, funnels and annotations. */
  canManage: boolean;
}

/** Statistics only: nothing that names a visitor, and nothing that writes. */
const AGENT_SCOPES = [
  "analytics:read",
  "analysis:read",
  "event_schema:read",
  EVENT_KEY_FILTER_SCOPE,
] as const;
/** Event properties, regions and cities, once an administrator shares them. */
const DETAIL_SCOPES = ["analytics_detail:read", PLACES_FILTER_SCOPE] as const;

/**
 * What the user may read now, by the rules of the dashboard. A conversation
 * can run long after it was asked, so this is read again for every question
 * and tool call. Null when the account is gone.
 */
export async function readAgentSites(
  env: Env,
  userId: string,
): Promise<AgentSite[] | null> {
  const db = repeatRefusedReads(createDatabaseRuntime(env.DB));
  const user = await db.first<{ systemRole: string }>({
    sql: "SELECT system_role AS systemRole FROM users WHERE id = ?",
    bindings: [userId],
    tag: "ai.agent.user",
  });
  if (!user) return null;
  const isAdmin = user.systemRole === "admin";
  const { results } = await db.all<
    Omit<AgentSite, "canManage"> & {
      ownerUserId: string;
      role: string | null;
      siteIdsJson: string | null;
    }
  >({
    sql: `SELECT s.id, s.name, s.domain, t.id AS teamId, t.name AS teamName,
        t.owner_user_id AS ownerUserId, m.role, m.site_ids_json AS siteIdsJson
      FROM sites s JOIN teams t ON t.id = s.team_id
      LEFT JOIN team_members m ON m.team_id = t.id AND m.user_id = ?1
      WHERE ?2 = 1 OR t.owner_user_id = ?1 OR m.user_id IS NOT NULL
      ORDER BY t.name, s.name, s.id`,
    bindings: [userId, Number(isAdmin)],
    tag: "ai.agent.sites",
  });
  return results
    .map(({ ownerUserId, role, siteIdsJson, ...site }) => ({
      ...site,
      siteIdsJson,
      canManage:
        isAdmin ||
        ownerUserId === userId ||
        role === "owner" ||
        role === "admin",
    }))
    .filter(
      ({ canManage, siteIdsJson, id }) =>
        canManage ||
        canAccessMemberSite(parseMemberSiteIdsJson(siteIdsJson), id),
    )
    .map(({ siteIdsJson: _, ...site }) => site);
}

/**
 * The query core knows keys and OAuth grants. A conversation takes the shape
 * of a grant, because a grant without sites reads nothing, while a key without
 * sites reads the whole team.
 */
export function agentPrincipal(
  userId: string,
  teamId: string,
  sites: readonly AgentSite[],
  details: boolean,
): OAuthPrincipal {
  return {
    kind: "oauth",
    userId,
    grantId: `conversation:${userId}`,
    teamId,
    siteIds: sites.filter((s) => s.teamId === teamId).map((s) => s.id),
    scopes: [...AGENT_SCOPES, ...(details ? DETAIL_SCOPES : [])],
  };
}
