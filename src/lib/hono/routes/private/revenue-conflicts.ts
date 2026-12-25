import { Hono } from "hono";

import { createDatabaseRuntime } from "@/lib/db";
import { resolvePrivateSiteForSession } from "@/lib/edge/auth/site-access";
import { dismissRevenueConflict } from "@/lib/edge/events/revenue";
import type { AppEnv } from "@/lib/hono/types";
import { requestUrl } from "@/lib/hono/utils/context";
import { bad, forb, jsonResponseFor } from "@/lib/response";

const isDemoBuild = import.meta.env.VITE_DEMO_MODE === "1";

export const privateRevenueConflictRoutes = new Hono<AppEnv>();

privateRevenueConflictRoutes.delete("/", async (c) => {
  const session = c.get("session");
  if (!session) throw new Error("private session context missing");
  const url = requestUrl(c);
  const site = await resolvePrivateSiteForSession(
    c.req.raw,
    c.env,
    url,
    session,
  );
  if (site instanceof Response) return site;
  if (site.canManage !== true)
    return forb("Only site managers can ignore it", undefined, c.req.raw);
  const eventId = url.searchParams.get("eventId");
  if (!eventId) return bad("eventId is required", undefined, c.req.raw);
  if (!isDemoBuild)
    await dismissRevenueConflict(
      createDatabaseRuntime(c.env.DB),
      site.id,
      eventId,
      Date.now(),
    );
  return jsonResponseFor(c.req.raw, { dismissed: true });
});
