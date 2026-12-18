import { useCallback, useMemo, useState } from "react";
import {
  AnalyticsTooltipProvider,
  AnalyticsTooltipTarget,
} from "@insightflare/product-ui/analytics-tooltip";
import { RetentionMatrix } from "@insightflare/product-ui/retention";
import { ChartContainer } from "@insightflare/ui/chart";
import { PolarAngleAxis, PolarGrid, Radar, RadarChart } from "recharts";

import { GeoPointsMapIsland } from "@/components/dashboard/geo/geo-points-map-island";
import { FunnelVisualization } from "@/components/dashboard/site-pages/funnels/funnel-visualization";
import {
  buildRetentionViewModel,
  retentionLoadingShape,
} from "@/components/dashboard/site-pages/retention/model";
import type { DashboardCard } from "@/lib/custom-dashboards/contract/config";
import type { CardSize } from "@/lib/custom-dashboards/contract/sizes";
import { categoryMeasure } from "@/lib/custom-dashboards/query/category";
import { hourlyMatrix } from "@/lib/custom-dashboards/query/domains";
import {
  fetchFunnelDetail,
  fetchOverviewGeoPoints,
  fetchRetention,
} from "@/lib/dashboard/client/data";
import { filterQueryKey } from "@/lib/dashboard/filter-query-key";
import { numberFormat } from "@/lib/dashboard/format";
import type { FunnelDefinition } from "@/lib/dashboard-api/client/edge";
import { FILTER_DOCUMENT_VERSION } from "@/lib/filter-contract";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { buildRetentionLabels } from "@/lib/product-ui-labels/retention";

import { useDashboardCardQuery as useQuery } from "./auto-refresh-state";
import {
  scheduleCardRead,
  siteOverviewQueryOptions,
  useBindingContext,
} from "./card-data";
import { CardShell, type CardStatus } from "./card-shell";
import { cardHeading, useCategory } from "./category-cards";
import { CategoryLabel, useCategoryPresentation } from "./category-labels";
import { definitionLabel } from "./format";
import { continuousColor, SINGLE_SERIES_COLOR } from "./palette";

interface CardProps {
  readonly card: DashboardCard;
  readonly size: CardSize;
  readonly locale: Locale;
  readonly messages: AppMessages;
}

const EMPTY = { version: FILTER_DOCUMENT_VERSION, root: null } as const;

/** Shape-only funnel for the loading view before the definition arrives,
 * like the funnel page's own skeleton. */
const FUNNEL_PLACEHOLDER: FunnelDefinition = {
  id: "funnel-skeleton",
  siteId: "funnel-skeleton",
  name: "",
  filterDslVersion: 1,
  progressionScope: "session",
  conversionWindowMs: null,
  steps: Array.from({ length: 3 }, (_, index) => ({
    id: `funnel-skeleton-step-${index}`,
    filterDsl: "",
  })),
  semanticFingerprint: "funnel-skeleton",
  createdAt: 0,
  updatedAt: 0,
};

function useSiteQueryInput(card: DashboardCard, slotId: string) {
  const slot = card.slots[slotId];
  const binding = slot?.bindings[0];
  const context = useBindingContext(binding)();
  return {
    slot,
    binding,
    window: context.window,
    siteId: context.siteId,
    filters: context.effective.ok ? context.effective.filters : EMPTY,
    ready: context.queryReady && context.effective.ok,
    filterOk: context.effective.ok,
  };
}

function settle(
  supported: boolean,
  filterOk: boolean,
  query: { isPending: boolean; isError: boolean },
  empty: boolean,
): CardStatus {
  if (!supported) return "unsupported";
  if (!filterOk || query.isError) return "error";
  if (query.isPending) return "loading";
  return empty ? "empty" : "ready";
}

export function FunnelCard({ card, locale, messages }: CardProps) {
  const input = useSiteQueryInput(card, "steps");
  const funnelId =
    typeof input.binding?.sourceParams.funnelId === "string"
      ? input.binding.sourceParams.funnelId
      : "";
  const supported = Boolean(input.siteId && funnelId);
  const query = useQuery({
    queryKey: [
      "custom-dashboard",
      "funnel",
      input.siteId,
      funnelId,
      input.window.from,
      input.window.to,
      input.window.timeZone,
      filterQueryKey(input.filters),
    ],
    queryFn: ({ signal }) =>
      scheduleCardRead(signal, () =>
        fetchFunnelDetail(
          input.siteId ?? "",
          funnelId,
          input.window,
          input.filters,
          {
            signal,
          },
        ),
      ),
    enabled: input.ready && supported,
    staleTime: 60_000,
  });
  const detail = query.data?.data;
  const status = settle(
    supported,
    input.filterOk,
    query,
    (detail?.analysis.steps.length ?? 0) === 0,
  );
  return (
    <CardShell
      title={card.title || detail?.funnel.name || ""}
      status={status === "loading" ? "ready" : status}
      messages={messages}
    >
      {/* The funnel page's visualization (summary, numbered steps, drop-off,
          bars) including its own loading placeholder. */}
      {detail || status === "loading" ? (
        <div className="h-full min-h-0 overflow-y-auto px-4 pb-4">
          <FunnelVisualization
            locale={locale}
            labels={messages.funnels}
            descriptionMessages={messages}
            funnel={detail?.funnel ?? FUNNEL_PLACEHOLDER}
            analysis={detail?.analysis}
            loading={!detail}
          />
        </div>
      ) : null}
    </CardShell>
  );
}

export function RetentionCard({ card, locale, messages }: CardProps) {
  const input = useSiteQueryInput(card, "cohorts");
  const granularity =
    input.slot?.type?.semanticParams.granularity === "day" ? "day" : "week";
  const supported = Boolean(input.siteId);
  const query = useQuery({
    queryKey: [
      "custom-dashboard",
      "retention",
      input.siteId,
      granularity,
      input.window.from,
      input.window.to,
      input.window.timeZone,
      filterQueryKey(input.filters),
    ],
    queryFn: ({ signal }) =>
      scheduleCardRead(signal, () =>
        fetchRetention(input.siteId ?? "", input.window, input.filters, {
          granularity,
          signal,
        }),
      ),
    enabled: input.ready && supported,
    staleTime: 60_000,
  });
  const viewLabels = useMemo(() => buildRetentionLabels(messages), [messages]);
  const viewModel = useMemo(
    () =>
      buildRetentionViewModel(
        query.data ?? null,
        locale,
        messages,
        messages.retention,
        granularity,
        input.window,
      ),
    [granularity, input.window, locale, messages, query.data],
  );
  const loadingShape = useMemo(
    () => retentionLoadingShape(input.window, granularity, input.filters),
    [granularity, input.filters, input.window],
  );
  const status = settle(
    supported,
    input.filterOk,
    query,
    viewModel.cohorts.length === 0,
  );
  return (
    <CardShell
      title={
        card.title ||
        (messages.customDashboards.visualizations as Record<string, string>)
          .retention
      }
      status={status === "loading" ? "ready" : status}
      messages={messages}
    >
      {status === "ready" || status === "loading" ? (
        <RetentionMatrix
          embedded
          locale={locale}
          labels={viewLabels}
          viewModel={viewModel}
          loading={status === "loading"}
          loadingShape={loadingShape}
        />
      ) : null}
    </CardShell>
  );
}

/**
 * Zoom at which the whole globe fills most of a box: the equator spans
 * 512 * 2^zoom px, so the sphere is that divided by pi across.
 */
function globeZoomFor(box: { width: number; height: number }): number {
  const diameter = 0.88 * Math.min(box.width, box.height);
  return Math.log2((diameter * Math.PI) / 512);
}

export function GeoMapCard({ card, size, locale, messages }: CardProps) {
  // A square shows a whole rotating globe; only the wide card has the
  // aspect ratio of a flat world map.
  const globe = size !== "fat";
  const [box, setBox] = useState<{ width: number; height: number } | null>(
    null,
  );
  // Measured once: the globe keeps its zoom; resizing never reloads the map.
  const measure = useCallback((node: HTMLDivElement | null) => {
    if (!node) return;
    const { width, height } = node.getBoundingClientRect();
    if (width > 0 && height > 0)
      setBox((current) => current ?? { width, height });
  }, []);
  const input = useSiteQueryInput(card, "geo");
  const definitionId = input.slot?.type?.definitionId ?? "";
  const supported = Boolean(input.siteId && categoryMeasure(definitionId));
  const query = useQuery({
    queryKey: [
      "custom-dashboard",
      "geo-points",
      input.siteId,
      input.window.from,
      input.window.to,
      input.window.timeZone,
      filterQueryKey(input.filters),
    ],
    queryFn: ({ signal }) =>
      scheduleCardRead(signal, () =>
        fetchOverviewGeoPoints(
          input.siteId ?? "",
          input.window,
          input.filters,
          {
            signal,
            applyGeoFilter: true,
          },
        ),
      ),
    enabled: input.ready && supported,
    staleTime: 60_000,
  });
  const status = settle(
    supported,
    input.filterOk,
    query,
    (query.data?.countryCounts.length ?? 0) === 0,
  );
  const measureKey = categoryMeasure(definitionId);
  const presentCountry = useCategoryPresentation(
    "geo.country",
    locale,
    messages,
  );
  const topCountries = useMemo(
    () =>
      measureKey
        ? [...(query.data?.countryCounts ?? [])]
            .sort((a, b) => b[measureKey] - a[measureKey])
            .slice(0, 3)
        : [],
    [measureKey, query.data],
  );
  return (
    <CardShell
      title={
        card.title ||
        (messages.customDashboards.dimensions as Record<string, string>)[
          "geo.country"
        ] ||
        ""
      }
      meta={definitionLabel(
        messages.customDashboards.definitions as Record<string, string>,
        definitionId,
      )}
      status={status}
      messages={messages}
    >
      {status === "ready" && query.data ? (
        <div className="flex h-full min-h-0 flex-col">
          <div ref={measure} className="min-h-0 flex-1 px-1 pb-1">
            {globe && !box ? null : (
              <GeoPointsMapIsland
                locale={locale}
                messages={messages}
                points={query.data.data}
                countryCounts={query.data.countryCounts}
                heightClassName="h-full"
                bordered={false}
                globeZoom={box ? globeZoomFor(box) : undefined}
                projectionMode={globe ? "globe" : "mercator"}
                autoRotate={globe}
              />
            )}
          </div>
          {size !== "fat" && measureKey ? (
            // The leading countries stay readable even before (or without)
            // the map tiles, like the list beside the location page map.
            <ol className="shrink-0 border-t border-border/60 px-4 py-1.5">
              {topCountries.map((row) => {
                const presentation = presentCountry(row.country);
                return (
                  <li
                    key={row.country}
                    className="flex h-7 items-center justify-between gap-3 text-xs"
                  >
                    <CategoryLabel presentation={presentation} />
                    <span className="shrink-0 font-mono tabular-nums text-muted-foreground">
                      {numberFormat(locale, row[measureKey])}
                    </span>
                  </li>
                );
              })}
            </ol>
          ) : null}
        </div>
      ) : null}
    </CardShell>
  );
}

/** Day-of-week × hour, summed from hourly buckets in the dashboard zone. */
export function HeatmapCard({ card, locale, messages }: CardProps) {
  const input = useSiteQueryInput(card, "cells");
  const definitionId = input.slot?.type?.definitionId ?? "";
  const measure =
    definitionId === "traffic.views"
      ? "views"
      : definitionId === "traffic.sessions"
        ? "sessions"
        : null;
  const supported = Boolean(input.siteId && measure);
  const hourly = { ...input.window, interval: "hour" as const };
  const query = useQuery(
    siteOverviewQueryOptions(
      input.siteId ?? "",
      hourly,
      input.filters,
      input.ready && supported,
    ),
  );
  const cells = useMemo(
    () =>
      query.data?.detail && measure
        ? hourlyMatrix(query.data.detail.data, measure, input.window.timeZone)
        : [],
    [input.window.timeZone, measure, query.data],
  );
  const max = Math.max(1, ...cells.map((cell) => cell.value));
  // Scale from the quietest hour, not zero: busy and quiet hours stay
  // distinguishable when every hour has some traffic.
  const min = Math.min(max, ...cells.map((cell) => cell.value));
  const intensity = (value: number) =>
    max > min ? (value - min) / (max - min) : value > 0 ? 1 : 0;
  const status = settle(
    supported,
    input.filterOk,
    query,
    cells.every((cell) => cell.value === 0),
  );
  const dayShort = new Intl.DateTimeFormat(locale, {
    weekday: "short",
    timeZone: "UTC",
  });
  const dayLong = new Intl.DateTimeFormat(locale, {
    weekday: "long",
    timeZone: "UTC",
  });
  const measureLabel = definitionLabel(
    messages.customDashboards.definitions as Record<string, string>,
    definitionId,
  );
  return (
    <CardShell
      // Named for what it shows, like the ranking cards; the measure is the
      // secondary header text.
      title={card.title || messages.customDashboards.card.activeHours}
      meta={measureLabel}
      status={status}
      messages={messages}
    >
      {status === "ready" ? (
        // The analysis pages' hover tooltip, not the browser's title.
        <AnalyticsTooltipProvider>
          <div
            className="grid h-full min-h-0 gap-0.5 px-4 pb-3"
            style={{
              gridTemplateColumns: "auto repeat(24, minmax(0, 1fr))",
              gridTemplateRows: "repeat(7, minmax(0, 1fr)) auto",
            }}
          >
            {Array.from({ length: 7 }, (_, day) => {
              // 2024-01-01 is a Monday.
              const date = new Date(Date.UTC(2024, 0, 1 + day));
              return (
                <div key={day} className="contents">
                  <span className="flex items-center pr-1.5 text-[10px] leading-none text-muted-foreground">
                    {dayShort.format(date)}
                  </span>
                  {cells
                    .filter((cell) => cell.day === day)
                    .map((cell) => {
                      const hour = (value: number) =>
                        `${String(value).padStart(2, "0")}:00`;
                      return (
                        <AnalyticsTooltipTarget
                          key={cell.hour}
                          className="block min-h-0"
                          contentKey={`heatmap:${day}:${cell.hour}:${cell.value}`}
                          content={
                            <div className="grid gap-1.5 whitespace-nowrap">
                              <span className="font-medium">
                                {dayLong.format(date)} {hour(cell.hour)}–
                                {hour(cell.hour + 1)}
                              </span>
                              <span className="flex items-center justify-between gap-4">
                                <span className="text-background/70">
                                  {measureLabel}
                                </span>
                                <span className="font-mono tabular-nums">
                                  {numberFormat(locale, cell.value)}
                                </span>
                              </span>
                            </div>
                          }
                        >
                          <span
                            aria-label={`${dayLong.format(date)} ${hour(cell.hour)} · ${numberFormat(locale, cell.value)}`}
                            className="block h-full transition-[outline-color] outline-1 -outline-offset-1 outline-transparent hover:outline-foreground/50"
                            style={{
                              background: continuousColor(
                                intensity(cell.value),
                              ),
                            }}
                          />
                        </AnalyticsTooltipTarget>
                      );
                    })}
                </div>
              );
            })}
            <span />
            {Array.from({ length: 24 }, (_, hour) => (
              <span
                key={hour}
                className="pt-1 text-center font-mono text-[10px] leading-none text-muted-foreground"
              >
                {hour % 6 === 0 ? hour : ""}
              </span>
            ))}
          </div>
        </AnalyticsTooltipProvider>
      ) : null}
    </CardShell>
  );
}

export function RadarCard({ card, locale, messages }: CardProps) {
  const { definitionId, dimension, series, status } = useCategory(card, "axes");
  const present = useCategoryPresentation(dimension, locale, messages);
  const data = (series?.items ?? []).slice(0, 6).map((item) => ({
    label: present(item.label).label,
    value: item.value,
  }));
  const heading = cardHeading(card, messages, definitionId, dimension);
  return (
    <CardShell
      title={heading.title}
      meta={heading.metric}
      status={data.length < 3 && status === "ready" ? "empty" : status}
      messages={messages}
    >
      {status === "ready" && data.length >= 3 ? (
        <ChartContainer
          config={{
            value: { label: definitionId, color: "var(--color-chart-3)" },
          }}
          className="aspect-auto h-full min-h-0 w-full px-2 pb-3"
        >
          <RadarChart data={data} outerRadius="68%">
            <PolarGrid stroke="var(--color-border)" />
            <PolarAngleAxis
              dataKey="label"
              tick={{ fontSize: 10, fill: "var(--color-muted-foreground)" }}
            />
            <Radar
              dataKey="value"
              stroke={SINGLE_SERIES_COLOR}
              strokeWidth={1.5}
              fill={SINGLE_SERIES_COLOR}
              fillOpacity={0.2}
              isAnimationActive={false}
            />
          </RadarChart>
        </ChartContainer>
      ) : null}
      <span className="sr-only">{numberFormat(locale, data.length)}</span>
    </CardShell>
  );
}
