import type { DashboardConfig } from "@/lib/custom-dashboards/contract/config";
import {
  categoryMeasure,
  isCategoryDimension,
} from "@/lib/custom-dashboards/query/category";
import { effectiveBindingFilters } from "@/lib/custom-dashboards/query/effective-filters";
import {
  fetchSiteCategory,
  fetchSiteOverview,
} from "@/lib/custom-dashboards/query/site-reads";
import { isTrafficDefinition } from "@/lib/custom-dashboards/query/traffic";
import type { PrivateReadTransport } from "@/lib/dashboard/client/data/types";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import { FILTER_DOCUMENT_VERSION } from "@/lib/filter-contract";

/** The global filter a dashboard opened without URL filters starts with. */
const NO_GLOBAL_FILTER = { version: FILTER_DOCUMENT_VERSION, root: null };

/** Site reads SSR starts for a dashboard; returns their source site ids. */
export interface InitialReadPlan {
  readonly siteIds: ReadonlySet<string>;
  readonly start: (
    transportFor: (siteId: string) => PrivateReadTransport,
  ) => number;
}

/**
 * Plans the first-screen reads for a dashboard opened without URL filters:
 * traffic scalars/series and category breakdowns of site sources. Other
 * families (events, goals, team, analysis cards) load after hydration. The
 * effective filters match what the browser computes with an empty global
 * filter, so streamed reads share the browser's request identity.
 */
export function planDashboardInitialReads(
  config: DashboardConfig,
  window: TimeWindow,
): InitialReadPlan {
  const tasks: {
    readonly siteId: string;
    readonly run: (transport: PrivateReadTransport) => Promise<unknown>;
  }[] = [];
  for (const card of config.cards)
    for (const slot of Object.values(card.slots)) {
      const type = slot.type;
      if (!type) continue;
      for (const binding of slot.bindings) {
        const effective = effectiveBindingFilters(
          NO_GLOBAL_FILTER,
          "auto",
          binding.context,
        );
        if (!effective.ok) continue;
        const filters = effective.filters;
        const siteIds =
          binding.source.type === "site"
            ? [binding.source.siteId]
            : binding.source.type === "sites"
              ? binding.source.siteIds
              : [];
        if (
          (type.shape === "scalar" || type.shape === "time-series") &&
          isTrafficDefinition(type.definitionId)
        ) {
          for (const siteId of siteIds)
            tasks.push({
              siteId,
              run: (transport) =>
                fetchSiteOverview(siteId, window, filters, { transport }),
            });
          continue;
        }
        const dimension = type.semanticParams.dimension;
        const measure = categoryMeasure(type.definitionId);
        if (
          type.shape === "category-series" &&
          binding.source.type === "site" &&
          isCategoryDimension(dimension) &&
          measure
        ) {
          const siteId = binding.source.siteId;
          tasks.push({
            siteId,
            run: (transport) =>
              fetchSiteCategory(siteId, window, filters, dimension, measure, {
                transport,
              }),
          });
        }
      }
    }
  return {
    siteIds: new Set(tasks.map((task) => task.siteId)),
    start: (transportFor) => {
      for (const task of tasks)
        // Failures fall back to the browser request; never reject here.
        task.run(transportFor(task.siteId)).catch(() => undefined);
      return tasks.length;
    },
  };
}
