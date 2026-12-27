import { useMemo, useState } from "react";
import { AnalyticsTooltipProvider } from "@insightflare/product-ui/analytics-tooltip";
import { AsyncContent } from "@insightflare/ui/async-content";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Badge } from "@insightflare/ui/badge";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@insightflare/ui/card";
import {
  MetricSummaryGrid,
  type MetricSummaryItem,
} from "@insightflare/ui/metric-summary-grid";
import { PageHeading } from "@insightflare/ui/page-heading";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@insightflare/ui/select";
import { Tabs, TabsList, TabsTrigger } from "@insightflare/ui/tabs";
import {
  RiCalendar2Line,
  RiContrastLine,
  RiFlashlightLine,
  RiLineChartLine,
  RiMoonLine,
  RiSunLine,
  RiTimeLine,
} from "@remixicon/react";
import { useQuery } from "@tanstack/react-query";

import { ResourceEmptyState } from "@/components/dashboard/common/resource-empty-state";
import {
  dashboardComparisonLabel,
  useDashboardComparisonQuery,
} from "@/components/dashboard/comparison/use-dashboard-comparison-query";
import { AnalysisLoadError } from "@/components/dashboard/site-pages/common/analysis-load-error";
import { useDashboardQuery } from "@/components/dashboard/site-pages/common/use-dashboard-query";
import { startOfZonedDay, zonedParts } from "@/lib/analytics/time-zone";
import { fetchTrafficPatterns } from "@/lib/dashboard/client/data/traffic-patterns";
import { filterQueryKey } from "@/lib/dashboard/filter-query-key";
import { intlLocale } from "@/lib/dashboard/format";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import type { FilterDocument } from "@/lib/filter-contract";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";
import {
  BASELINE_DAYS,
  compareToday,
  completeDays,
  completeVisitorDays,
  daySeries,
  isWeekend,
  localDay,
  quantile,
  type TrafficMetric,
  type TrafficProfile,
  trafficProfile,
  typicalDay,
  weekdayOf,
} from "@/lib/traffic-patterns/analysis";
import type { TrafficPatternsBasis } from "@/lib/traffic-patterns/report";

import { DailyCalendar } from "./calendar";
import { compareItems, hourRange, isPatterned } from "./comparison";
import { DayDetail } from "./day-detail";
import { DayHoursChart } from "./day-hours";
import { DifferenceLegend, DifferencePattern } from "./difference";
import { patternFormats } from "./format";
import { HeatLegend, HourAxis, HourBars, WeekPattern } from "./heatmap";
import { TypicalDayChart } from "./typical-day";

const YEAR_DAYS = 365;
const HOUR_MS = 3_600_000;

type View = "current" | "reference" | "difference";

function usePatterns(
  siteId: string,
  filters: FilterDocument,
  filtersKey: string,
  window: { from: number; to: number; timeZone: string },
  basis: TrafficPatternsBasis,
  enabled = true,
) {
  return useQuery({
    queryKey: [
      "dashboard",
      "traffic-patterns",
      siteId,
      window.from,
      window.to,
      window.timeZone,
      basis,
      filtersKey,
    ],
    queryFn: ({ signal }) =>
      fetchTrafficPatterns(siteId, window, filters, basis, signal),
    enabled: enabled && typeof globalThis.window !== "undefined",
  });
}

export function TrafficPatternsClientPage({
  locale,
  messages,
  siteId,
}: {
  readonly locale: Locale;
  readonly messages: AppMessages;
  readonly siteId: string;
}) {
  const labels = messages.trafficPatterns;
  const { filters, window: timeWindow } = useDashboardQuery() as {
    filters: FilterDocument;
    window: TimeWindow;
  };
  const { timeZone } = timeWindow;
  const filtersKey = useMemo(() => filterQueryKey(filters), [filters]);
  const formats = useMemo(() => patternFormats(locale), [locale]);
  const [metric, setMetric] = useState<TrafficMetric>("sessions");
  const [basis, setBasis] = useState<TrafficPatternsBasis>("report");
  const [chosenDay, setChosenDay] = useState<number | null>(null);
  const [chosenKind, setChosenKind] = useState<"weekday" | "weekend" | null>(
    null,
  );

  // Fixed for the visit, so that the queries keep one key.
  const [now] = useState(() => Date.now());
  const today = localDay(now, timeZone);
  const yearWindow = useMemo(
    () => ({
      from: startOfZonedDay(now - (YEAR_DAYS - 1) * 86_400_000, timeZone),
      to: Math.ceil(now / HOUR_MS) * HOUR_MS - 1,
      timeZone,
    }),
    [now, timeZone],
  );

  const period = usePatterns(siteId, filters, filtersKey, timeWindow, "report");
  const placed = usePatterns(siteId, filters, filtersKey, timeWindow, basis);
  const year = usePatterns(siteId, filters, filtersKey, yearWindow, "report");

  const comparison = useDashboardComparisonQuery(timeWindow, filters);
  const comparisonLabel = dashboardComparisonLabel(messages, comparison);
  const otherWindow = comparison?.window ?? timeWindow;
  const otherFilters = comparison?.filters ?? filters;
  const otherKey = useMemo(() => filterQueryKey(otherFilters), [otherFilters]);
  const otherPeriod = usePatterns(
    siteId,
    otherFilters,
    otherKey,
    otherWindow,
    "report",
    !!comparison,
  );
  const otherPlaced = usePatterns(
    siteId,
    otherFilters,
    otherKey,
    otherWindow,
    basis,
    !!comparison,
  );
  const [chosenView, setChosenView] = useState<View>("current");
  const view = comparison ? chosenView : "current";

  const bounds = useMemo(
    () => completeDays(timeWindow.from, timeWindow.to, now, timeZone),
    [now, timeWindow.from, timeWindow.to, timeZone],
  );
  const visitorBounds = useMemo(
    () => completeVisitorDays(timeWindow.from, timeWindow.to, now),
    [now, timeWindow.from, timeWindow.to],
  );
  const profile = useMemo(
    () =>
      period.data
        ? trafficProfile(
            daySeries(period.data.cells, metric, bounds.first, bounds.end),
          )
        : null,
    [bounds, metric, period.data],
  );
  const clock = useMemo(() => {
    if (basis === "report") return profile;
    return placed.data
      ? trafficProfile(
          daySeries(
            placed.data.cells,
            metric,
            visitorBounds.first,
            visitorBounds.end,
          ),
        )
      : null;
  }, [basis, metric, placed.data, profile, visitorBounds]);

  const otherBounds = useMemo(
    () => completeDays(otherWindow.from, otherWindow.to, now, timeZone),
    [now, otherWindow.from, otherWindow.to, timeZone],
  );
  const otherVisitorBounds = useMemo(
    () => completeVisitorDays(otherWindow.from, otherWindow.to, now),
    [now, otherWindow.from, otherWindow.to],
  );
  const reference = useMemo(
    () =>
      comparison && otherPeriod.data
        ? trafficProfile(
            daySeries(
              otherPeriod.data.cells,
              metric,
              otherBounds.first,
              otherBounds.end,
            ),
          )
        : null,
    [comparison, metric, otherBounds, otherPeriod.data],
  );
  const referenceClock = useMemo(() => {
    if (basis === "report") return reference;
    return comparison && otherPlaced.data
      ? trafficProfile(
          daySeries(
            otherPlaced.data.cells,
            metric,
            otherVisitorBounds.first,
            otherVisitorBounds.end,
          ),
        )
      : null;
  }, [
    basis,
    comparison,
    metric,
    otherPlaced.data,
    otherVisitorBounds,
    reference,
  ]);

  const recent = useMemo(() => {
    if (!year.data) return null;
    const series = daySeries(
      year.data.cells,
      metric,
      today - YEAR_DAYS + 1,
      today + 1,
    );
    const past = series.filter((day) => day.day < today);
    const current = series.find((day) => day.day === today) ?? null;
    const baseline = past.slice(-BASELINE_DAYS);
    const fullHours = zonedParts(now, timeZone).hour;
    return {
      series,
      baseline,
      today: current,
      fullHours,
      comparison: current ? compareToday(baseline, current, fullHours) : null,
    };
  }, [metric, now, timeZone, today, year.data]);

  const metricLabel = metric === "views" ? labels.views : labels.sessions;
  const metricNoun =
    metric === "views" ? labels.viewsNoun : labels.sessionsNoun;
  const chartLocale = intlLocale(locale);
  const patterned = !!clock && isPatterned(clock);
  const weekend = profile?.weekend;
  const burst = profile?.burst;
  const loading = !profile || !clock;
  const yearLoading = !recent && !year.isError;

  const unsure = (of: TrafficProfile | null) =>
    of?.tier === "insufficient" ? labels.insufficient : labels.unclear;
  const ownItems: MetricSummaryItem[] = [
    {
      id: "busiest",
      icon: <RiSunLine />,
      label: labels.busiest,
      value: patterned ? hourRange(clock.busiest) : unsure(clock),
      detail: patterned
        ? formatI18nTemplate(labels.shareOfTraffic, {
            share: formats.percent(clock.busiest.share),
          })
        : undefined,
    },
    {
      id: "quietest",
      icon: <RiMoonLine />,
      label: labels.quietest,
      value: patterned ? hourRange(clock.quietest) : unsure(clock),
      detail: patterned
        ? formatI18nTemplate(labels.shareOfTraffic, {
            share: formats.percent(clock.quietest.share),
          })
        : undefined,
    },
    {
      id: "weekend",
      icon: <RiContrastLine />,
      label: labels.weekendTitle,
      value: !weekend?.higher
        ? labels.noDifference
        : weekend.higher === "weekend"
          ? labels.weekendHigher
          : labels.weekdayHigher,
      detail: weekend
        ? formatI18nTemplate(labels.weekendDetail, {
            weekday: formats.average(weekend.weekday),
            weekend: formats.average(weekend.weekend),
          })
        : undefined,
    },
    {
      id: "burst",
      icon: <RiFlashlightLine />,
      onClick: burst?.top ? () => setChosenDay(burst.top!.day) : undefined,
      label: labels.burst,
      value: burst ? formats.percent(burst.share) : "-",
      detail: burst
        ? formatI18nTemplate(labels.burstDetail, { days: burst.days })
        : undefined,
    },
  ];

  const items =
    comparison && clock && profile && reference && referenceClock
      ? compareItems(ownItems, {
          clock,
          referenceClock,
          profile,
          reference,
          label: comparisonLabel,
          locale: intlLocale(locale),
          formats,
          labels,
        })
      : ownItems;
  const comparing = !!comparison && (!reference || !referenceClock);
  // What the card of the week or of the hours shows.
  const shown = view === "reference" ? referenceClock : clock;
  const both = view === "difference" && clock && referenceClock;
  const carried = both
    ? isPatterned(clock) && isPatterned(referenceClock)
    : !!shown && isPatterned(shown);
  const weekly = both
    ? clock.tier === "weekly" && referenceClock.tier === "weekly"
    : shown?.tier === "weekly";
  const waiting = loading || (view !== "current" && comparing);

  const calendarDay = chosenDay ?? burst?.top?.day ?? null;
  const calendarValues = recent?.series.find((day) => day.day === calendarDay);
  const kind = chosenKind ?? (isWeekend(today) ? "weekend" : "weekday");
  const typical = recent
    ? typicalDay(recent.baseline, kind === "weekend")
    : null;
  const usual = useMemo(() => {
    if (!year.data || calendarDay === null) return null;
    const median = (of: TrafficMetric) => {
      const same = daySeries(
        year.data.cells,
        of,
        today - YEAR_DAYS + 1,
        today,
      ).filter(
        (day) =>
          day.day !== calendarDay &&
          weekdayOf(day.day) === weekdayOf(calendarDay),
      );
      return same.length < 4
        ? null
        : quantile(
            same.map((day) => day.total),
            0.5,
          );
    };
    const sessions = median("sessions");
    const views = median("views");
    return sessions === null || views === null ? null : { sessions, views };
  }, [calendarDay, today, year.data]);
  const failed = [period, placed, year, otherPeriod, otherPlaced].filter(
    (query) => query.isError,
  );
  const unplaced =
    view === "reference" ? otherPlaced.data?.unplaced : placed.data?.unplaced;
  const note = `${formatI18nTemplate(
    view === "difference" ? labels.differenceNote : labels.averageNote,
    { metric: metricNoun, label: comparisonLabel },
  )}${
    basis === "visitor" && view !== "difference" && unplaced?.[metric]
      ? ` ${formatI18nTemplate(labels.unplaced, {
          count: formats.count(unplaced[metric]),
        })}`
      : ""
  }`;

  return (
    <AnalyticsTooltipProvider retentionMode="target">
      <div className="space-y-6">
        <PageHeading
          title={labels.title}
          subtitle={labels.subtitle}
          actions={
            <>
              <Select
                value={metric}
                onValueChange={(value) => setMetric(value as TrafficMetric)}
              >
                <SelectTrigger aria-label={labels.sessions}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent align="end">
                  <SelectItem value="sessions">{labels.sessions}</SelectItem>
                  <SelectItem value="views">{labels.views}</SelectItem>
                </SelectContent>
              </Select>
              <Select
                value={basis}
                onValueChange={(value) =>
                  setBasis(value as TrafficPatternsBasis)
                }
              >
                <SelectTrigger aria-label={labels.reportTime}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent align="end">
                  <SelectItem value="report">{labels.reportTime}</SelectItem>
                  <SelectItem value="visitor">{labels.visitorTime}</SelectItem>
                </SelectContent>
              </Select>
            </>
          }
        />

        <div>
          <AutoResizer initial={false} duration={0.2}>
            <AutoTransition
              initial={false}
              duration={0.18}
              transitionKey={`${failed.length > 0}-${!!profile && profile.days < 14}`}
            >
              <div
                className={
                  failed.length || (profile && profile.days < 14)
                    ? "space-y-3 pb-6"
                    : ""
                }
              >
                {failed.length ? (
                  <AnalysisLoadError
                    message={labels.loadError}
                    retryLabel={labels.retry}
                    onRetry={() => {
                      for (const query of failed) void query.refetch();
                    }}
                  />
                ) : null}
                {profile && profile.days < 14 ? (
                  <p className="text-sm text-muted-foreground">
                    {labels.shortPeriod}
                  </p>
                ) : null}
              </div>
            </AutoTransition>
          </AutoResizer>
          <MetricSummaryGrid items={items} columns={4} loading={loading} />
        </div>

        <div>
          <Card className="overflow-visible">
            <CardHeader className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0 space-y-1">
                <CardTitle className="inline-flex items-center gap-2">
                  <RiTimeLine className="size-4" />
                  <AutoTransition
                    initial={false}
                    duration={0.18}
                    transitionKey={weekly ? "week" : "hours"}
                    as="span"
                  >
                    <span className="block">
                      {shown && !weekly ? labels.hoursTitle : labels.weekTitle}
                    </span>
                  </AutoTransition>
                </CardTitle>
                <AutoResizer initial={false} duration={0.2}>
                  <AutoTransition
                    initial={false}
                    duration={0.18}
                    transitionKey={note}
                  >
                    <p className="text-sm text-muted-foreground">{note}</p>
                  </AutoTransition>
                </AutoResizer>
              </div>
              <div className="flex flex-wrap items-center justify-end gap-3">
                <AutoTransition
                  initial={false}
                  duration={0.18}
                  transitionKey={weekly ? view : "none"}
                >
                  {view === "difference" && carried ? (
                    <DifferenceLegend
                      less={formatI18nTemplate(labels.moreBefore, {
                        label: comparisonLabel,
                      })}
                      more={labels.moreNow}
                    />
                  ) : view !== "difference" && weekly ? (
                    <HeatLegend less={labels.less} more={labels.more} />
                  ) : null}
                </AutoTransition>
                {comparison ? (
                  <Tabs
                    value={view}
                    onValueChange={(value) => setChosenView(value as View)}
                  >
                    <TabsList>
                      <TabsTrigger value="current">
                        {labels.current}
                      </TabsTrigger>
                      <TabsTrigger value="reference">
                        {comparisonLabel}
                      </TabsTrigger>
                      <TabsTrigger value="difference">
                        {labels.difference}
                      </TabsTrigger>
                    </TabsList>
                  </Tabs>
                ) : null}
              </div>
            </CardHeader>
            <CardContent>
              <AsyncContent
                initial={false}
                loading={waiting && !failed.length}
                loadingLabel={labels.loading}
                hasContent={!waiting && carried}
                minHeightClassName="min-h-72"
                emptyContent={
                  waiting || !clock ? null : (
                    <ResourceEmptyState
                      embedded
                      icon={<RiTimeLine />}
                      title={
                        both ? labels.comparisonUnclear : unsure(shown ?? clock)
                      }
                    />
                  )
                }
              >
                <AutoTransition
                  initial={false}
                  duration={0.18}
                  transitionKey={
                    waiting ? "loading" : `${view}-${metric}-${basis}-${weekly}`
                  }
                >
                  <div>
                    {waiting || !carried ? null : both ? (
                      <DifferencePattern
                        current={clock}
                        reference={referenceClock}
                        weekly={weekly}
                        formats={formats}
                        cellLabel={labels.differenceCell}
                        referenceLabel={comparisonLabel}
                        allDays={labels.allDays}
                      />
                    ) : weekly && shown ? (
                      <WeekPattern
                        grid={shown.grid}
                        hours={shown.hours}
                        busiest={shown.busiest}
                        quietest={shown.quietest}
                        busiestSlot={shown.busiestSlot}
                        formats={formats}
                        cellLabel={labels.slot}
                        allDays={labels.allDays}
                      />
                    ) : shown ? (
                      <>
                        <HourBars
                          values={shown.hours}
                          formats={formats}
                          cellLabel={labels.slot}
                          name={labels.allDays}
                          busiest={shown.busiest}
                          quietest={shown.quietest}
                          className="h-48"
                        />
                        <HourAxis />
                      </>
                    ) : null}
                  </div>
                </AutoTransition>
              </AsyncContent>
            </CardContent>
          </Card>
          <AutoResizer initial={false} duration={0.2}>
            <AutoTransition
              initial={false}
              duration={0.18}
              transitionKey={
                loading || yearLoading || (recent && patterned)
                  ? "typical"
                  : "none"
              }
            >
              {loading || yearLoading || (recent && patterned) ? (
                <div className="pt-6">
                  <Card className="overflow-visible">
                    <CardHeader className="flex flex-wrap items-start justify-between gap-3">
                      <div className="min-w-0 space-y-1">
                        <CardTitle className="inline-flex items-center gap-2">
                          <RiLineChartLine className="size-4" />
                          {labels.typicalTitle}
                        </CardTitle>
                        <AutoResizer initial={false} duration={0.2}>
                          <AutoTransition
                            initial={false}
                            duration={0.18}
                            transitionKey={`${metric}-${recent?.comparison?.level}`}
                          >
                            <p className="text-sm text-muted-foreground">
                              {recent?.comparison
                                ? formatI18nTemplate(
                                    {
                                      higher: labels.todayHigher,
                                      usual: labels.todayUsual,
                                      lower: labels.todayLower,
                                    }[recent.comparison.level],
                                    {
                                      value: formats.count(
                                        recent.comparison.value,
                                      ),
                                      low: formats.count(
                                        Math.round(recent.comparison.low),
                                      ),
                                      high: formats.count(
                                        Math.round(recent.comparison.high),
                                      ),
                                    },
                                  )
                                : labels.typicalNote}
                            </p>
                          </AutoTransition>
                        </AutoResizer>
                      </div>
                      <Tabs
                        value={kind}
                        onValueChange={(value) =>
                          setChosenKind(value as "weekday" | "weekend")
                        }
                      >
                        <TabsList>
                          <TabsTrigger value="weekday">
                            {labels.weekdays}
                          </TabsTrigger>
                          <TabsTrigger value="weekend">
                            {labels.weekends}
                          </TabsTrigger>
                        </TabsList>
                      </Tabs>
                    </CardHeader>
                    <CardContent>
                      <AsyncContent
                        initial={false}
                        loading={loading || yearLoading}
                        loadingLabel={labels.loading}
                        hasContent={!!typical}
                        minHeightClassName="min-h-72"
                        emptyContent={
                          <ResourceEmptyState
                            embedded
                            icon={<RiLineChartLine />}
                            title={labels.insufficient}
                          />
                        }
                      >
                        <AutoTransition
                          initial={false}
                          duration={0.18}
                          transitionKey={`${metric}-${kind}`}
                        >
                          <div>
                            {recent && typical ? (
                              <TypicalDayChart
                                typical={typical}
                                today={
                                  recent.today &&
                                  isWeekend(today) === (kind === "weekend")
                                    ? recent.today.hours.slice(
                                        0,
                                        recent.fullHours,
                                      )
                                    : null
                                }
                                formats={formats}
                                locale={chartLocale}
                                labels={{
                                  usual: labels.usual,
                                  range: labels.usualRange,
                                  today: labels.today,
                                }}
                              />
                            ) : null}
                          </div>
                        </AutoTransition>
                      </AsyncContent>
                    </CardContent>
                  </Card>
                </div>
              ) : null}
            </AutoTransition>
          </AutoResizer>
        </div>

        <Card className="overflow-visible">
          <CardHeader className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0 space-y-1">
              <CardTitle className="inline-flex items-center gap-2">
                <RiCalendar2Line className="size-4" />
                {labels.calendarTitle}
              </CardTitle>
              <p className="text-sm text-muted-foreground">
                {labels.calendarNote}
              </p>
            </div>
            <HeatLegend less={labels.less} more={labels.more} />
          </CardHeader>
          <CardContent className="space-y-5">
            <AsyncContent
              initial={false}
              loading={yearLoading}
              loadingLabel={labels.loading}
              hasContent={!!recent}
              minHeightClassName="min-h-40"
              emptyContent={null}
            >
              <AutoTransition
                initial={false}
                duration={0.18}
                transitionKey={metric}
              >
                <div>
                  {recent ? (
                    <DailyCalendar
                      series={recent.series}
                      today={today}
                      selected={calendarDay}
                      onSelect={setChosenDay}
                      formats={formats}
                      cellLabel={labels.calendarDay}
                    />
                  ) : null}
                </div>
              </AutoTransition>
            </AsyncContent>
            <AutoResizer initial={false} duration={0.2}>
              <AutoTransition
                initial={false}
                duration={0.18}
                transitionKey={`${calendarDay}-${metric}`}
              >
                <div>
                  {calendarDay === null ? null : (
                    <div className="space-y-4 border-t pt-4">
                      <p className="flex flex-wrap items-center gap-2 text-sm font-medium">
                        {formats.day(calendarDay)}
                        {calendarDay === burst?.top?.day ? (
                          <Badge variant="outline">{labels.topDay}</Badge>
                        ) : null}
                      </p>
                      {calendarValues ? (
                        <DayHoursChart
                          values={calendarValues.hours}
                          label={metricLabel}
                          locale={chartLocale}
                        />
                      ) : null}
                    </div>
                  )}
                </div>
              </AutoTransition>
            </AutoResizer>
          </CardContent>
        </Card>

        {calendarDay === null ? null : (
          <DayDetail
            siteId={siteId}
            day={calendarDay}
            timeZone={timeZone}
            filters={filters}
            formats={formats}
            locale={locale}
            messages={messages}
            usual={usual}
          />
        )}
      </div>
    </AnalyticsTooltipProvider>
  );
}
