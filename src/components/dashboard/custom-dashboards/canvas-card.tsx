import { lazy, type ReactNode, Suspense, useMemo } from "react";
import { useQuery } from "@tanstack/react-query";

import { useDashboardComparisonQuery } from "@/components/dashboard/comparison/use-dashboard-comparison-query";
import { useDashboardQuery } from "@/components/dashboard/shell/dashboard-query-provider";
import type { TypedDataset } from "@/lib/analytics/dataset";
import type { CanvasCardSelection } from "@/lib/custom-dashboards/client/api";
import { canvasCardReadIdentity } from "@/lib/custom-dashboards/contract/canvas-http";
import type { DataSource } from "@/lib/custom-dashboards/contract/config";
import type {
  DashboardCardV2,
  DashboardConfigV2,
} from "@/lib/custom-dashboards/contract/config-v2";
import type { CardSize } from "@/lib/custom-dashboards/contract/sizes";
import { projectLegacyCanvasCard } from "@/lib/custom-dashboards/editor/canvas-draft";
import type { PrivateReadTransport } from "@/lib/dashboard/client/data/types";
import { formatFilterDsl } from "@/lib/filter-contract";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";

import {
  legacyCanvasDefaultTitle,
  legacyCanvasSourceLabels,
} from "./canvas-card-heading";
import { relabelCanvasDatasets } from "./canvas-column-labels";
import { canvasCopy } from "./canvas-editor-copy";
import { projectCanvasPresentation } from "./canvas-legacy-history";
import type { CanvasReadHost } from "./canvas-read-host";
import type { CanvasSelection } from "./canvas-render";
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

export function useCanvasCardData(input: {
  host: CanvasReadHost;
  card: DashboardCardV2;
  savedCard?: DashboardCardV2;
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
    staleTime: 60_000,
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
  livePresentation,
  sourceLabel,
}: {
  readonly card: DashboardCardV2;
  readonly savedCard?: DashboardCardV2;
  readonly draftConfig?: DashboardConfigV2;
  readonly host: CanvasReadHost;
  readonly selection: CanvasCardSelection;
  readonly size: CardSize;
  readonly locale: Locale;
  readonly messages: AppMessages;
  readonly focus?: boolean;
  /** The host may supply the existing authorized live stream instead of a private snapshot. */
  readonly livePresentation?: ReactNode;
  readonly sourceLabel?: (source: DataSource) => string;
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
    enabled: ready && !livePresentation,
    transport,
  });
  const legacyCard = useMemo(() => projectLegacyCanvasCard(card), [card]);
  const legacy = Boolean(legacyCard);
  const title =
    card.title ||
    legacyCanvasDefaultTitle(legacyCard, messages, read.data?.datasets);
  const legacySourceLabels = useMemo(
    () =>
      legacyCanvasSourceLabels(card, legacyCard, sourceLabel, {
        messages,
        datasets: read.data?.datasets,
      }),
    [card, legacyCard, sourceLabel, messages, read.data?.datasets],
  );
  const chart = useMemo(
    () =>
      projectCanvasPresentation(
        card,
        relabelCanvasDatasets(card, read.data?.datasets ?? [], locale),
        relabelCanvasDatasets(card, read.data?.referenceDatasets ?? [], locale),
        read.data?.legacyTrendDatasets ?? [],
        read.data?.legacyReferenceTrendDatasets ?? [],
        legacy,
      ),
    [card, read.data, legacy, locale],
  );
  const noQuery = card.queries.length === 0;
  const issue = read.data?.queries.find((query) => query.status === "error");
  const transformIssue = read.data?.transformIssues[0];
  const referenceBudgetExceeded = read.data?.queries.some(
    (query) =>
      query.status === "partial" &&
      query.referenceReason === "query_budget_exceeded",
  );
  return (
    <div
      className="h-full min-h-0 min-w-0"
      data-canvas-preset={
        card.visualization.mode === "preset"
          ? card.visualization.presetId
          : card.visualization.presetHint
      }
    >
      {livePresentation ?? (
        <Suspense
          fallback={
            <CardShell title={title} messages={messages} status="loading">
              {null}
            </CardShell>
          }
        >
          <CanvasRender
            visual={chart.visual}
            datasets={chart.datasets}
            reference={chart.reference}
            size={size}
            locale={locale}
            messages={messages}
            title={title}
            status={
              noQuery
                ? "ready"
                : read.isError
                  ? "error"
                  : !read.data
                    ? "loading"
                    : read.data.status === "unavailable"
                      ? "unavailable"
                      : "ready"
            }
            note={
              [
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
            legacy={legacy}
            legacySourceLabels={legacySourceLabels}
            onSelect={
              onSelect && read.data?.datasets.length
                ? (mark) => onSelect(mark, read.data.datasets)
                : undefined
            }
          />
        </Suspense>
      )}
    </div>
  );
}
