import { AnalyticsProviderRegistry } from "@/lib/edge/analytics/application/provider-registry";
import { createAnalyticsQueryRuntime } from "@/lib/edge/analytics/composition/query-runtime";
import { createD1ReadDiagnostics } from "@/lib/edge/analytics/providers/d1/internal/diagnostics";
import { d1FilterSqlHistoryMiddleware } from "@/lib/edge/analytics/providers/d1/internal/filter-sql-history";
import { createOverviewReader } from "@/lib/edge/analytics/providers/d1/operations/overview-reader";

import { registerAttributionProviders } from "./attribution";
import { registerEventProviders } from "./events";
import { registerExploreProviders } from "./explore";
import { registerFunnelProvider } from "./funnels";
import { registerGoalProviders } from "./goals";
import { registerJourneyProviders } from "./journeys";
import { overviewProvider, trendProvider } from "./overview";
import { payloadObservationMiddleware } from "./payload-observation";
import { registerRevenueProviders } from "./revenue";
import { registerSessionPathProviders } from "./session-paths";
import type { D1SiteRuntimeBindings } from "./shared";
import { registerSiteContractProviders } from "./site";
import { registerTechnologyProviders } from "./technology";

export type { D1ReadDiagnostics } from "@/lib/edge/analytics/providers/d1/internal/diagnostics";

/**
 * Compose the D1 implementation for the canonical site overview operations.
 * Audience policy and filter authorization are validated by the application
 * service before the provider is invoked.
 */
export function createD1SiteProviderRegistry(options: D1SiteRuntimeBindings) {
  const diagnostics = options.diagnostics ?? createD1ReadDiagnostics();
  const reader = createOverviewReader(options.env, options.siteId, diagnostics);
  const registry = new AnalyticsProviderRegistry()
    .register("overview", overviewProvider(reader))
    .register("trend", trendProvider(reader));
  registerSiteContractProviders(registry, options);
  registerEventProviders(registry, options);
  registerExploreProviders(registry, options);
  registerRevenueProviders(registry, options);
  registerAttributionProviders(registry, options);
  registerSessionPathProviders(registry, options);
  registerJourneyProviders(registry, options);
  registerTechnologyProviders(registry, options);
  registerFunnelProvider(registry, options);
  registerGoalProviders(registry, options);
  registry.useMiddleware(
    d1FilterSqlHistoryMiddleware(options.env, diagnostics),
  );
  registry.useMiddleware(
    payloadObservationMiddleware(options.env, options.siteId),
  );

  return registry;
}

export function createD1SiteQueryRuntime(options: D1SiteRuntimeBindings) {
  return createAnalyticsQueryRuntime(createD1SiteProviderRegistry(options));
}
