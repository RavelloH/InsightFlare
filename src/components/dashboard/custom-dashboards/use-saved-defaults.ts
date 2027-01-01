import { useEffect, useState } from "react";

import {
  useDashboardQuery,
  useDashboardQueryControls,
} from "@/components/dashboard/shell/dashboard-query-provider";
import type { DashboardConfigV2 } from "@/lib/custom-dashboards/contract/config-v2";
import type { DashboardOpeningReads } from "@/lib/custom-dashboards/route-loader";
import { DASHBOARD_FILTER_CONTROL_KEYS } from "@/lib/dashboard/filter-state";
import {
  analyticsFilterRegistry,
  attachFilterScopePreference,
  FILTER_DOCUMENT_VERSION,
  parseFilterDsl,
} from "@/lib/filter-contract";

/** The period on display, as far as the viewer can choose it. */
export function useShownPeriod() {
  const { range, window } = useDashboardQuery();
  const { customRange } = useDashboardQueryControls();
  return {
    range,
    customRange: range === "custom" ? customRange : null,
    interval: window.interval,
  };
}
export type ShownPeriod = ReturnType<typeof useShownPeriod>;

/** Explicit link filters take precedence over saved defaults; unrelated
 * route state (such as edit) must not suppress the default. */
function hasExplicitFilter(search: URLSearchParams): boolean {
  return [...search.keys()].some(
    (key) =>
      key.startsWith("filter[") ||
      key === "scope" ||
      key === "geoCountry" ||
      key === "geoRegion" ||
      key === "geoCity" ||
      (DASHBOARD_FILTER_CONTROL_KEYS as readonly string[]).includes(key),
  );
}

/** Applies the saved defaults once per dashboard and tells when the cards may
 * read. A period that the viewer picked after `opened` was shown stays. */
export function useCanvasSavedDefaults(
  dashboardId: string,
  defaults: DashboardConfigV2["defaults"],
  searchParams: URLSearchParams,
  appliedDefaults: { current: string | null },
  opening: DashboardOpeningReads | null | undefined,
  opened: ShownPeriod,
  host: "dashboard" | "project" | "keep" = "dashboard",
) {
  const { range, customRange, interval } = useShownPeriod();
  const { setRange, adoptWindow, setUiFilters, setScopePreference } =
    useDashboardQueryControls();
  const defaultRange = defaults.range.preset;
  const rangePicked =
    range !== opened.range || customRange !== opened.customRange;
  // The saved range brings its own interval.
  const picked =
    rangePicked ||
    (range === defaultRange && interval !== opened.interval) ||
    (host === "project" &&
      ["range", "interval", "timeZone"].some((key) => searchParams.has(key)));
  const [rangeApplied, setRangeApplied] = useState(
    () => appliedDefaults.current === dashboardId,
  );
  useEffect(() => {
    // The first cards may be on their way for a period that the server chose.
    // They are of no use to a viewer who has picked another range.
    if (opening === undefined && !(rangePicked && range !== defaultRange))
      return;
    if (appliedDefaults.current !== dashboardId) {
      appliedDefaults.current = dashboardId;
      const window = opening?.window;
      if (
        host !== "keep" &&
        window &&
        (!picked || (window.preset === range && window.interval === interval))
      )
        adoptWindow(window);
      else if (host !== "keep" && !picked && range !== defaultRange)
        setRange(defaultRange);
      if (host !== "keep" && !hasExplicitFilter(searchParams)) {
        const { filterDsl, scopePreference } = defaults;
        try {
          const filters = filterDsl.trim()
            ? parseFilterDsl(filterDsl, analyticsFilterRegistry, {
                audience: "private-dashboard",
              })
            : { version: FILTER_DOCUMENT_VERSION, root: null };
          const scope = filters.root ? scopePreference : "auto";
          setUiFilters(attachFilterScopePreference(filters, scope), filterDsl);
          setScopePreference(scope);
        } catch {
          // Keep historical configurations editable without inheriting another dashboard's filter.
          setUiFilters({ version: FILTER_DOCUMENT_VERSION, root: null }, "");
          setScopePreference("auto");
        }
      }
    }
    setRangeApplied(true);
    // The ref guard applies defaults once per dashboard; later runs (new
    // search params, setters, defaults after a save) only confirm the range.
  }, [
    adoptWindow,
    appliedDefaults,
    dashboardId,
    defaultRange,
    defaults,
    host,
    interval,
    opening,
    picked,
    range,
    rangePicked,
    searchParams,
    setRange,
    setScopePreference,
    setUiFilters,
  ]);
  return rangeApplied;
}
