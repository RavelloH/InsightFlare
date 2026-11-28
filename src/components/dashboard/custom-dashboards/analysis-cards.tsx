import { useCallback, useMemo, useState } from "react";
import { ChartContainer } from "@insightflare/ui/chart";
import { useQuery } from "@tanstack/react-query";
import { PolarAngleAxis, PolarGrid, Radar, RadarChart } from "recharts";

import { GeoPointsMapIsland } from "@/components/dashboard/geo/geo-points-map-island";
import { funnelStepLabel } from "@/components/dashboard/site-pages/funnels/funnel-visualization";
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
import {
  numberFormat,
  percentFormatWithOneDecimal,
} from "@/lib/dashboard/format";
import { FILTER_DOCUMENT_VERSION } from "@/lib/filter-contract";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { cn } from "@/lib/utils";

import {
  scheduleCardRead,
  siteOverviewQueryOptions,
  useBindingContext,
} from "./card-data";
import { CardShell, type CardStatus } from "./card-shell";
import { cardHeading, useCategory } from "./category-cards";
import { CategoryLabel, useCategoryPresentation } from "./category-labels";
import { definitionLabel } from "./format";

interface CardProps {
  readonly card: DashboardCard;
  readonly size: CardSize;
  readonly locale: Locale;
  readonly messages: AppMessages;
}

const EMPTY = { version: FILTER_DOCUMENT_VERSION, root: null } as const;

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
  const steps = query.data?.data.analysis.steps ?? [];
  const names = new Map(
    // Same naming as the funnel page: the configured name, else a readable
    // description of the step condition.
    (query.data?.data.funnel.steps ?? []).map((step) => [
      step.id,
      funnelStepLabel(step, messages),
    ]),
  );
  const first = steps[0]?.progression.count ?? 0;
  const status = settle(supported, input.filterOk, query, steps.length === 0);
  return (
    <CardShell
      title={card.title || query.data?.data.funnel.name || ""}
      status={status}
      messages={messages}
    >
      {status === "ready" ? (
        <ol className="flex h-full min-h-0 flex-col justify-evenly gap-2 overflow-hidden px-4 pb-3">
          {steps.map((step) => {
            const share = first > 0 ? step.progression.count / first : 0;
            return (
              <li key={step.stepId} className="min-h-0 space-y-1.5">
                <div className="flex items-center gap-2 text-xs">
                  <span className="inline-flex size-5 shrink-0 items-center justify-center bg-muted font-mono text-[11px] text-muted-foreground">
                    {step.index + 1}
                  </span>
                  <span className="min-w-0 flex-1 truncate font-medium">
                    {names.get(step.stepId)}
                  </span>
                  <span className="shrink-0 font-mono tabular-nums text-muted-foreground">
                    {numberFormat(locale, step.progression.count)}
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  <div className="relative h-3 min-w-0 flex-1 bg-muted">
                    <div
                      className="absolute inset-y-0 left-0 bg-primary transition-[width] duration-300 motion-reduce:transition-none"
                      style={{
                        width:
                          share <= 0 ? "0%" : `${Math.max(2, share * 100)}%`,
                      }}
                    />
                  </div>
                  <span className="w-12 shrink-0 text-right font-mono text-[11px] leading-none text-muted-foreground tabular-nums">
                    {percentFormatWithOneDecimal(locale, share)}
                  </span>
                </div>
              </li>
            );
          })}
        </ol>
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
  const cohorts = (query.data?.cohorts ?? []).slice(-8);
  const periods = Math.min(
    8,
    Math.max(0, ...cohorts.map((cohort) => cohort.periods.length)),
  );
  const status = settle(supported, input.filterOk, query, cohorts.length === 0);
  return (
    <CardShell
      title={
        card.title ||
        (messages.customDashboards.visualizations as Record<string, string>)
          .retention
      }
      status={status}
      messages={messages}
    >
      {status === "ready" ? (
        <div className="h-full min-h-0 overflow-hidden px-4 pb-3">
          <table className="w-full table-fixed border-separate border-spacing-0.5 text-[11px]">
            <thead>
              <tr className="text-muted-foreground">
                <th className="w-16 pb-1 text-left font-normal">
                  {messages.customDashboards.cohort}
                </th>
                {Array.from({ length: periods }, (_, index) => (
                  <th
                    key={index}
                    className="pb-1 text-center font-mono font-normal"
                  >
                    {granularity === "day" ? `D${index}` : `W${index}`}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {cohorts.map((cohort) => (
                <tr key={cohort.bucket}>
                  <td className="truncate pr-1 font-mono tabular-nums text-muted-foreground">
                    {numberFormat(locale, cohort.size)}
                  </td>
                  {Array.from({ length: periods }, (_, index) => {
                    const period = cohort.periods[index];
                    // A future period has no data yet: blank, not 0%.
                    if (!period) return <td key={index} />;
                    const strength = Math.round(
                      8 + Math.min(1, period.rate) * 72,
                    );
                    return (
                      <td key={index}>
                        <div
                          className={cn(
                            "flex h-6 items-center justify-center font-mono tabular-nums",
                            strength > 50 && "text-white dark:text-background",
                          )}
                          style={{
                            background: `color-mix(in srgb, var(--color-chart-4) ${strength}%, var(--color-muted))`,
                          }}
                          title={percentFormatWithOneDecimal(
                            locale,
                            period.rate,
                          )}
                        >
                          {Math.round(period.rate * 100)}%
                        </div>
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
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
        definitionLabel(
          messages.customDashboards.definitions as Record<string, string>,
          definitionId,
        )
      }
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
  return (
    <CardShell
      title={
        card.title ||
        definitionLabel(
          messages.customDashboards.definitions as Record<string, string>,
          definitionId,
        )
      }
      status={status}
      messages={messages}
    >
      {status === "ready" ? (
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
                  .map((cell) => (
                    <div
                      key={cell.hour}
                      title={`${dayLong.format(date)} ${String(cell.hour).padStart(2, "0")}:00 · ${numberFormat(locale, cell.value)}`}
                      className="min-h-0"
                      style={{
                        background: `color-mix(in srgb, var(--color-chart-4) ${Math.round(6 + 74 * (cell.value / max))}%, var(--color-muted))`,
                      }}
                    />
                  ))}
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
              stroke="var(--color-chart-1)"
              strokeWidth={1.5}
              fill="var(--color-chart-1)"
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
