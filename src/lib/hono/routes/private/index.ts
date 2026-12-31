import { Hono } from "hono";

import { requireSessionMiddleware } from "@/lib/hono/middleware/session";
import type { AppEnv } from "@/lib/hono/types";

import { privateAdminRoutes } from "./admin";
import { privateAiRoutes } from "./ai";
import { privateAnnotationRoutes } from "./annotations";
import { privateArchiveRoutes } from "./archive";
import { privateCustomAnalysisRoutes } from "./custom-analyses";
import { privateDashboardRoutes } from "./dashboards";
import { privateInsightFeedRoutes } from "./insight-feed";
import { privateInsightRoutes } from "./insights";
import { privateNotificationRoutes } from "./notifications";
import { privateQueryRoutes } from "./query";
import { privateRealtimeRoutes } from "./realtime";
import { privateReleaseRoutes } from "./releases";
import { privateResourceRoutes } from "./resources";
import { privateRevenueConflictRoutes } from "./revenue-conflicts";
import { privateSavedFilterRoutes } from "./saved-filters";
import { privateSessionRoutes } from "./session";
import { privateWidgetRoutes } from "./widgets";

export const privateRoutes = new Hono<AppEnv>();

privateRoutes.use("/*", requireSessionMiddleware());
privateRoutes.route("/session", privateSessionRoutes);
privateRoutes.route("/admin", privateAdminRoutes);
privateRoutes.route("/ai", privateAiRoutes);
privateRoutes.route("/annotations", privateAnnotationRoutes);
privateRoutes.route("/archive", privateArchiveRoutes);
privateRoutes.route("/dashboards", privateDashboardRoutes);
privateRoutes.route("/custom-analyses", privateCustomAnalysisRoutes);
privateRoutes.route("/insight-feed", privateInsightFeedRoutes);
privateRoutes.route("/insights", privateInsightRoutes);
privateRoutes.route("/notifications", privateNotificationRoutes);
privateRoutes.route("/realtime", privateRealtimeRoutes);
privateRoutes.route("/releases", privateReleaseRoutes);
privateRoutes.route("/resources", privateResourceRoutes);
privateRoutes.route("/revenue-conflicts", privateRevenueConflictRoutes);
privateRoutes.route("/saved-filters", privateSavedFilterRoutes);
privateRoutes.route("/widgets", privateWidgetRoutes);
privateRoutes.route("/", privateQueryRoutes);
