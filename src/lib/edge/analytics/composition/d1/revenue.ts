import { createDatabaseRuntime } from "@/lib/db";
import type { AnalyticsProviderRegistry } from "@/lib/edge/analytics/application/provider-registry";
import { typedQueryProviderFor } from "@/lib/edge/analytics/application/provider-registry";
import { EMPTY_FILTER_DOCUMENT } from "@/lib/edge/analytics/contract";
import {
  queryRevenueBreakdownFromD1,
  queryRevenueCurrencyBreakdownFromD1,
  queryRevenueCurrencyDaysFromD1,
  queryRevenueDistributionFromD1,
  queryRevenueOrdersFromD1,
  queryRevenueReportFromD1,
  type RevenueConversion,
} from "@/lib/edge/analytics/providers/d1/internal/revenue-report";
import {
  ExchangeRatesUnavailableError,
  readRateHistories,
} from "@/lib/edge/events/exchange-rates";
import {
  guardOverflow,
  queryRevenueDiagnostics,
  RevenueAmountOverflowError,
} from "@/lib/edge/events/revenue";
import { readSiteTrackingConfigDirect } from "@/lib/edge/sites/settings-store";
import { conversionFactors, ratedCurrencies } from "@/lib/revenue/conversion";
import type { RevenueConverted, RevenueReporting } from "@/lib/revenue/report";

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

/** How to convert the orders of the window, and what they were paid in. */
async function readConversion(
  { env, siteId }: D1SiteRuntimeBindings,
  window: ReturnType<typeof timeWindow>,
  currency: string,
) {
  const days = await queryRevenueCurrencyDaysFromD1(env, siteId, window);
  const histories = await readRateHistories(
    env,
    ratedCurrencies(days, currency),
  );
  const { factors, provisional } = conversionFactors(days, currency, histories);
  return {
    conversion: {
      currency,
      factors: JSON.stringify(factors),
    } satisfies RevenueConversion,
    originals: [...new Set(days.map((item) => item.currency))],
    provisional,
  };
}

async function requireConversion(
  options: D1SiteRuntimeBindings,
  window: ReturnType<typeof timeWindow>,
  currency: string | null | undefined,
): Promise<{
  conversion: RevenueConversion | null;
  converted: RevenueConverted | null;
}> {
  if (!currency) return { conversion: null, converted: null };
  try {
    const { conversion, ...converted } = await readConversion(
      options,
      window,
      currency,
    );
    return { conversion, converted };
  } catch (error) {
    if (error instanceof ExchangeRatesUnavailableError)
      throw new Error("data-unavailable", { cause: error });
    throw error;
  }
}

/** Without rates, the report still shows the currencies of the orders. */
export async function readReporting(
  options: D1SiteRuntimeBindings,
  window: ReturnType<typeof timeWindow>,
  convert: string | null | undefined,
): Promise<{
  conversion: RevenueConversion | null;
  reporting: RevenueReporting;
}> {
  const siteCurrency =
    (await readSiteTrackingConfigDirect(options.env, options.siteId))
      ?.revenueReportCurrency ?? null;
  const currency = convert === undefined ? siteCurrency : convert;
  const none = {
    siteCurrency,
    currency: null,
    originals: [],
    provisional: false,
    unavailable: false,
  };
  if (!currency) return { conversion: null, reporting: none };
  try {
    const { conversion, ...rest } = await readConversion(
      options,
      window,
      currency,
    );
    return {
      conversion,
      reporting: { ...none, ...rest, currency },
    };
  } catch (error) {
    if (!(error instanceof ExchangeRatesUnavailableError)) throw error;
    return { conversion: null, reporting: { ...none, unavailable: true } };
  }
}

/** An exact sum beyond 64-bit integers is never rounded silently. */
export async function exact<T>(work: () => Promise<T>): Promise<{ value: T }> {
  try {
    return { value: await guardOverflow(work) };
  } catch (error) {
    if (error instanceof RevenueAmountOverflowError)
      throw new Error("data-unavailable");
    throw error;
  }
}

/** Exact revenue from trusted system facts. */
export function registerRevenueProviders(
  registry: AnalyticsProviderRegistry,
  options: D1SiteRuntimeBindings,
): void {
  registry.register(
    "revenue-report",
    typedQueryProviderFor("revenue-report", (input) =>
      measured("revenue-report", async () => {
        const window = timeWindow(input.time);
        const [{ db, sitePk }, { conversion, reporting }] = await Promise.all([
          resolveSite(options),
          readReporting(options, window, input.convert),
        ]);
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
                currency: input.currency,
              }),
            conversion,
            reporting,
            input.currency,
            input,
          ),
        );
      }),
    ),
  );
  registry.register(
    "revenue-breakdown",
    typedQueryProviderFor("revenue-breakdown", (input) =>
      measured("revenue-breakdown", async () => {
        const window = timeWindow(input.time);
        const { conversion } = await requireConversion(
          options,
          window,
          input.convert ? input.currency : null,
        );
        return exact(() =>
          queryRevenueBreakdownFromD1(
            options.env,
            options.siteId,
            window,
            input.filters ?? EMPTY_FILTER_DOCUMENT,
            input.dimension,
            input.currency,
            conversion,
            input.limit,
            input.interval,
            input.sort,
          ),
        );
      }),
    ),
  );
  registry.register(
    "revenue-currency-breakdown",
    typedQueryProviderFor("revenue-currency-breakdown", (input) =>
      measured("revenue-currency-breakdown", async () => {
        const window = timeWindow(input.time);
        const { conversion, converted } = await requireConversion(
          options,
          window,
          input.convert,
        );
        return exact(async () => ({
          converted,
          currencies: await queryRevenueCurrencyBreakdownFromD1(
            options.env,
            options.siteId,
            window,
            input.filters ?? EMPTY_FILTER_DOCUMENT,
            input.dimension,
            input.currency,
            conversion,
            input.limit,
          ),
        }));
      }),
    ),
  );
  registry.register(
    "revenue-distribution",
    typedQueryProviderFor("revenue-distribution", (input) =>
      measured("revenue-distribution", async () => {
        const window = timeWindow(input.time);
        const { conversion } = await requireConversion(
          options,
          window,
          input.convert ? input.currency : null,
        );
        return exact(() =>
          queryRevenueDistributionFromD1(
            options.env,
            options.siteId,
            window,
            input.filters ?? EMPTY_FILTER_DOCUMENT,
            input.currency,
            conversion,
          ),
        );
      }),
    ),
  );
  registry.register(
    "revenue-orders",
    typedQueryProviderFor("revenue-orders", (input) =>
      measured("revenue-orders", async () => {
        const window = timeWindow(input.time);
        const { conversion, converted } = await requireConversion(
          options,
          window,
          input.convert ? input.currency : null,
        );
        return exact(async () => ({
          ...(await queryRevenueOrdersFromD1(
            options.env,
            options.siteId,
            window,
            input.filters ?? EMPTY_FILTER_DOCUMENT,
            {
              currency: input.currency,
              conversion,
              search: input.search,
              refund: input.refund,
              link: input.link,
              page: input.page,
            },
          )),
          conversion: converted,
        }));
      }),
    ),
  );
}
