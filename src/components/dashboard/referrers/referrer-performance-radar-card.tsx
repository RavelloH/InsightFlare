import { memo, useEffect, useMemo, useState } from "react";
import {
  buildPerformanceRadarMaxByMetric,
  PerformanceRadarChart,
} from "@insightflare/product-ui/charts";
import { AdaptiveSiteIcon } from "@insightflare/product-ui/site-icon";
import { AsyncContent as ContentSwitch } from "@insightflare/ui/async-content";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Card, CardContent, CardTitle } from "@insightflare/ui/card";
import { RiShareForwardLine } from "@remixicon/react";
import { queryOptions, useQuery } from "@tanstack/react-query";

import {
  dashboardComparisonLabel,
  useDashboardComparisonQuery,
} from "@/components/dashboard/comparison/use-dashboard-comparison-query";
import { useDashboardQueryReady } from "@/components/dashboard/shell/dashboard-query-provider";
import { fetchReferrerRadar } from "@/lib/dashboard/client/data/index";
import { REFERRER_RADAR_LIMIT } from "@/lib/dashboard/client/data/referrers";
import type { PrivateReadTransport } from "@/lib/dashboard/client/data/types";
import {
  fetchPrivateSiteMetadata,
  radarMetadataFields,
} from "@/lib/dashboard/client/site-metadata";
import type { DashboardComparisonQuery } from "@/lib/dashboard/comparison-query";
import { filterQueryKey } from "@/lib/dashboard/filter-query-key";
import { intlLocale } from "@/lib/dashboard/format";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import { decodeUrlDisplayValue } from "@/lib/dashboard/url-display";
import type { ReferrerRadarItem } from "@/lib/dashboard-api/client/edge";
import { externalServices } from "@/lib/external-services";
import type { FilterDocument } from "@/lib/filter-contract/index";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
const CHART_COLORS = [
  "var(--color-chart-1)",
  "var(--color-chart-2)",
  "var(--color-chart-3)",
  "var(--color-chart-4)",
] as const;
const COMPARISON_CHART_COLOR = "var(--color-chart-secondary-3)";
const EMPTY_RADAR_ITEMS: ReferrerRadarItem[] = [];
interface ReferrerMetadata {
  finalUrl?: string;
  canonicalUrl?: string;
  title?: string;
  h1?: string;
  description?: string;
  firstParagraph?: string;
  icon?: string;
  siteName?: string;
  author?: string;
  language?: string;
  keywords?: string;
  publishedTime?: string;
  modifiedTime?: string;
}
const referrerMetadataCache = new Map<string, ReferrerMetadata | null>();
const referrerMetadataPromiseCache = new Map<
  string,
  Promise<ReferrerMetadata | null>
>();
function normalizeReferrerLabel(value: string, directLabel: string): string {
  const raw = value.trim();
  if (!raw) return directLabel;
  return raw.replace(/^[a-z][a-z\d+\-.]*:\/\//i, "").replace(/\/+.*$/, "");
}
function buildReferrerRequestUrl(referrer: string): string | null {
  const normalized = normalizeReferrerLabel(referrer, "").trim();
  if (!normalized) return null;
  try {
    return new URL(`https://${normalized}`).toString();
  } catch {
    return null;
  }
}
function sanitizeMetadata(
  payload: Record<string, unknown>,
  allowIconOnly = false,
): ReferrerMetadata | null {
  const title = String(payload.title ?? "").trim();
  const h1 = String(payload.h1 ?? "").trim();
  const description = String(payload.description ?? "").trim();
  const firstParagraph = String(payload.firstParagraph ?? "").trim();
  const canonicalUrl = String(payload.canonicalUrl ?? "").trim();
  const finalUrl = String(payload.finalUrl ?? "").trim();
  const icon = String(payload.icon ?? "").trim();
  const siteName = String(payload.siteName ?? "").trim();
  const author = String(payload.author ?? "").trim();
  const language = String(payload.language ?? "").trim();
  const keywords = String(payload.keywords ?? "").trim();
  const publishedTime = String(payload.publishedTime ?? "").trim();
  const modifiedTime = String(payload.modifiedTime ?? "").trim();

  if (
    !title &&
    !h1 &&
    !description &&
    !firstParagraph &&
    !canonicalUrl &&
    !finalUrl &&
    !siteName &&
    !(allowIconOnly && icon)
  ) {
    return null;
  }

  return {
    ...(title ? { title } : {}),
    ...(h1 ? { h1 } : {}),
    ...(description ? { description } : {}),
    ...(firstParagraph ? { firstParagraph } : {}),
    ...(canonicalUrl ? { canonicalUrl } : {}),
    ...(finalUrl ? { finalUrl } : {}),
    ...(icon ? { icon } : {}),
    ...(siteName ? { siteName } : {}),
    ...(author ? { author } : {}),
    ...(language ? { language } : {}),
    ...(keywords ? { keywords } : {}),
    ...(publishedTime ? { publishedTime } : {}),
    ...(modifiedTime ? { modifiedTime } : {}),
  };
}
async function fetchReferrerMetadata(
  referrer: string,
  isPublic: boolean,
): Promise<ReferrerMetadata | null> {
  const normalized = normalizeReferrerLabel(referrer, "").trim();
  if (!normalized) return null;
  const key = (isPublic ? "public:" : "private:") + normalized;
  if (referrerMetadataCache.has(key)) {
    return referrerMetadataCache.get(key) ?? null;
  }
  const pending = referrerMetadataPromiseCache.get(key);
  if (pending) return pending;

  const targetUrl = buildReferrerRequestUrl(normalized);
  if (!targetUrl) {
    if (isPublic) referrerMetadataCache.set(key, null);
    return null;
  }
  if (!isPublic) {
    // The shared private client owns cache expiry and in-flight deduplication.
    return sanitizeMetadata(
      await fetchPrivateSiteMetadata(targetUrl, radarMetadataFields),
      true,
    );
  }

  const promise = fetch(
    // Public shares retain the existing external service behavior.
    `${externalServices().siteMetaBaseUrl}/?url=${encodeURIComponent(targetUrl)}`,
    { cache: "force-cache" },
  )
    .then(async (response) =>
      response.ok ? ((await response.json()) as Record<string, unknown>) : null,
    )
    .then((payload) => {
      const metadata = payload ? sanitizeMetadata(payload) : null;
      referrerMetadataCache.set(key, metadata);
      return metadata;
    })
    .catch(() => {
      referrerMetadataCache.set(key, null);
      return null;
    })
    .finally(() => {
      referrerMetadataPromiseCache.delete(key);
    });

  referrerMetadataPromiseCache.set(key, promise);
  return promise;
}
function domainMonogram(label: string): string {
  const normalized = label.trim();
  if (!normalized) return "?";
  return normalized.slice(0, 1).toUpperCase();
}
function formatMetadataDate(
  locale: Locale,
  value: string | undefined,
): string | null {
  const raw = String(value ?? "").trim();
  if (!raw) return null;
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return null;
  return new Intl.DateTimeFormat(intlLocale(locale), {
    year: "numeric",
    month: "short",
    day: "numeric",
  }).format(date);
}
function ReferrerMetadataPanel({
  label,
  metadata,
  loading,
  direct,
  locale,
  messages,
}: {
  label: string;
  metadata: ReferrerMetadata | null | undefined;
  loading: boolean;
  direct: boolean;
  locale: Locale;
  messages: AppMessages;
}) {
  const title = direct
    ? messages.overview.direct
    : metadata?.title || metadata?.h1 || decodeUrlDisplayValue(label);
  const description = direct
    ? messages.referrers.directSourceNote
    : metadata?.description || metadata?.firstParagraph || null;
  const author = direct ? null : String(metadata?.author ?? "").trim() || null;
  const language = direct
    ? null
    : String(metadata?.language ?? "").trim() || null;
  const keywords = direct
    ? null
    : String(metadata?.keywords ?? "").trim() || null;
  const publishedLabel = direct
    ? null
    : formatMetadataDate(
        locale,
        metadata?.publishedTime || metadata?.modifiedTime,
      );
  const urlTarget = direct ? null : buildReferrerRequestUrl(label);
  const displayLabel = direct
    ? messages.overview.direct
    : decodeUrlDisplayValue(label);
  const transitionKey = [
    label,
    loading ? "loading" : "ready",
    title,
    description,
    author,
    language,
    keywords,
    publishedLabel,
  ].join("|");

  return (
    <AutoTransition
      className="h-[152px] min-w-0 overflow-hidden sm:h-[220px]"
      initial={false}
      duration={0.2}
      type="fade"
      presenceMode="sync"
    >
      <div
        key={transitionKey}
        className="flex h-full min-w-0 flex-col overflow-hidden"
      >
        <div className="min-w-0 space-y-2 sm:space-y-4">
          <div className="flex h-10 min-w-0 items-center gap-3">
            <AdaptiveSiteIcon
              src={metadata?.icon}
              fallback={domainMonogram(label)}
              size={28}
              className="rounded-[4px] border border-border/60 overflow-hidden"
              fallbackClassName="bg-muted/20 text-[11px] font-semibold"
            />

            <div className="min-w-0">
              {urlTarget ? (
                <a
                  href={urlTarget}
                  target="_blank"
                  rel="noreferrer"
                  className="line-clamp-2 block break-all text-sm font-semibold tracking-tight transition-colors hover:text-foreground"
                >
                  {displayLabel}
                </a>
              ) : (
                <p className="line-clamp-2 break-all text-sm font-semibold tracking-tight">
                  {displayLabel}
                </p>
              )}
            </div>
          </div>

          <div className="space-y-1.5 sm:space-y-2">
            <p className="h-5 overflow-hidden text-sm font-medium leading-snug line-clamp-1 sm:h-10 sm:line-clamp-2">
              {loading ? messages.common.loading : title}
            </p>
            <p className="h-10 overflow-hidden text-xs/relaxed text-muted-foreground line-clamp-2 sm:h-[3.75rem] sm:line-clamp-3">
              {loading
                ? messages.common.loading
                : description || messages.common.noData}
            </p>
          </div>
        </div>

        <div className="mt-auto h-8 overflow-hidden pt-2 sm:h-10 sm:pt-4">
          {author || language || keywords || publishedLabel ? (
            <div className="flex h-6 min-w-0 flex-nowrap gap-2 overflow-hidden">
              {author ? (
                <span className="max-w-32 shrink-0 truncate whitespace-nowrap rounded-[3px] border border-border/60 px-1.5 py-0.5 text-[10px] text-muted-foreground">
                  {author}
                </span>
              ) : null}
              {language ? (
                <span className="max-w-16 shrink-0 truncate whitespace-nowrap rounded-[3px] border border-border/60 px-1.5 py-0.5 text-[10px] uppercase text-muted-foreground">
                  {language}
                </span>
              ) : null}
              {keywords ? (
                <span className="max-w-36 shrink-0 truncate whitespace-nowrap rounded-[3px] border border-border/60 px-1.5 py-0.5 text-[10px] text-muted-foreground">
                  {keywords}
                </span>
              ) : null}
              {publishedLabel ? (
                <span className="max-w-28 shrink-0 truncate whitespace-nowrap rounded-[3px] border border-border/60 px-1.5 py-0.5 text-[10px] text-muted-foreground">
                  {publishedLabel}
                </span>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>
    </AutoTransition>
  );
}
interface ReferrerPerformanceRadarCardProps {
  locale: Locale;
  messages: AppMessages;
  siteId: string;
  window: TimeWindow;
  filters: FilterDocument;
  transport?: PrivateReadTransport;
}
export function referrerRadarQueryOptions(input: {
  siteId: string;
  window: TimeWindow;
  filters: FilterDocument;
  comparisonQuery: DashboardComparisonQuery | null;
  transport?: PrivateReadTransport;
  enabled?: boolean;
}) {
  const {
    siteId,
    window: tw,
    filters,
    comparisonQuery,
    transport,
    enabled: queryReady = true,
  } = input;
  const filtersKey = filterQueryKey(filters);
  const comparisonFiltersKey = comparisonQuery
    ? filterQueryKey(comparisonQuery.filters)
    : "none";
  return queryOptions({
    queryKey: [
      "dashboard",
      "referrer-performance-radar",
      siteId,
      tw.from,
      tw.to,
      tw.timeZone,
      filtersKey,
      comparisonQuery?.mode ?? "none",
      comparisonQuery?.window.from ?? "none",
      comparisonQuery?.window.to ?? "none",
      comparisonQuery?.window.interval ?? "none",
      comparisonQuery?.window.timeZone ?? "none",
      comparisonFiltersKey,
    ],
    queryFn: async ({ signal }) => {
      const fetchRadarData = async (
        requestedWindow: TimeWindow,
        requestedFilters: FilterDocument,
      ) => {
        try {
          const response = await fetchReferrerRadar(
            siteId,
            requestedWindow,
            requestedFilters,
            {
              limit: REFERRER_RADAR_LIMIT,
              signal,
              ...(transport ? { transport } : {}),
            },
          );
          return Array.isArray(response.data)
            ? response.data.slice(0, REFERRER_RADAR_LIMIT)
            : [];
        } catch (error) {
          if (error instanceof Error && error.name === "AbortError")
            throw error;
          return [] as ReferrerRadarItem[];
        }
      };

      const [current, comparison] = await Promise.all([
        fetchRadarData(tw, filters),
        comparisonQuery
          ? fetchRadarData(comparisonQuery.window, comparisonQuery.filters)
          : Promise.resolve(null),
      ]);
      return { current, comparison };
    },
    enabled: queryReady,
  });
}
export const ReferrerPerformanceRadarCard = memo(
  function ReferrerPerformanceRadarCard({
    locale,
    messages,
    siteId,
    window: tw,
    filters,
    transport,
  }: ReferrerPerformanceRadarCardProps) {
    const queryReady = useDashboardQueryReady();
    const isPublic = siteId.startsWith("public:");
    const [metadataByReferrer, setMetadataByReferrer] = useState<
      Record<string, ReferrerMetadata | null | undefined>
    >({});
    const comparisonQuery = useDashboardComparisonQuery(tw, filters);
    const radarQuery = useQuery(
      referrerRadarQueryOptions({
        siteId,
        window: tw,
        filters,
        comparisonQuery,
        transport,
        enabled: queryReady,
      }),
    );
    const data = radarQuery.data?.current ?? EMPTY_RADAR_ITEMS;
    const comparisonData = radarQuery.data?.comparison ?? EMPTY_RADAR_ITEMS;
    const loading = radarQuery.isPending;
    const comparisonLabel = dashboardComparisonLabel(messages, comparisonQuery);
    const comparisonByReferrer = useMemo(
      () => new Map(comparisonData.map((item) => [item.referrer, item])),
      [comparisonData],
    );

    useEffect(() => {
      let active = true;
      const nextMetadataState: Record<
        string,
        ReferrerMetadata | null | undefined
      > = {};

      for (const item of data) {
        const normalized = normalizeReferrerLabel(item.referrer, "").trim();
        if (!normalized) {
          nextMetadataState[item.referrer] = null;
          continue;
        }
        const key = (isPublic ? "public:" : "private:") + normalized;
        nextMetadataState[item.referrer] =
          isPublic && referrerMetadataCache.has(key)
            ? referrerMetadataCache.get(key)
            : undefined;
      }

      setMetadataByReferrer(nextMetadataState);

      for (const item of data) {
        const normalized = normalizeReferrerLabel(item.referrer, "").trim();
        const key = (isPublic ? "public:" : "private:") + normalized;
        if (!normalized || (isPublic && referrerMetadataCache.has(key)))
          continue;
        void fetchReferrerMetadata(item.referrer, isPublic).then((metadata) => {
          if (!active) return;
          setMetadataByReferrer((current) => {
            if (!(item.referrer in current)) return current;
            return {
              ...current,
              [item.referrer]: metadata,
            };
          });
        });
      }

      return () => {
        active = false;
      };
    }, [data, isPublic]);

    const metricLabels = useMemo(
      () => ({
        duration: messages.referrers.radarDuration,
        engagement: messages.referrers.radarEngagement,
        depth: messages.referrers.radarDepth,
        loyalty: messages.referrers.radarLoyalty,
        frequency: messages.referrers.radarFrequency,
        traffic: messages.referrers.radarTraffic,
      }),
      [messages],
    );

    const maxByMetric = useMemo(() => {
      const metrics = data.flatMap((item) => [
        item.metrics,
        comparisonByReferrer.get(item.referrer)?.metrics,
      ]);
      return buildPerformanceRadarMaxByMetric(
        metrics.filter((item): item is ReferrerRadarItem["metrics"] =>
          Boolean(item),
        ),
      );
    }, [comparisonByReferrer, data]);

    const hasContent = data.length > 0;

    return (
      <section className="space-y-4">
        <div className="space-y-1">
          <CardTitle className="inline-flex items-center gap-2">
            <RiShareForwardLine className="size-4" />
            {messages.referrers.radarTitle}
          </CardTitle>
          <p className="text-sm text-muted-foreground">
            {messages.referrers.radarSubtitle}
          </p>
        </div>

        <ContentSwitch
          loading={loading}
          hasContent={hasContent}
          loadingLabel={messages.common.loading}
          emptyContent={<p>{messages.common.noData}</p>}
          minHeightClassName="min-h-[320px]"
          initial={false}
        >
          <div className="grid gap-4 md:grid-cols-2">
            {data.map((item, index) => {
              const color = CHART_COLORS[index % CHART_COLORS.length];
              const comparisonItem = comparisonByReferrer.get(item.referrer);
              const label = normalizeReferrerLabel(
                item.referrer,
                messages.overview.direct,
              );
              const metadata = metadataByReferrer[item.referrer];
              const metadataLoading =
                item.referrer.trim().length > 0 && metadata === undefined;

              return (
                <Card
                  key={`${item.referrer || "__direct__"}-${index}`}
                  size="sm"
                  className="h-full"
                >
                  <CardContent className="grid min-w-0 grid-cols-[minmax(0,1fr)_152px] items-stretch gap-4 sm:grid-cols-[minmax(0,1fr)_220px]">
                    <ReferrerMetadataPanel
                      label={label}
                      metadata={metadata}
                      loading={metadataLoading}
                      direct={item.referrer.trim().length === 0}
                      locale={locale}
                      messages={messages}
                    />
                    <div className="flex min-w-0 flex-col items-center justify-center">
                      <div className="size-[152px] max-w-full sm:size-[220px]">
                        <PerformanceRadarChart
                          itemLabel={label}
                          metrics={item.metrics}
                          maxByMetric={maxByMetric}
                          metricLabels={metricLabels}
                          color={color}
                          locale={locale}
                          comparisonMetrics={comparisonItem?.metrics}
                          comparisonColor={COMPARISON_CHART_COLOR}
                          comparisonLabel={comparisonLabel}
                        />
                      </div>
                      {comparisonItem ? (
                        <div className="flex items-center gap-1.5 text-xs">
                          <span
                            className="size-2.5 shrink-0 rounded-none"
                            style={{
                              backgroundColor: COMPARISON_CHART_COLOR,
                            }}
                          />
                          <span className="font-medium">{comparisonLabel}</span>
                        </div>
                      ) : null}
                    </div>
                  </CardContent>
                </Card>
              );
            })}
          </div>
        </ContentSwitch>
      </section>
    );
  },
);
