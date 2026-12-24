import {
  and,
  compileD1Query,
  eq,
  filter,
  inList,
  param,
  project,
  scan,
} from "@/lib/db";
import { schema } from "@/lib/db/schema";
import { createAccessDatabaseClient } from "@/lib/edge/runtime/d1-overload";
import type { Env } from "@/lib/edge/types";
import { clampString } from "@/lib/edge/utils";

const MAX_SITE_IDS_WITH_TEAM_BINDING = 99;

function database(env: Pick<Env, "DB">) {
  return createAccessDatabaseClient(env.DB);
}

function safeJsonArray(input: string): unknown[] {
  try {
    const parsed = JSON.parse(input) as unknown;
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function normalizeMemberSiteIds(input: unknown): string[] {
  const raw = Array.isArray(input) ? input : [];
  const out: string[] = [];
  for (const value of raw) {
    const siteId = clampString(String(value || "").trim(), 120);
    if (!siteId || out.includes(siteId)) continue;
    out.push(siteId);
  }
  return out;
}

export function parseMemberSiteIdsJson(input: unknown): string[] {
  if (typeof input === "string")
    return normalizeMemberSiteIds(safeJsonArray(input));
  return normalizeMemberSiteIds(input);
}

export function serializeMemberSiteIds(siteIds: string[]): string {
  return JSON.stringify(normalizeMemberSiteIds(siteIds));
}

export function hasFullMemberSiteAccess(siteIds: string[]): boolean {
  return siteIds.length === 0;
}

export function canAccessMemberSite(
  siteIds: string[],
  siteId: string,
): boolean {
  return hasFullMemberSiteAccess(siteIds) || siteIds.includes(siteId);
}

export function memberSiteIdsFromInvitePayload(
  payload: Record<string, unknown>,
): string[] {
  if (Array.isArray(payload.siteIds)) {
    return normalizeMemberSiteIds(payload.siteIds);
  }

  const siteAccess =
    payload.siteAccess &&
    typeof payload.siteAccess === "object" &&
    !Array.isArray(payload.siteAccess)
      ? (payload.siteAccess as Record<string, unknown>)
      : null;

  if (!siteAccess) return [];
  if (Array.isArray(siteAccess.siteIds)) {
    return normalizeMemberSiteIds(siteAccess.siteIds);
  }
  return [];
}

/** The one team every listed site belongs to, or null. Membership only: the
 * caller still has to authorize the viewer for that team. */
export async function readSiteSetTeam(
  env: Env,
  siteIds: readonly string[],
): Promise<string | null> {
  const teams = new Set<string | null>();
  const client = database(env);
  for (
    let index = 0;
    index < siteIds.length;
    index += MAX_SITE_IDS_WITH_TEAM_BINDING
  ) {
    const chunk = siteIds.slice(index, index + MAX_SITE_IDS_WITH_TEAM_BINDING);
    const sites = scan(schema.sites);
    const matching = filter(sites, inList(sites.columns.id, chunk));
    const rows = await client.all(
      compileD1Query(project(matching, { teamId: matching.columns.team_id }), {
        tag: "auth.sites.all",
      }),
    );
    if (rows.results.length !== chunk.length) return null;
    for (const { teamId } of rows.results) teams.add(teamId);
  }
  const [team] = teams;
  return teams.size === 1 ? (team ?? null) : null;
}

export async function assertSitesBelongToTeam(
  env: Env,
  teamId: string,
  siteIds: string[],
): Promise<boolean> {
  if (siteIds.length === 0) return true;
  if (new Set(siteIds).size !== siteIds.length) return false;

  const client = database(env);
  let matchingSiteIds = 0;
  for (
    let index = 0;
    index < siteIds.length;
    index += MAX_SITE_IDS_WITH_TEAM_BINDING
  ) {
    const chunk = siteIds.slice(index, index + MAX_SITE_IDS_WITH_TEAM_BINDING);
    const sites = scan(schema.sites);
    const matchingSites = filter(
      sites,
      and(
        eq(sites.columns.team_id, param(teamId)),
        inList(sites.columns.id, chunk),
      ),
    );
    const rows = await client.all(
      compileD1Query(project(matchingSites, { id: matchingSites.columns.id }), {
        tag: "auth.sites.all",
      }),
    );
    matchingSiteIds += rows.results.length;
  }
  return matchingSiteIds === siteIds.length;
}
