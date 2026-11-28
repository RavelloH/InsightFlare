import type { DashboardConfig } from "@/lib/custom-dashboards/contract/config";
import { BASE_LAYOUT_COLUMNS } from "@/lib/custom-dashboards/contract/sizes";
import {
  effectiveLayoutItems,
  solveLayout,
} from "@/lib/custom-dashboards/layout/solver";
import {
  categoryMeasure,
  isCategoryDimension,
} from "@/lib/custom-dashboards/query/category";
import { effectiveBindingFilters } from "@/lib/custom-dashboards/query/effective-filters";
import { bindingWindow } from "@/lib/custom-dashboards/query/initial-window";
import {
  fetchSiteCategory,
  fetchSiteOverview,
} from "@/lib/custom-dashboards/query/site-reads";
import { isTrafficDefinition } from "@/lib/custom-dashboards/query/traffic";
import type { PrivateReadTransport } from "@/lib/dashboard/client/data/types";
import { filterQueryKey } from "@/lib/dashboard/filter-query-key";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import {
  analyticsFilterRegistry,
  FILTER_DOCUMENT_VERSION,
  type FilterDocument,
  parseFilterDsl,
} from "@/lib/filter-contract";

/** Bound SSR work independently of the number of saved bindings. */
export const MAX_INITIAL_READS = 6;
export const INITIAL_LAYOUT_ROWS = 2;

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
  let global = NO_GLOBAL_FILTER as FilterDocument;
  if (config.defaults.filterDsl.trim()) {
    try {
      global = parseFilterDsl(
        config.defaults.filterDsl,
        analyticsFilterRegistry,
        { audience: "private-dashboard" },
      );
    } catch {
      // Never prefetch an unfiltered result for an invalid default filter.
      return { siteIds: new Set(), start: () => 0 };
    }
  }
  const seen = new Set<string>();
  const add = (key: string, task: (typeof tasks)[number]) => {
    if (seen.has(key) || tasks.length >= MAX_INITIAL_READS) return;
    seen.add(key);
    tasks.push(task);
  };
  const cards = new Map(config.cards.map((card) => [card.id, card]));
  const layout = solveLayout(
    effectiveLayoutItems(config.layout, BASE_LAYOUT_COLUMNS),
    BASE_LAYOUT_COLUMNS,
  );
  for (const placement of [...layout.placements].sort(
    (a, b) => a.y - b.y || a.x - b.x,
  )) {
    if (placement.y >= INITIAL_LAYOUT_ROWS || tasks.length >= MAX_INITIAL_READS)
      break;
    const card = cards.get(placement.cardId);
    if (!card) continue;
    for (const slot of Object.values(card.slots)) {
      const type = slot.type;
      if (!type) continue;
      for (const binding of slot.bindings) {
        const effective = effectiveBindingFilters(
          global,
          config.defaults.scopePreference,
          binding.context,
        );
        if (!effective.ok) continue;
        const filters = effective.filters;
        // Relative overrides are resolved on the client to avoid warming a different minute.
        if (binding.context.range && binding.context.range.preset !== "custom")
          continue;
        const resolvedWindow = bindingWindow(window, binding.context.range);
        const windowKey = [
          resolvedWindow.from,
          resolvedWindow.to,
          resolvedWindow.interval,
          resolvedWindow.timeZone,
        ];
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
            add(
              JSON.stringify([
                "overview",
                siteId,
                windowKey,
                filterQueryKey(filters),
              ]),
              {
                siteId,
                run: (transport) =>
                  fetchSiteOverview(siteId, resolvedWindow, filters, {
                    transport,
                  }),
              },
            );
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
          add(
            JSON.stringify([
              "category",
              siteId,
              dimension,
              measure,
              windowKey,
              filterQueryKey(filters),
            ]),
            {
              siteId,
              run: (transport) =>
                fetchSiteCategory(
                  siteId,
                  resolvedWindow,
                  filters,
                  dimension,
                  measure,
                  {
                    transport,
                  },
                ),
            },
          );
        }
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
