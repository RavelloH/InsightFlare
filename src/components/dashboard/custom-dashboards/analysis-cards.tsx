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

import {
  scheduleCardRead,
  siteOverviewQueryOptions,
  useBindingContext,
} from "./card-data";
import { CardShell, type CardStatus } from "./card-shell";
import { cardTitle, useCategory } from "./category-cards";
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
        <ol className="flex h-full min-h-0 flex-col gap-1 overflow-hidden px-3 pb-2">
          {steps.map((step) => {
            const share = first > 0 ? step.progression.count / first : 0;
            return (
              <li key={step.stepId} className="min-h-0 flex-1 space-y-0.5">
                <div className="flex items-baseline justify-between gap-2 text-xs">
                  <span className="min-w-0 truncate">
                    {step.index + 1}. {names.get(step.stepId)}
                  </span>
                  <span className="shrink-0 font-mono tabular-nums text-muted-foreground">
                    {numberFormat(locale, step.progression.count)} ·{" "}
                    {percentFormatWithOneDecimal(
                      locale,
                      step.progression.conversionRate,
                    )}
                  </span>
                </div>
                <div className="h-2 bg-muted/50">
                  <div
                    className="h-full bg-primary/70"
                    style={{ width: `${share * 100}%` }}
                  />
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
        <div className="h-full min-h-0 overflow-hidden px-3 pb-2">
          <table className="w-full table-fixed text-[11px]">
            <tbody>
              {cohorts.map((cohort) => (
                <tr key={cohort.bucket}>
                  <td className="w-20 truncate py-0.5 pr-1 font-mono text-muted-foreground">
                    {numberFormat(locale, cohort.size)}
                  </td>
                  {Array.from({ length: periods }, (_, index) => {
                    const period = cohort.periods[index];
                    // A future period has no data yet: blank, not 0%.
                    if (!period) return <td key={index} className="p-0.5" />;
                    return (
                      <td key={index} className="p-0.5">
                        <div
                          className="flex h-5 items-center justify-center font-mono tabular-nums"
                          style={{
                            background: `color-mix(in oklch, var(--color-chart-3) ${Math.round(period.rate * 100)}%, transparent)`,
                          }}
                          title={percentFormatWithOneDecimal(
                            locale,
                            period.rate,
                          )}
                        >
                          {Math.round(period.rate * 100)}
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
        <div ref={measure} className="h-full min-h-0 px-1 pb-1">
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
  const days = new Intl.DateTimeFormat(locale, { weekday: "narrow" });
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
          className="grid h-full min-h-0 gap-px px-3 pb-3"
          style={{ gridTemplateColumns: "auto repeat(24, minmax(0, 1fr))" }}
        >
          {Array.from({ length: 7 }, (_, day) => (
            <div key={day} className="contents">
              <span className="pr-1 text-[10px] leading-none text-muted-foreground">
                {/* 2024-01-01 is a Monday. */}
                {days.format(new Date(Date.UTC(2024, 0, 1 + day)))}
              </span>
              {cells
                .filter((cell) => cell.day === day)
                .map((cell) => (
                  <div
                    key={cell.hour}
                    title={`${cell.hour}:00 · ${numberFormat(locale, cell.value)}`}
                    style={{
                      // One hue, intensity by opacity: mixing hues drifts colours.
                      background: "var(--color-chart-3)",
                      opacity: 0.06 + 0.94 * (cell.value / max),
                    }}
                  />
                ))}
            </div>
          ))}
        </div>
      ) : null}
    </CardShell>
  );
}

export function RadarCard({ card, locale, messages }: CardProps) {
  const { definitionId, dimension, series, status } = useCategory(card, "axes");
  const data = (series?.items ?? []).slice(0, 6).map((item) => ({
    label: item.label || "—",
    value: item.value,
  }));
  return (
    <CardShell
      title={cardTitle(card, messages, definitionId, dimension)}
      status={data.length < 3 && status === "ready" ? "empty" : status}
      messages={messages}
    >
      {status === "ready" && data.length >= 3 ? (
        <ChartContainer
          config={{
            value: { label: definitionId, color: "var(--color-chart-3)" },
          }}
          className="aspect-auto h-full min-h-0 w-full pb-2"
        >
          <RadarChart data={data} outerRadius="70%">
            <PolarGrid />
            <PolarAngleAxis dataKey="label" fontSize={10} />
            <Radar
              dataKey="value"
              stroke="var(--color-chart-3)"
              fill="var(--color-chart-3)"
              fillOpacity={0.25}
              isAnimationActive={false}
            />
          </RadarChart>
        </ChartContainer>
      ) : null}
      <span className="sr-only">{numberFormat(locale, data.length)}</span>
    </CardShell>
  );
}
