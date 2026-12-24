import type { AnalyticsProviderRegistry } from "@/lib/edge/analytics/application/provider-registry";
import { typedQueryProviderFor } from "@/lib/edge/analytics/application/provider-registry";
import { EMPTY_FILTER_DOCUMENT } from "@/lib/edge/analytics/contract";
import { querySessionPathsFromD1 } from "@/lib/edge/analytics/providers/d1/internal/session-paths";

import { exact } from "./revenue";
import { type D1SiteRuntimeBindings, measured, timeWindow } from "./shared";

/** What visitors of a private site do in their sessions, in order. */
export function registerSessionPathProviders(
  registry: AnalyticsProviderRegistry,
  options: D1SiteRuntimeBindings,
): void {
  registry.register(
    "session-paths",
    typedQueryProviderFor("session-paths", (input) =>
      measured("session-paths", () =>
        exact(() =>
          querySessionPathsFromD1(
            options.env,
            options.siteId,
            timeWindow(input.time),
            input.filters ?? EMPTY_FILTER_DOCUMENT,
            input,
          ),
        ),
      ),
    ),
  );
}
