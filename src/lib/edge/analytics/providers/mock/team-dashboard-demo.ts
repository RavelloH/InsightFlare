import "@tanstack/react-start/server-only";

import {
  getDemoSites,
  getDemoTeams,
  getDemoUser,
} from "@/lib/demo/admin/users";
import { readDemoTeamDashboardData } from "@/lib/demo/runtime/team-query";
import type { TeamDashboardQueryResult } from "@/lib/edge/analytics/providers/d1/internal/team";
import type {
  ReadTeamDashboardInput,
  ResolveTeamDashboardScopeInput,
  TeamDashboardScope,
} from "@/lib/edge/analytics/providers/d1/operations/team-dashboard";
import type { EdgeSessionClaims } from "@/lib/edge/auth/session-auth";
function demoSession(): EdgeSessionClaims {
  const user = getDemoUser();
  return {
    userId: user.id,
    username: user.username,
    displayName: user.name,
    systemRole: user.systemRole,
    // Demo sessions are build-scoped rather than credential-scoped.
    exp: Number.MAX_SAFE_INTEGER,
  };
}
export async function resolveDemoDashboardSession(
  _request: Request,
): Promise<EdgeSessionClaims> {
  return demoSession();
}
export async function resolveDemoTeamDashboardScope(
  input: ResolveTeamDashboardScopeInput,
): Promise<TeamDashboardScope | Response> {
  const session = input.session ?? demoSession();
  const team = getDemoTeams().find(
    (candidate) => candidate.id === input.teamId,
  );
  if (!team) return new Response("Not found", { status: 404 });

  return {
    session,
    teamId: team.id,
    allowedSiteIds: getDemoSites(team.id).map((site) => site.id),
  };
}
export async function readDemoTeamDashboard(
  input: ReadTeamDashboardInput,
): Promise<TeamDashboardQueryResult> {
  return readDemoTeamDashboardData(input);
}
