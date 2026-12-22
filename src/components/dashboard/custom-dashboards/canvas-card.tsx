import { lazy, Suspense, useMemo } from "react";
import { useQuery } from "@tanstack/react-query";

import { useDashboardComparisonQuery } from "@/components/dashboard/comparison/use-dashboard-comparison-query";
import { useDashboardQuery } from "@/components/dashboard/shell/dashboard-query-provider";
import type { TypedDataset } from "@/lib/analytics/dataset";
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
import type { PrivateReadTransport } from "@/lib/dashboard/client/data/types";
import { formatFilterDsl } from "@/lib/filter-contract";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";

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

/** How often a card with a realtime figure reads again while it is shown. */
export const CANVAS_REALTIME_REFRESH_MS = 30_000;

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
    enabled: input.enabled && input.card.queries.length > 0,
    staleTime: input.host.privateScoped
      ? 0
      : realtime
        ? CANVAS_REALTIME_REFRESH_MS
        : 60_000,
    gcTime: input.host.privateScoped ? 0 : undefined,
    // A realtime figure keeps itself current; the rest of the card reads
    // with it, so a card is always one consistent read.
    refetchInterval: realtime ? CANVAS_REALTIME_REFRESH_MS : false,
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
  const read = useCanvasCardData({
    card,
    savedCard,
    draftConfig,
    host,
    selection,
    enabled: ready,
    transport,
  });
  // Do not keep showing a formerly authorized result during a scoped
  // revalidation or after the server rejects it.
  const data =
    host.privateScoped && (read.fetchStatus !== "idle" || read.isError)
      ? undefined
      : read.data;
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
    const labeled = relabelCanvasDatasets(card, data?.datasets ?? [], locale);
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
    data?.datasets,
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
  const noQuery = card.queries.length === 0;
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
          size={size}
          locale={locale}
          messages={messages}
          title={title}
          status={
            noQuery
              ? "ready"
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
