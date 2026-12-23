import {
  EVENT_EXPLORE_DEADLINE_MS,
  guardEventExploreExecution,
} from "@/lib/edge/analytics/application/event-explore-policy";
import {
  type AnalyticsProviderRegistry,
  typedQueryProviderFor,
} from "@/lib/edge/analytics/application/provider-registry";
import { isEntityExplore } from "@/lib/edge/analytics/contract/operations/explore";
import { queryEntityExploreFromD1 } from "@/lib/edge/analytics/providers/d1/internal/entity-explore";
import { queryEventExploreFromD1 } from "@/lib/edge/analytics/providers/d1/internal/events-explore";
import { queryVisitExploreFromD1 } from "@/lib/edge/analytics/providers/d1/internal/visit-explore";

import type { D1SiteRuntimeBindings } from "./shared";

export function registerExploreProviders(
  registry: AnalyticsProviderRegistry,
  options: D1SiteRuntimeBindings,
): void {
  registry.register(
    "explore",
    typedQueryProviderFor("explore", async (input, execution) => {
      const now = execution?.now ?? Date.now;
      const deadlineMs = Math.min(
        execution?.deadlineMs ?? Infinity,
        now() + EVENT_EXPLORE_DEADLINE_MS,
      );
      const bounded = { ...execution, now, deadlineMs };
      guardEventExploreExecution(bounded);
      if (input.source === "visit")
        return queryVisitExploreFromD1(
          options.env,
          options.siteId,
          input,
          bounded,
        );
      if (isEntityExplore(input))
        return queryEntityExploreFromD1(options.env, input, bounded);
      const result = await queryEventExploreFromD1(
        options.env,
        options.siteId,
        input,
        bounded.signal,
        bounded,
      );
      guardEventExploreExecution(bounded);
      return { ...result, value: { ...result.value, source: "event" } };
    }),
  );
}
