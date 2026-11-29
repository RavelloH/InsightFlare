import { useCallback } from "react";

import { useDashboardQuery } from "@/components/dashboard/shell/dashboard-query-provider";
import { replaceUrlWithoutNavigation } from "@/lib/dashboard/client/history";
import {
  type DashboardFilterControlKey,
  serializeDashboardSearchParams,
  setDashboardFilterValue,
  withDashboardFilterSearchParams,
} from "@/lib/dashboard/filter-state";
import { usePathname, useSearchParams } from "@/lib/router";

/**
 * Dimensions whose category keys map to one existing filter control. Others
 * (region/city composites, event names) offer no click action rather than a
 * guessed condition.
 */
const CONTROL_BY_DIMENSION: Readonly<
  Record<string, DashboardFilterControlKey>
> = {
  "page.path": "path",
  "page.title": "title",
  "page.hostname": "hostname",
  "page.entry": "entry",
  "page.exit": "exit",
  "source.domain": "sourceDomain",
  "source.link": "sourceLink",
  "source.channel": "channel",
  "client.browser": "clientBrowser",
  "client.osVersion": "clientOsVersion",
  "client.deviceType": "clientDeviceType",
  "client.language": "clientLanguage",
  "client.screenSize": "clientScreenSize",
  "geo.country": "country",
  "geo.continent": "geoContinent",
  "geo.timezone": "geoTimezone",
  "geo.organization": "geoOrganization",
};

/**
 * Clicking a category adds it to the dashboard's temporary global filter
 * (the URL), never to the saved config. Inherited bindings, including the
 * clicked card, refetch; independent bindings are unaffected.
 */
export function useCategoryFilterAction(
  dimension: unknown,
): ((key: string) => void) | null {
  const { filters } = useDashboardQuery();
  const searchParams = useSearchParams();
  const pathname = usePathname();
  const control =
    typeof dimension === "string" ? CONTROL_BY_DIMENSION[dimension] : undefined;
  const apply = useCallback(
    (key: string) => {
      if (!control || !key || key === "__other") return;
      const next = setDashboardFilterValue(filters, control, key);
      const params = withDashboardFilterSearchParams(searchParams, next);
      const updated = serializeDashboardSearchParams(params);
      if (updated === serializeDashboardSearchParams(searchParams)) return;
      replaceUrlWithoutNavigation(
        updated ? `${pathname}?${updated}` : pathname,
      );
    },
    [control, filters, pathname, searchParams],
  );
  return control ? apply : null;
}
