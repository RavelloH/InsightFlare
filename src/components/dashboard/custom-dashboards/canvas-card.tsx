import {
  lazy,
  Suspense,
  useCallback,
  useMemo,
  useSyncExternalStore,
} from "react";
import { useQuery } from "@tanstack/react-query";

import { useDashboardComparisonQuery } from "@/components/dashboard/comparison/use-dashboard-comparison-query";
import { readRealtimeOnlineTrend } from "@/components/dashboard/realtime/realtime-trend-data";
import { useDashboardQuery } from "@/components/dashboard/shell/dashboard-query-provider";
import { datasetValue, type TypedDataset } from "@/lib/analytics/dataset";
import type { CanvasCardSelection } from "@/lib/custom-dashboards/client/api";
import { canvasCardReadIdentity } from "@/lib/custom-dashboards/contract/canvas-http";
import type { DataSource } from "@/lib/custom-dashboards/contract/config";
import {
  type DashboardConfigV2,
  PRIVATE_HOURLY_VISIT_MAX_POINTS,
  privateCanvasHourlyEvent,
  privateCanvasHourlyVisit,
  privateCanvasIndependentVisitMetric,
  privateCanvasObservedHistogram,
  privateCanvasPageEventConversion,
  type PrivateCanvasPreviewCard,
} from "@/lib/custom-dashboards/contract/config-v2";
import type { CardSize } from "@/lib/custom-dashboards/contract/sizes";
import type { CanvasCardRead } from "@/lib/custom-dashboards/server/card-data";
import type { PrivateReadTransport } from "@/lib/dashboard/client/data/types";
import { formatFilterDsl } from "@/lib/filter-contract";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";
import {
  acquireRealtimeChannel,
  getRealtimeChannelSnapshot,
  subscribeRealtimeChannel,
} from "@/lib/realtime/client";
import { selectRealtimeCoverage } from "@/lib/realtime/coverage";

import { canvasDefaultTitle, canvasSeriesLabels } from "./canvas-card-heading";
import {
  nameCanvasSites,
  observedCanvasNote,
  pageEventCanvasState,
  presentPrivateSiteRanking,
  relabelCanvasDatasets,
} from "./canvas-column-labels";
import { canvasCopy } from "./canvas-editor-copy";
import type { CanvasReadHost } from "./canvas-read-host";
import type { CanvasSelection } from "./canvas-render";
import { PRIVATE_HOURLY_VISIT_INSTANT } from "./canvas-view-model";
import { scheduleCardRead } from "./card-data";
import { CardShell } from "./card-shell";
import { useCardReadState } from "./read-transport";

const CanvasRender = lazy(() =>
  import("./canvas-render").then(({ CanvasRender }) => ({
    default: CanvasRender,
  })),
);
/** The header Compare button is the only switch for period comparison: a
 * saved dashboard default never turns it on, and a card that authors its own
 * comparison keeps it through `query.context.comparison`. */
export function useCanvasCardSelection(): CanvasCardSelection {
  const { window, filters, scopePreference } = useDashboardQuery();
  const explicitComparison = useDashboardComparisonQuery(window, filters);
  const filterDsl = formatFilterDsl(filters);
  const reference = explicitComparison
    ? {
        mode: explicitComparison.mode,
        ...(explicitComparison.explicitFilter
          ? { filterDsl: formatFilterDsl(explicitComparison.explicitFilter) }
          : {}),
      }
    : undefined;
  return {
    timeRange: {
      kind: "absolute",
      from: new Date(window.from).toISOString(),
      to: new Date(window.to).toISOString(),
      timeZone: window.timeZone,
    },
    interval: window.interval,
    filterDsl,
    scopePreference,
    comparison: "off",
    ...(reference ? { reference } : {}),
  };
}

/** A text card draws no data, even when queries are left from another chart. */
export function canvasCardReads(card: PrivateCanvasPreviewCard): boolean {
  const { visualization } = card;
  return (
    card.queries.length > 0 &&
    !(visualization.mode === "preset" && visualization.presetId === "text")
  );
}

/** How often a card with a realtime figure reads again while it is shown. */
export const CANVAS_REALTIME_REFRESH_MS = 30_000;

/** A site's live count, once its channel covers the whole presence window. */
function liveRealtime(siteId: string) {
  const state = getRealtimeChannelSnapshot(siteId);
  if (state.status !== "connected" || state.snapshotActiveNow === null)
    return null;
  const { presenceReady, snapshotReady } = selectRealtimeCoverage(state);
  return presenceReady ? { state, trendReady: snapshotReady } : null;
}

/**
 * Realtime figures follow their site's channel instead of the last read; cards
 * on one site share its socket. Until the channel is complete, and whenever it
 * drops, the read stands.
 */
function useLiveRealtimeDatasets(
  card: PrivateCanvasPreviewCard,
  data: CanvasCardRead | undefined,
): readonly TypedDataset[] | undefined {
  const targets = useMemo(() => {
    const sites = new Map<string, string>();
    for (const query of card.queries) {
      if (query.kind !== "realtime" || query.source.type !== "site") continue;
      const read = data?.queries.find(({ queryId }) => queryId === query.id);
      // A realtime query with a previous period reads as "partial".
      if (read && read.status !== "error")
        sites.set(read.current.id, query.source.siteId);
    }
    return sites;
  }, [card.queries, data?.queries]);
  const siteKey = [...new Set(targets.values())].sort().join(" ");
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!siteKey) return () => {};
      const releases = siteKey
        .split(" ")
        .flatMap((siteId) => [
          subscribeRealtimeChannel(siteId, listener),
          acquireRealtimeChannel(siteId),
        ]);
      // The trend's last bucket follows the clock with no event to move it.
      const timer = setInterval(listener, 5_000);
      return () => {
        clearInterval(timer);
        for (const release of releases) release();
      };
    },
    [siteKey],
  );
  // Only what a card shows: a new value here redraws it.
  const signature = useSyncExternalStore(
    subscribe,
    () =>
      siteKey &&
      siteKey
        .split(" ")
        .map((siteId) => {
          const live = liveRealtime(siteId);
          return live
            ? `${live.state.activeNow}:${live.trendReady}:${Math.floor(Date.now() / 60_000)}`
            : "";
        })
        .join(),
    () => "",
  );
  return useMemo(() => {
    if (!data || !signature) return data?.datasets;
    return data.datasets.map((dataset) => {
      const siteId = targets.get(dataset.id);
      const live = siteId ? liveRealtime(siteId) : null;
      if (!live || dataset.kind !== "table") return dataset;
      const { state, trendReady } = live;
      const value = datasetValue(state.activeNow!);
      const trend = dataset.metadata.realtimeOnlineTrend;
      return {
        ...dataset,
        rows: dataset.rows.map((row) => ({
          ...row,
          values: { ...row.values, value },
        })),
        ...(dataset.totals ? { totals: { ...dataset.totals, value } } : {}),
        metadata: {
          ...dataset.metadata,
          realtimeLive: true,
          ...(trend && trendReady
            ? {
                realtimeOnlineTrend: {
                  timeZone: trend.timeZone,
                  // The last 25 minutes: earlier ones miss the visitors
                  // who arrived before the retained events.
                  points: [
                    ...readRealtimeOnlineTrend(
                      state.eventCollection ?? state.events,
                      Date.now(),
                      state.activeNow!,
                    ),
                  ],
                },
              }
            : {}),
        },
      };
    });
  }, [data, signature, targets]);
}

export function useCanvasCardData(input: {
  host: CanvasReadHost;
  card: PrivateCanvasPreviewCard;
  savedCard?: PrivateCanvasPreviewCard;
  selection: CanvasCardSelection;
  draftConfig?: DashboardConfigV2;
  enabled: boolean;
  forcePreview?: boolean;
  transport?: PrivateReadTransport;
}) {
  const identity = useMemo(
    () => canvasCardReadIdentity(input.card),
    [input.card],
  );
  const savedIdentity = useMemo(
    () => (input.savedCard ? canvasCardReadIdentity(input.savedCard) : null),
    [input.savedCard],
  );
  const readsFromDraft =
    Boolean(input.draftConfig) &&
    (input.forcePreview || identity !== savedIdentity);
  const realtime = input.card.queries.some(
    (query) => query.kind === "realtime",
  );
  // A card whose every figure is live has nothing left to poll for.
  const followed = () =>
    input.card.queries.every(
      (query) =>
        query.kind === "realtime" &&
        query.source.type === "site" &&
        liveRealtime(query.source.siteId),
    );
  return useQuery({
    queryKey: [
      "custom-dashboard",
      "canvas-card",
      ...input.host.cacheScope,
      input.card.id,
      input.selection,
      readsFromDraft ? identity : null,
    ],
    queryFn: ({ signal }) => {
      const read = () =>
        input.host.read(input.card.id, input.selection, {
          signal,
          draft: readsFromDraft ? input.draftConfig : undefined,
          transport: input.transport,
        });
      return !readsFromDraft && input.host.coalescesSavedReads
        ? read()
        : scheduleCardRead(signal, read);
    },
    enabled: input.enabled && canvasCardReads(input.card),
    staleTime: input.host.privateScoped
      ? 0
      : realtime
        ? CANVAS_REALTIME_REFRESH_MS
        : 60_000,
    gcTime: input.host.privateScoped ? 0 : undefined,
    // A realtime figure keeps itself current; the rest of the card reads
    // with it, so a card is always one consistent read.
    refetchInterval: () =>
      realtime && !followed() ? CANVAS_REALTIME_REFRESH_MS : false,
    retry: false,
  });
}

export function CanvasCard({
  card,
  savedCard,
  draftConfig,
  host,
  selection,
  size,
  locale,
  messages,
  focus,
  onSelect,
  sourceLabel,
  siteNames,
  scopedSiteName,
}: {
  readonly card: PrivateCanvasPreviewCard;
  readonly savedCard?: PrivateCanvasPreviewCard;
  readonly draftConfig?: DashboardConfigV2;
  readonly host: CanvasReadHost;
  readonly selection: CanvasCardSelection;
  readonly size: CardSize;
  readonly locale: Locale;
  readonly messages: AppMessages;
  readonly focus?: boolean;
  readonly sourceLabel?: (source: DataSource) => string;
  /** Names for site IDs in an ordinary dashboard's data. */
  readonly siteNames?: ReadonlyMap<string, string>;
  readonly scopedSiteName?: (id: string) => string | undefined;
  readonly onSelect?: (
    selection: CanvasSelection,
    datasets: readonly TypedDataset[],
  ) => void;
}) {
  const { ready, transport } = useCardReadState();
  // Live visitors cannot be filtered; the server reads them unfiltered.
  const filterUnsupported = card.queries.some(
    ({ kind, context }) =>
      kind === "realtime" &&
      Boolean(
        context.filterDsl?.trim() ||
        (context.filterMode === "inherit" && selection.filterDsl?.trim()),
      ),
  );
  const read = useCanvasCardData({
    card,
    savedCard,
    draftConfig,
    host,
    selection,
    enabled: ready && !filterUnsupported,
    transport,
  });
  // Do not keep showing a formerly authorized result during a scoped
  // revalidation or after the server rejects it.
  const data =
    host.privateScoped && (read.fetchStatus !== "idle" || read.isError)
      ? undefined
      : read.data;
  const liveDatasets = useLiveRealtimeDatasets(
    card,
    filterUnsupported ? undefined : data,
  );
  const title = canvasDefaultTitle(card, messages, data?.datasets);
  // Visit and typed Event hours share one window limit and one hour axis.
  const hourly = useMemo(
    () =>
      host.privateScoped && card.queries[0]?.source.type !== "site"
        ? (privateCanvasHourlyVisit(card) ?? privateCanvasHourlyEvent(card))
        : null,
    [card, host.privateScoped],
  );
  const seriesLabels = useMemo(
    () => canvasSeriesLabels(card, sourceLabel, messages, data?.datasets),
    [card, sourceLabel, messages, data?.datasets],
  );
  const datasets = useMemo(() => {
    const labeled = relabelCanvasDatasets(card, liveDatasets ?? [], locale);
    if (hourly)
      return labeled.map((dataset) =>
        dataset.id !== hourly.queryId
          ? dataset
          : {
              ...dataset,
              columns: dataset.columns.map((column) =>
                column.id === hourly.timeFieldId && column.type === "instant"
                  ? { ...column, semanticType: PRIVATE_HOURLY_VISIT_INSTANT }
                  : column,
              ),
            },
      );
    return host.privateScoped && scopedSiteName
      ? presentPrivateSiteRanking(
          card,
          labeled,
          scopedSiteName,
          messages.common.unknown,
        )
      : siteNames
        ? nameCanvasSites(labeled, siteNames)
        : labeled;
  }, [
    card,
    liveDatasets,
    host.privateScoped,
    hourly,
    locale,
    messages.common.unknown,
    scopedSiteName,
    siteNames,
  ]);
  const reference = useMemo(() => {
    const labeled = relabelCanvasDatasets(
      card,
      data?.referenceDatasets ?? [],
      locale,
    );
    return siteNames ? nameCanvasSites(labeled, siteNames) : labeled;
  }, [card, data?.referenceDatasets, locale, siteNames]);
  const context = focus
    ? [
        ...new Set(
          card.queries.flatMap((query) => [
            sourceLabel?.(query.source),
            query.context.filterDsl?.trim() ||
              (query.context.filterMode === "inherit"
                ? selection.filterDsl?.trim()
                : undefined),
          ]),
        ),
      ].filter((value): value is string => Boolean(value))
    : undefined;
  const noQuery = !canvasCardReads(card);
  const issue = data?.queries.find((query) => query.status === "error");
  const hourlyUnavailable =
    hourly &&
    data &&
    (data.status === "partial" ||
      data.datasets.some(
        ({ metadata }) =>
          metadata.completeness !== "complete" ||
          metadata.truncated ||
          metadata.cursor,
      ));
  const hourlyNote = !hourly
    ? undefined
    : issue?.code === "private_hourly_unfiltered_only"
      ? canvasCopy(locale, "hourlyVisitUnfiltered")
      : hourlyUnavailable ||
          issue?.code === "private_hourly_window_not_supported" ||
          issue?.code === "private_hourly_incomplete" ||
          issue?.code === "query-cost-exceeded"
        ? formatI18nTemplate(canvasCopy(locale, "hourlyVisitRange"), {
            limit: PRIVATE_HOURLY_VISIT_MAX_POINTS,
          })
        : undefined;
  const independentVisitMetric = host.privateScoped
    ? privateCanvasIndependentVisitMetric(card)
    : null;
  const observed = host.privateScoped
    ? privateCanvasObservedHistogram(card)
    : null;
  const observedData =
    observed && data?.datasets.find((d) => d.id === observed.id);
  const observedNoteKey =
    observed &&
    observedCanvasNote(
      observed.definition.source,
      data?.status === "ok" ? observedData : undefined,
    );
  const conversion = host.privateScoped
    ? privateCanvasPageEventConversion(card)
    : null;
  const conversionState =
    conversion && data?.status === "ok"
      ? pageEventCanvasState(
          data.datasets.find((item) => item.id === conversion.id),
        )
      : null;
  const scopedVisitNote = conversion
    ? canvasCopy(
        locale,
        conversionState === "observed-rounded"
          ? "pageEventRounded"
          : "pageEventEvidence",
      )
    : observedNoteKey
      ? canvasCopy(locale, observedNoteKey)
      : independentVisitMetric
        ? canvasCopy(
            locale,
            independentVisitMetric === "visitors"
              ? "scopedVisitorsCardNote"
              : "scopedVisitsCardNote",
          )
        : undefined;
  const transformIssue = data?.transformIssues[0];
  const referenceBudgetExceeded = data?.queries.some(
    (query) =>
      query.status === "partial" &&
      query.referenceReason === "query_budget_exceeded",
  );
  if (
    host.privateScoped &&
    (hourlyUnavailable ||
      read.fetchStatus !== "idle" ||
      read.isError ||
      data?.status === "unavailable")
  ) {
    // Unmount the previous graph rather than fading a revoked value out.
    return (
      <CardShell
        title={title}
        messages={messages}
        note={hourlyNote ?? scopedVisitNote}
        status={
          read.isError
            ? "error"
            : read.fetchStatus !== "idle"
              ? "loading"
              : "unavailable"
        }
      >
        {null}
      </CardShell>
    );
  }
  return (
    <div
      className="h-full min-h-0 min-w-0"
      data-canvas-preset={
        card.visualization.mode === "preset"
          ? card.visualization.presetId
          : card.visualization.presetHint
      }
    >
      <Suspense
        fallback={
          <CardShell title={title} messages={messages} status="loading">
            {null}
          </CardShell>
        }
      >
        <CanvasRender
          visual={card.visualization}
          datasets={datasets}
          reference={reference}
          sameWindow={selection.reference?.mode === "same"}
          size={size}
          locale={locale}
          messages={messages}
          title={title}
          status={
            noQuery
              ? "ready"
              : filterUnsupported
                ? "filter-unsupported"
                : read.isError
                  ? "error"
                  : !data
                    ? "loading"
                    : data.status === "unavailable"
                      ? "unavailable"
                      : "ready"
          }
          emptyNotice={
            conversionState === "empty-subject"
              ? canvasCopy(locale, "observedEmptyScope")
              : observedNoteKey && observedNoteKey !== "observedEvidence"
                ? scopedVisitNote
                : undefined
          }
          note={
            [
              scopedVisitNote,
              referenceBudgetExceeded
                ? canvasCopy(locale, "referenceBudgetNote")
                : undefined,
              transformIssue
                ? `${transformIssue.side}: ${transformIssue.issue.code}`
                : issue?.status === "error"
                  ? issue.code
                  : undefined,
            ]
              .filter(Boolean)
              .join(" \u00b7 ") || undefined
          }
          focus={focus}
          context={context}
          seriesLabels={seriesLabels}
          onSelect={
            onSelect && data?.datasets.length
              ? (mark) => onSelect(mark, data.datasets)
              : undefined
          }
        />
      </Suspense>
    </div>
  );
}
