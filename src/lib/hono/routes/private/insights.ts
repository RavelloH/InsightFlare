import { type Context, Hono } from "hono";
import { z } from "zod";

import { normalizeTimeZone } from "@/lib/analytics/time-zone";
import { readBoundedJson } from "@/lib/api-v1/application/request-budget";
import { readInsightDays } from "@/lib/edge/insights/day-store";
import {
  type InsightCursor,
  listInsights,
  readInsight,
  readInsightChanges,
  readInsightGoalNames,
  readInsightSettings,
  requestInsightRun,
  saveInsightHandling,
  saveInsightSettings,
} from "@/lib/edge/insights/insight-store";
import { startInsightTask } from "@/lib/edge/insights/start";
import { resolvePrivateSiteMiddleware } from "@/lib/hono/middleware/site";
import type { AppEnv } from "@/lib/hono/types";
import { requestUrl } from "@/lib/hono/utils/context";
import {
  INSIGHT_CATEGORIES,
  INSIGHT_STATUSES,
  type InsightDetail,
  type InsightPage,
} from "@/lib/insights/api";
import { INSIGHT_RUN_SLOTS, randomInsightSlot } from "@/lib/insights/calendar";
import {
  demoInsightDetail,
  demoInsightPage,
  requestDemoInsightRun,
  saveDemoInsightHandling,
  saveDemoInsightSettings,
} from "@/lib/insights/demo";
import { insightDayValue } from "@/lib/insights/lifecycle";
import { bad, conflict, forb, jsonResponseFor, nf } from "@/lib/response";

const isDemoBuild = import.meta.env.VITE_DEMO_MODE === "1";
/** Days that the chart shows before and after a change. */
const DAYS_BEFORE = 28;
const DAYS_AFTER = 14;

export const insightListSchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(30),
  cursor: z
    .string()
    .regex(/^\d{1,6}\.[\w-]{1,64}$/u)
    .transform((value): InsightCursor => {
      const dot = value.indexOf(".");
      return { day: Number(value.slice(0, dot)), id: value.slice(dot + 1) };
    })
    .optional(),
  category: z.enum(INSIGHT_CATEGORIES).optional(),
  status: z.enum(INSIGHT_STATUSES).optional(),
  important: z
    .literal("1")
    .transform(() => true)
    .optional(),
});
const settingsSchema = z.strictObject({
  enabled: z.boolean(),
  timeZone: z.string().max(128),
  runSlot: z
    .number()
    .int()
    .min(0)
    .max(INSIGHT_RUN_SLOTS - 1)
    .optional(),
  /** Keeps the time zone and time that a site has. */
  onlySwitch: z.boolean().optional(),
});

const handlingSchema = z.strictObject({
  handling: z.enum(["ignored", "normal"]).nullable(),
  seenAt: z.number().int(),
});

export const privateInsightRoutes = new Hono<AppEnv>();
privateInsightRoutes.use("/*", resolvePrivateSiteMiddleware());

const siteOf = (c: Context<AppEnv>) => {
  const site = c.get("privateSite");
  if (!site) throw new Error("private site context missing");
  return site;
};
const requireManager = (c: Context<AppEnv>) =>
  siteOf(c).canManage === true
    ? null
    : forb("Only site managers can change insights", undefined, c.req.raw);

privateInsightRoutes.get("/", async (c) => {
  const { id: siteId } = siteOf(c);
  const parsed = insightListSchema.safeParse(
    Object.fromEntries(requestUrl(c).searchParams),
  );
  if (!parsed.success)
    return bad("Invalid insight filters", undefined, c.req.raw);
  if (isDemoBuild)
    return jsonResponseFor(c.req.raw, demoInsightPage(siteId, parsed.data));
  const [settings, { items, next }] = await Promise.all([
    readInsightSettings(c.env, siteId),
    listInsights(c.env, siteId, parsed.data),
  ]);
  return jsonResponseFor(c.req.raw, {
    settings,
    items,
    goals: await readInsightGoalNames(c.env, siteId, items),
    next: next ? `${next.day}.${next.id}` : null,
  } satisfies InsightPage);
});

privateInsightRoutes.put("/settings", async (c) => {
  const denied = requireManager(c);
  if (denied) return denied;
  const { id: siteId } = siteOf(c);
  const parsed = settingsSchema.safeParse(
    await readBoundedJson(c.req.raw).catch(() => null),
  );
  const timeZone = normalizeTimeZone(parsed.data?.timeZone);
  if (!parsed.success || !timeZone)
    return bad("Invalid insight settings", undefined, c.req.raw);
  const { enabled, runSlot, onlySwitch } = parsed.data;
  if (isDemoBuild)
    return jsonResponseFor(
      c.req.raw,
      saveDemoInsightSettings(siteId, {
        enabled,
        timeZone,
        runSlot,
        onlySwitch,
      }),
    );
  const before = await readInsightSettings(c.env, siteId);
  await saveInsightSettings(c.env, {
    siteId,
    enabled,
    timeZone,
    runSlot: runSlot ?? before?.runSlot ?? randomInsightSlot(),
    onlySwitch,
    userId: c.get("session")!.userId,
  });
  const settings = await readInsightSettings(c.env, siteId);
  if (settings?.pending) await startInsightTask(c.env);
  return jsonResponseFor(c.req.raw, settings ?? {});
});

privateInsightRoutes.post("/run", async (c) => {
  const denied = requireManager(c);
  if (denied) return denied;
  const { id: siteId } = siteOf(c);
  const demo = isDemoBuild ? requestDemoInsightRun(siteId) : null;
  if (demo) return jsonResponseFor(c.req.raw, demo);
  if (isDemoBuild || !(await requestInsightRun(c.env, siteId)))
    return bad("Insights are turned off", undefined, c.req.raw);
  await startInsightTask(c.env);
  return jsonResponseFor(
    c.req.raw,
    (await readInsightSettings(c.env, siteId)) ?? {},
  );
});

privateInsightRoutes.put("/:insightId/handling", async (c) => {
  const denied = requireManager(c);
  if (denied) return denied;
  const { id: siteId } = siteOf(c);
  const id = c.req.param("insightId");
  const parsed = handlingSchema.safeParse(
    await readBoundedJson(c.req.raw).catch(() => null),
  );
  if (!parsed.success)
    return bad("Invalid insight handling", undefined, c.req.raw);
  const { handling, seenAt } = parsed.data;
  const result = isDemoBuild
    ? saveDemoInsightHandling(id, handling)
    : await saveInsightHandling(c.env, {
        siteId,
        id,
        handling,
        seenAt,
        userId: c.get("session")!.userId,
      });
  if (result === "missing")
    return nf("Insight not found", undefined, c.req.raw);
  return result === "changed"
    ? conflict("The insight has changed", undefined, c.req.raw)
    : jsonResponseFor(c.req.raw, { handling });
});

privateInsightRoutes.get("/:insightId", async (c) => {
  const { id: siteId } = siteOf(c);
  const id = c.req.param("insightId");
  if (isDemoBuild) {
    const detail = demoInsightDetail(siteId, id);
    return detail
      ? jsonResponseFor(c.req.raw, detail)
      : nf("Insight not found", undefined, c.req.raw);
  }
  const insight = await readInsight(c.env, siteId, id);
  if (!insight) return nf("Insight not found", undefined, c.req.raw);
  const { startDay, lastDay, family } = insight;
  const lead = insight.signals[0]!;
  const [changes, days] = await Promise.all([
    readInsightChanges(c.env, id),
    // Counted again for another time zone, the days still show the course.
    readInsightDays(c.env, {
      siteId,
      firstDay: startDay - (family === "trend" ? 2 : 1) * DAYS_BEFORE,
      lastDay: lastDay + DAYS_AFTER,
    }),
  ]);
  return jsonResponseFor(c.req.raw, {
    changes,
    series: days.map((day) => ({
      day: day.day,
      value: insightDayValue(day, lead),
    })),
  } satisfies InsightDetail);
});
