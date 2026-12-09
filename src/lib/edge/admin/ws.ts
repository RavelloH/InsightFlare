import {
  and,
  compileD1Query,
  createD1DatabaseClient,
  eq,
  filter,
  join,
  limit,
  param,
  project,
  scan,
} from "@/lib/db";
import { schema } from "@/lib/db/schema";
import {
  canAccessMemberSite,
  parseMemberSiteIdsJson,
} from "@/lib/edge/auth/member-site-access";
import {
  type EdgeSessionClaims,
  requireSession,
} from "@/lib/edge/auth/session-auth";
import {
  isRealtimeUserId,
  REALTIME_LEASE_HEADER,
  REALTIME_LEASE_MAX_MS,
  REALTIME_USER_HEADER,
} from "@/lib/edge/ingest/websocket-support";
import { appNow } from "@/lib/edge/runtime/e2e-clock";
import type { Env } from "@/lib/edge/types";
import { dashboardSessionSecret } from "@/lib/secrets";
async function canSessionReadSite(
  env: Env,
  session: EdgeSessionClaims,
  siteId: string,
): Promise<boolean> {
  const sites = scan(schema.sites);
  const client = createD1DatabaseClient(env.DB);

  const teams = scan(schema.teams);
  const members = scan(schema.team_members);
  const siteTeams = join(
    sites,
    teams,
    eq(sites.columns.team_id, teams.columns.id),
    "inner",
  );
  const siteTeamMembers = join(
    siteTeams,
    members,
    and(
      eq(siteTeams.columns.left_team_id, members.columns.team_id),
      eq(members.columns.user_id, param(session.userId)),
    ),
    "left",
  );
  // Require a current account row and role in the same indexed statement.
  // A still-signed admin token must not survive deletion or demotion.
  const users = scan(schema.users);
  const siteAccess = join(
    siteTeamMembers,
    users,
    eq(users.columns.id, param(session.userId)),
    "inner",
  );
  const matchingPrivateSites = filter(
    siteAccess,
    eq(siteAccess.columns.left_left_left_id, param(siteId)),
  );
  const privateSiteQuery = limit(
    project(matchingPrivateSites, {
      id: matchingPrivateSites.columns.left_left_left_id,
      ownerUserId: matchingPrivateSites.columns.left_left_right_owner_user_id,
      role: matchingPrivateSites.columns.left_right_role,
      siteIdsJson: matchingPrivateSites.columns.left_right_site_ids_json,
      systemRole: matchingPrivateSites.columns.right_system_role,
    }),
    1,
  );
  const site = await client.first(
    compileD1Query(privateSiteQuery, { tag: "admin.sites.first" }),
  );

  if (!site?.id || (site.systemRole !== "admin" && site.systemRole !== "user"))
    return false;
  if (session.systemRole === "admin" && site.systemRole === "admin")
    return true;
  if (site.ownerUserId === session.userId) return true;
  if (site.role === "owner" || site.role === "admin") return true;
  if (!site.role) return false;
  return canAccessMemberSite(parseMemberSiteIdsJson(site.siteIdsJson), siteId);
}
export async function handleAdminWs(
  request: Request,
  env: Env,
): Promise<Response> {
  if (!(await dashboardSessionSecret(env))) {
    return new Response("Service unavailable", { status: 503 });
  }

  const session = await requireSession(request, env);
  if (!session || !isRealtimeUserId(session.userId)) {
    return new Response("Unauthorized", { status: 401 });
  }

  const incomingUrl = new URL(request.url);
  const siteId = incomingUrl.searchParams.get("siteId");
  if (!siteId) {
    return new Response("siteId is required", { status: 400 });
  }

  const allowed = await canSessionReadSite(env, session, siteId);
  if (!allowed) {
    return new Response("Forbidden", { status: 403 });
  }

  const doId = env.INGEST_DO.idFromName(siteId);
  const stub = env.INGEST_DO.get(doId);
  const forwardUrl = "https://ingest.internal/ws" + incomingUrl.search;
  // The lease is minted only after the current authorization check. Never
  // forward a caller-supplied value. A token expiry is an upper bound too.
  const remaining = Number(session.exp) * 1000 - appNow();
  if (remaining <= 0) return new Response("Unauthorized", { status: 401 });
  const forwarded = new Request(forwardUrl, request);
  forwarded.headers.set(REALTIME_USER_HEADER, session.userId);
  forwarded.headers.set(
    REALTIME_LEASE_HEADER,
    String(Date.now() + Math.min(remaining, REALTIME_LEASE_MAX_MS)),
  );
  return stub.fetch(forwarded);
}
