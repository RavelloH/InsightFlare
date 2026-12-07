import "@tanstack/react-start/server-only";

import type { DashboardConfig } from "@/lib/custom-dashboards/contract/config";
import { planDashboardInitialReads } from "@/lib/custom-dashboards/query/initial-reads";
import { dashboardInitialWindow } from "@/lib/custom-dashboards/query/initial-window";
import type { DeferredPrivateReads } from "@/lib/dashboard/client/request";
import { getDashboardProfile } from "@/lib/dashboard/server";
import {
  createSsrPrivateReadTransport,
  resolveSsrPrivateSite,
} from "@/lib/dashboard/server/query";
import { assertSitesBelongToTeam } from "@/lib/edge/auth/member-site-access";
import type { Env } from "@/lib/edge/types";

/** Paths the dashboard's first screen may stream; see the read planner. */
const SSR_PATHS: ReadonlySet<string> = new Set([
  "overview",
  "overview-page-path",
  "overview-page-title",
  "overview-page-hostname",
  "overview-page-entry",
  "overview-page-exit",
  "overview-source-domain",
  "overview-source-link",
  "overview-source-channel",
  "overview-client-browser",
  "overview-client-os-version",
  "overview-client-device-type",
  "overview-client-language",
  "overview-client-screen-size",
  "overview-geo-country",
  "overview-geo-region",
  "overview-geo-city",
  "overview-geo-continent",
  "overview-geo-timezone",
  "overview-geo-organization",
  "events-compare-name",
]);

/**
 * Starts the first-screen card reads for site sources the viewer can read.
 * Reads stream through the same private query and cache as the browser API;
 * nothing here is awaited except site authorization.
 */
export async function startDashboardReads(
  config: DashboardConfig,
  runtime: { readonly request: Request; readonly env: Env },
  teamId: string | null = null,
): Promise<DeferredPrivateReads> {
  const profile = await getDashboardProfile();
  const window = dashboardInitialWindow(
    runtime.request.headers.get("cookie"),
    config.defaults.range.preset,
    Date.now(),
    profile?.user.timeZone,
  );
  const plan = planDashboardInitialReads(config, window);
  const readable = new Set<string>();
  await Promise.all(
    [...plan.siteIds].map(async (siteId) => {
      if (
        (await resolveSsrPrivateSite(runtime.request, runtime.env, siteId)) &&
        (!teamId ||
          (await assertSitesBelongToTeam(runtime.env, teamId, [siteId])))
      )
        readable.add(siteId);
    }),
  );
  const reads: DeferredPrivateReads = {};
  // The Demo's site card reads use the browser query Worker. Keep the
  // authorization checks above, but avoid duplicating fixture generation.
  if (import.meta.env.VITE_DEMO_MODE === "1") return reads;
  const transports = new Map(
    [...readable].map((siteId) => [
      siteId,
      createSsrPrivateReadTransport({
        request: runtime.request,
        env: runtime.env,
        siteId,
        allowedPaths: SSR_PATHS,
        reads,
      }),
    ]),
  );
  // Unreadable sites are skipped: their cards show the browser's own error.
  plan.start(
    (siteId) =>
      transports.get(siteId) ??
      (() => Promise.reject(new Error("site_not_readable"))),
  );
  return reads;
}
