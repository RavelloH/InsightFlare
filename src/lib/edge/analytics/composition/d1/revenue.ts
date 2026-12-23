import { createDatabaseRuntime } from "@/lib/db";
import type { AnalyticsProviderRegistry } from "@/lib/edge/analytics/application/provider-registry";
import { typedQueryProviderFor } from "@/lib/edge/analytics/application/provider-registry";
import { EMPTY_FILTER_DOCUMENT } from "@/lib/edge/analytics/contract";
import {
  queryRevenueBreakdownFromD1,
  queryRevenueOrdersFromD1,
  queryRevenueReportFromD1,
} from "@/lib/edge/analytics/providers/d1/internal/revenue-report";
import {
  guardOverflow,
  queryRevenueDiagnostics,
  queryRevenueSummary,
  RevenueAmountOverflowError,
} from "@/lib/edge/events/revenue";

import { type D1SiteRuntimeBindings, measured, timeWindow } from "./shared";

async function resolveSite(options: D1SiteRuntimeBindings) {
  const db = createDatabaseRuntime(options.env.DB);
  const site = await db.first<{ site_pk: number }>({
    sql: "SELECT site_pk FROM site_identities WHERE site_id = ? LIMIT 1",
    bindings: [options.siteId],
    tag: "events.revenue.site",
  });
  if (!site) throw new Error("resource-not-found");
  return { db, sitePk: site.site_pk };
}

/** An exact sum beyond 64-bit integers is never rounded silently. */
async function exact<T>(work: () => Promise<T>): Promise<{ value: T }> {
  try {
    return { value: await guardOverflow(work) };
  } catch (error) {
    if (error instanceof RevenueAmountOverflowError)
      throw new Error("data-unavailable");
    throw error;
  }
}

/**
 * Exact revenue from trusted system facts. The summary is the unfiltered
 * operation of API v1; the report, breakdown and orders serve the dashboard.
 */
export function registerRevenueProviders(
  registry: AnalyticsProviderRegistry,
  options: D1SiteRuntimeBindings,
): void {
  registry.register(
    "revenue-summary",
    typedQueryProviderFor("revenue-summary", (input) =>
      measured("revenue-summary", async () => {
        const { db, sitePk } = await resolveSite(options);
        const window = timeWindow(input.time);
        return exact(() =>
          queryRevenueSummary(db, {
            sitePk,
            fromMs: window.startMs,
            toMs: window.endExclusiveMs,
            ...(input.currency ? { currency: input.currency } : {}),
          }),
        );
      }),
    ),
  );
  registry.register(
    "revenue-report",
    typedQueryProviderFor("revenue-report", (input) =>
      measured("revenue-report", async () => {
        const { db, sitePk } = await resolveSite(options);
        const window = timeWindow(input.time);
        return exact(() =>
          queryRevenueReportFromD1(
            options.env,
            options.siteId,
            window,
            input.interval,
            input.filters ?? EMPTY_FILTER_DOCUMENT,
            () =>
              queryRevenueDiagnostics(db, {
                sitePk,
                fromMs: window.startMs,
                toMs: window.endExclusiveMs,
              }),
          ),
        );
      }),
    ),
  );
  registry.register(
    "revenue-breakdown",
    typedQueryProviderFor("revenue-breakdown", (input) =>
      measured("revenue-breakdown", () =>
        exact(() =>
          queryRevenueBreakdownFromD1(
            options.env,
            options.siteId,
            timeWindow(input.time),
            input.filters ?? EMPTY_FILTER_DOCUMENT,
            input.dimension,
            input.currency,
            input.limit,
            input.interval,
          ),
        ),
      ),
    ),
  );
  registry.register(
    "revenue-orders",
    typedQueryProviderFor("revenue-orders", (input) =>
      measured("revenue-orders", () =>
        exact(() =>
          queryRevenueOrdersFromD1(
            options.env,
            options.siteId,
            timeWindow(input.time),
            input.filters ?? EMPTY_FILTER_DOCUMENT,
            {
              currency: input.currency,
              search: input.search,
              refund: input.refund,
              page: input.page,
            },
          ),
        ),
      ),
    ),
  );
}
