import { Hono } from "hono";
import { z } from "zod";

import { canAccessMemberSite } from "@/lib/edge/auth/member-site-access";
import { readTeamAccessForIdentity } from "@/lib/edge/auth/site-access";
import {
  listInsights,
  readInsightGoalNames,
  readInsightSitesOfTeams,
} from "@/lib/edge/insights/insight-store";
import type { AppEnv } from "@/lib/hono/types";
import { requestUrl } from "@/lib/hono/utils/context";
import type { InsightFeed } from "@/lib/insights/api";
import { demoInsightFeed } from "@/lib/insights/demo";
import { bad, jsonResponseFor, nf } from "@/lib/response";

import { insightListSchema } from "./insights";

const isDemoBuild = import.meta.env.VITE_DEMO_MODE === "1";
const MAX_TEAMS = 20;

const feedSchema = insightListSchema.extend({
  siteId: z.string().min(1).max(120).optional(),
  current: z
    .literal("1")
    .transform(() => true)
    .optional(),
});

/** Insights of several sites; every team is checked on its own. */
export const privateInsightFeedRoutes = new Hono<AppEnv>();

privateInsightFeedRoutes.get("/", async (c) => {
  const session = c.get("session");
  if (!session) throw new Error("private session context missing");
  const { searchParams } = requestUrl(c);
  const teamIds = [
    ...new Set((searchParams.get("teamIds") ?? "").split(",")),
  ].filter(Boolean);
  const parsed = feedSchema.safeParse(Object.fromEntries(searchParams));
  if (!parsed.success || teamIds.length === 0 || teamIds.length > MAX_TEAMS)
    return bad("Invalid insight filters", undefined, c.req.raw);
  const { siteId, ...filters } = parsed.data;
  if (isDemoBuild)
    return jsonResponseFor(
      c.req.raw,
      demoInsightFeed(teamIds, siteId, filters),
    );

  const teams = await Promise.all(
    teamIds.map((teamId) =>
      readTeamAccessForIdentity(c.req.raw, c.env, teamId, session),
    ),
  );
  const access = new Map(
    teams.flatMap((team) => (team ? [[team.id, team] as const] : [])),
  );
  if (access.size === 0) return nf("Team not found", undefined, c.req.raw);
  const sites = (
    await readInsightSitesOfTeams(c.env, [...access.keys()])
  ).filter(({ id, teamId }) => {
    const allowed = access.get(teamId)?.allowedSiteIds;
    return !allowed || canAccessMemberSite(allowed, id);
  });
  const siteIds = sites
    .map(({ id }) => id)
    .filter((id) => !siteId || id === siteId);
  const { items, next } =
    siteIds.length > 0
      ? await listInsights(c.env, siteIds, filters)
      : { items: [], next: null };
  return jsonResponseFor(c.req.raw, {
    sites: sites.map(({ teamId: _teamId, ...site }) => site),
    items,
    goals: await readInsightGoalNames(c.env, siteIds, items),
    // The most important ones come without further pages.
    next: next && !filters.current ? `${next.day}.${next.id}` : null,
  } satisfies InsightFeed);
});
