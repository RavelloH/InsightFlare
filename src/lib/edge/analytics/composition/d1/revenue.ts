import { createDatabaseRuntime } from "@/lib/db";
import type { AnalyticsProviderRegistry } from "@/lib/edge/analytics/application/provider-registry";
import { typedQueryProviderFor } from "@/lib/edge/analytics/application/provider-registry";
import {
  queryRevenueSummary,
  RevenueAmountOverflowError,
} from "@/lib/edge/events/revenue";

import { type D1SiteRuntimeBindings, measured, timeWindow } from "./shared";

/**
 * Exact revenue from trusted system facts. Filters are not supported (the
 * operation's filter capability is "none"); the optional currency narrows
 * the result to one ISO 4217 code.
 */
export function registerRevenueProviders(
  registry: AnalyticsProviderRegistry,
  options: D1SiteRuntimeBindings,
): void {
  registry.register(
    "revenue-summary",
    typedQueryProviderFor("revenue-summary", (input) =>
      measured("revenue-summary", async () => {
        const db = createDatabaseRuntime(options.env.DB);
        const site = await db.first<{ site_pk: number }>({
          sql: "SELECT site_pk FROM site_identities WHERE site_id = ? LIMIT 1",
          bindings: [options.siteId],
          tag: "events.revenue.site",
        });
        if (!site) throw new Error("resource-not-found");
        const window = timeWindow(input.time);
        try {
          return {
            value: await queryRevenueSummary(db, {
              sitePk: site.site_pk,
              fromMs: window.startMs,
              toMs: window.endExclusiveMs,
              ...(input.currency ? { currency: input.currency } : {}),
            }),
          };
        } catch (error) {
          // An exact sum beyond 64-bit integers is never rounded silently.
          if (error instanceof RevenueAmountOverflowError)
            throw new Error("data-unavailable");
          throw error;
        }
      }),
    ),
  );
}
