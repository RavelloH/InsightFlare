import type { AnalyticsProviderRegistry } from "@/lib/edge/analytics/application/provider-registry";
import { typedQueryProviderFor } from "@/lib/edge/analytics/application/provider-registry";
import { EMPTY_FILTER_DOCUMENT } from "@/lib/edge/analytics/contract";
import { queryTrafficPatternsFromD1 } from "@/lib/edge/analytics/providers/d1/internal/traffic-patterns";

import { exact } from "./revenue";
import { type D1SiteRuntimeBindings, measured, timeWindow } from "./shared";

/** When the traffic of a private site arrives, hour by local hour. */
export function registerTrafficPatternsProviders(
  registry: AnalyticsProviderRegistry,
  options: D1SiteRuntimeBindings,
): void {
  registry.register(
    "traffic-patterns",
    typedQueryProviderFor("traffic-patterns", (input) =>
      measured("traffic-patterns", () =>
        exact(() =>
          queryTrafficPatternsFromD1(
            options.env,
            options.siteId,
            timeWindow(input.time),
            input.filters ?? EMPTY_FILTER_DOCUMENT,
            input.basis,
            input.timeZone,
          ),
        ),
      ),
    ),
  );
}
