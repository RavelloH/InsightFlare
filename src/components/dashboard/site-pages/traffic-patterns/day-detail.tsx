import { useCallback, useMemo } from "react";
import { MetricSummaryGrid } from "@insightflare/ui/metric-summary-grid";
import { useQuery } from "@tanstack/react-query";

import {
  AsyncDimensionBreakdownCard,
  type AsyncDimensionBreakdownLoader,
  type AsyncDimensionBreakdownTab,
} from "@/components/dashboard/common/async-dimension-breakdown-card";
import { fetchOverview } from "@/lib/dashboard/client/data/index";
import {
  fetchOverviewPageCardTab,
  fetchOverviewSourceCardTab,
} from "@/lib/dashboard/client/data/tabs";
import { filterQueryKey } from "@/lib/dashboard/filter-query-key";
import type { FilterDocument } from "@/lib/filter-contract";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";
import { weekdayOf } from "@/lib/traffic-patterns/analysis";

import { dayWindow, type PatternFormats } from "./format";

type DayTab = "path" | "domain" | "link";

/** Where the traffic of one day came from, and how much of it left at once. */
export function DayDetail({
  siteId,
  day,
  timeZone,
  filters,
  formats,
  locale,
  messages,
  usual,
}: {
  readonly siteId: string;
  readonly day: number;
  readonly timeZone: string;
  readonly filters: FilterDocument;
  readonly formats: PatternFormats;
  readonly locale: Locale;
  readonly messages: AppMessages;
  /** Medians of the other days of this weekday, if there are enough. */
  readonly usual: { readonly sessions: number; readonly views: number } | null;
}) {
  const labels = messages.trafficPatterns;
  const filtersKey = filterQueryKey(filters);
  const window = useMemo(
    () => ({
      ...dayWindow(day, timeZone),
      preset: "custom" as const,
      interval: "hour" as const,
    }),
    [day, timeZone],
  );
  const { data: overview, isPending } = useQuery({
    queryKey: [
      "dashboard",
      "traffic-patterns-day",
      siteId,
      day,
      timeZone,
      filtersKey,
    ],
    queryFn: async ({ signal }) =>
      (await fetchOverview(siteId, window, filters, { signal })).data,
    enabled: typeof globalThis.window !== "undefined",
  });

  const tabs = useMemo<
    [
      AsyncDimensionBreakdownTab<DayTab>,
      ...AsyncDimensionBreakdownTab<DayTab>[],
    ]
  >(
    () => [
      {
        value: "path",
        label: messages.common.path,
        columnLabel: messages.common.path,
      },
      {
        value: "domain",
        label: messages.overview.sourceTab,
        columnLabel: messages.overview.sourceDomainColumn,
      },
      {
        value: "link",
        label: messages.overview.sourceLinkTab,
        columnLabel: messages.overview.sourceLinkColumn,
      },
    ],
    [messages],
  );
  const loader = useCallback<AsyncDimensionBreakdownLoader<DayTab>>(
    async ({ tab, sort, ...rest }) => {
      const options = {
        ...rest,
        sort:
          sort.key === "visitors" ? ("visitors" as const) : ("views" as const),
        direction: sort.direction,
      };
      const page =
        tab === "path"
          ? await fetchOverviewPageCardTab(
              siteId,
              window,
              tab,
              filters,
              options,
            )
          : await fetchOverviewSourceCardTab(
              siteId,
              window,
              tab,
              filters,
              options,
            );
      return {
        items: page.items.map((row) => ({
          key: row.key ?? row.label,
          label: row.label || labels.direct,
          views: row.views,
          visitors: row.visitors,
          mono: tab === "path",
          labelAppearance:
            tab !== "path" && row.label
              ? { type: "favicon" as const, iconLabel: row.label }
              : undefined,
        })),
        pagination: page.pagination,
      };
    },
    [filters, labels.direct, siteId, window],
  );

  const compared = (value: number | undefined) =>
    value === undefined
      ? undefined
      : formatI18nTemplate(labels.sameWeekday, {
          weekday: formats.weekday(weekdayOf(day)),
          value: formats.count(Math.round(value)),
        });
  const items = [
    {
      id: "sessions",
      label: labels.sessions,
      value: overview ? formats.count(overview.sessions) : "-",
      detail: compared(usual?.sessions),
    },
    {
      id: "views",
      label: labels.views,
      value: overview ? formats.count(overview.views) : "-",
      detail: compared(usual?.views),
    },
    {
      id: "single-page",
      label: labels.singlePage,
      value: overview?.sessions
        ? formats.percent(overview.bounces / overview.sessions)
        : "-",
      detail: overview
        ? formatI18nTemplate(labels.singlePageDetail, {
            count: formats.count(overview.bounces),
          })
        : undefined,
    },
  ];

  return (
    <div className="space-y-6">
      <MetricSummaryGrid items={items} columns={3} loading={isPending} />
      <AsyncDimensionBreakdownCard<DayTab>
        locale={locale}
        messages={messages}
        tabs={tabs}
        loader={loader}
        requestKey={JSON.stringify([siteId, day, timeZone, filtersKey])}
        // The chart explainer would describe the dashboard period, not this day.
        explainable={false}
      />
    </div>
  );
}
