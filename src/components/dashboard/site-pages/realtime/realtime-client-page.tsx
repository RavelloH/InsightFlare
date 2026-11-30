import { useEffect, useMemo, useState } from "react";
import { RealtimeStatusDot } from "@insightflare/product-ui/realtime";
import { AnimatedNumber } from "@insightflare/ui/animated-number";
import { AutoTransition } from "@insightflare/ui/auto-transition";

import { RealtimeLogStreamCard } from "@/components/dashboard/realtime/realtime-log-stream-card";
import { realtimeStatusText } from "@/components/dashboard/realtime/realtime-status-indicator";
import { RealtimeTrafficTrendCard } from "@/components/dashboard/realtime/realtime-traffic-trend-card";
import type { RealtimeMapStageProps } from "@/components/dashboard/site-pages/realtime/realtime-map-stage";
import {
  parseRealtimeCardFilters,
  RealtimeSummaryCardsSection,
} from "@/components/dashboard/site-pages/realtime/realtime-summary-cards-section";
import { useTheme } from "@/components/theme-provider";
import { useRealtimeChannelSelector } from "@/hooks/use-realtime-channel";
import { useLiveSearchParams } from "@/lib/dashboard/client/history";
import dynamic from "@/lib/dynamic";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { selectRealtimeCoverage } from "@/lib/realtime/coverage";
import type { RealtimeChannelState } from "@/lib/realtime/types";
interface RealtimeClientPageProps {
  locale: Locale;
  messages: AppMessages;
  siteId: string;
  siteDomain: string;
  pathname: string;
}
type EffectiveMapTheme = "light" | "dark";
const NUMBER_FLOW_BASELINE_STYLE = {
  lineHeight: 1,
  "--number-flow-mask-height": "0px",
  "--number-flow-mask-width": "0px",
} as const;
const EMPTY_VISITS: RealtimeChannelState["visits"] = [];
const selectRealtimePageState = (state: RealtimeChannelState) => ({
  status: state.status,
  hasConnected: state.hasConnected,
  ...selectRealtimeCoverage(state),
  activeNow: state.activeNow,
  visitorsLast30m: state.visitorsLast30m,
  viewsLast30m: state.viewsLast30m,
  events: state.eventCollection ?? state.events,
  points: state.points,
  visits: selectRealtimeCoverage(state).coverageLimited
    ? EMPTY_VISITS
    : state.visits,
});
type RealtimePageState = ReturnType<typeof selectRealtimePageState>;
const areRealtimePageStatesEqual = (
  left: RealtimePageState,
  right: RealtimePageState,
) =>
  left.status === right.status &&
  left.hasConnected === right.hasConnected &&
  left.presenceReady === right.presenceReady &&
  left.snapshotReady === right.snapshotReady &&
  left.coverageLimited === right.coverageLimited &&
  left.retentionLimited === right.retentionLimited &&
  left.presenceLimited === right.presenceLimited &&
  left.activeNow === right.activeNow &&
  left.visitorsLast30m === right.visitorsLast30m &&
  left.viewsLast30m === right.viewsLast30m &&
  Object.is(left.events, right.events) &&
  Object.is(left.points, right.points) &&
  Object.is(left.visits, right.visits);
const RealtimeMapStage = dynamic<RealtimeMapStageProps>(
  () =>
    import("@/components/dashboard/site-pages/realtime/realtime-map-stage").then(
      (module) => module.RealtimeMapStage,
    ),
  {
    ssr: false,
    loading: () => <div className="absolute inset-0 bg-muted/20" />,
  },
);
export function RealtimeClientPage({
  locale,
  messages,
  siteId,
  siteDomain,
  pathname,
}: RealtimeClientPageProps) {
  const searchParams = useLiveSearchParams();
  const realtime = useRealtimeChannelSelector(
    siteId,
    selectRealtimePageState,
    areRealtimePageStatesEqual,
    { enabled: Boolean(siteId), visitProjection: true, publishIntervalMs: 500 },
  );
  const { resolvedTheme } = useTheme();
  const searchParamsKey = searchParams.toString();

  const effectiveTheme: EffectiveMapTheme =
    resolvedTheme === "dark" ? "dark" : "light";
  // Keep URL filters for existing link context; realtime data stays unfiltered.
  const filters = useMemo(
    () => parseRealtimeCardFilters(new URLSearchParams(searchParamsKey)),
    [searchParamsKey],
  );
  const [enableRollingNumber, setEnableRollingNumber] = useState(false);

  useEffect(() => {
    if (!realtime.hasConnected) {
      setEnableRollingNumber(false);
      return;
    }

    const frame = requestAnimationFrame(() => {
      setEnableRollingNumber(true);
    });
    return () => {
      cancelAnimationFrame(frame);
    };
  }, [realtime.hasConnected]);

  const showRealtimeMetrics =
    realtime.snapshotReady && realtime.status === "connected";
  const showPresence =
    realtime.presenceReady && realtime.status === "connected";
  const statusLabel = realtimeStatusText(messages, realtime.status);

  return (
    <div className="space-y-6 pb-6">
      {realtime.coverageLimited || realtime.presenceLimited ? (
        <p
          role="status"
          className="rounded-none border mx-4 px-3 py-2 text-sm text-muted-foreground"
        >
          {realtime.retentionLimited
            ? messages.realtime.retentionLimited
            : realtime.coverageLimited
              ? messages.realtime.snapshotLimited
              : messages.realtime.presenceUnavailable}
        </p>
      ) : null}
      <div className="relative h-[min(72svh,calc(100svh-10.5rem))] min-h-[18rem] sm:min-h-[22rem] overflow-hidden">
        <RealtimeMapStage
          locale={locale}
          siteId={siteId}
          theme={effectiveTheme}
          points={realtime.points}
        />

        <div className="pointer-events-none absolute inset-x-0 top-0 h-44 bg-gradient-to-b from-background via-background/65 to-transparent" />
        <div className="pointer-events-none absolute inset-x-0 bottom-0 h-48 bg-gradient-to-t from-background via-background/60 to-transparent" />

        <div className="pointer-events-none absolute left-4 top-4 z-10 md:left-6 md:top-6">
          <div className="space-y-1">
            <h1 className="text-2xl font-semibold tracking-tight text-foreground">
              {messages.realtime.title}
            </h1>
            <p className="text-sm text-foreground/75">
              {messages.realtime.subtitle}
            </p>
          </div>
        </div>

        <div className="absolute bottom-4 left-4 z-10 inline-flex w-auto max-w-[calc(100vw-2rem)] md:left-6 md:max-w-[calc(100vw-3rem)]">
          <div className="w-auto max-w-full">
            <div className="space-y-3">
              <p className="text-xs uppercase tracking-wide text-muted-foreground">
                {messages.realtime.liveMetrics}
              </p>
              <div className="min-w-0">
                <AutoTransition
                  type="fade"
                  duration={0.16}
                  initial={false}
                  presenceMode="wait"
                  className="inline-flex max-w-full items-end"
                >
                  {showPresence || showRealtimeMetrics ? (
                    <div
                      key="realtime-metrics-value"
                      className="inline-flex max-w-full items-end gap-2 font-semibold text-foreground"
                    >
                      {showPresence ? (
                        <AnimatedNumber
                          value={realtime.activeNow}
                          continuous={enableRollingNumber}
                          className="font-mono text-3xl leading-none tabular-nums md:text-4xl"
                          style={NUMBER_FLOW_BASELINE_STYLE}
                        />
                      ) : (
                        <span className="font-mono text-3xl leading-none tabular-nums md:text-4xl">
                          --
                        </span>
                      )}
                      <span className="pb-0.5 font-mono text-xl leading-none text-muted-foreground/70 md:text-2xl">
                        /
                      </span>
                      {showRealtimeMetrics ? (
                        <AnimatedNumber
                          value={realtime.visitorsLast30m}
                          continuous={enableRollingNumber}
                          className="font-mono text-3xl leading-none tabular-nums md:text-4xl"
                          style={NUMBER_FLOW_BASELINE_STYLE}
                        />
                      ) : (
                        <span className="font-mono text-3xl leading-none tabular-nums md:text-4xl">
                          --
                        </span>
                      )}
                      <span className="pb-0.5 font-mono text-xl leading-none text-muted-foreground/70 md:text-2xl">
                        /
                      </span>
                      {showRealtimeMetrics ? (
                        <AnimatedNumber
                          value={realtime.viewsLast30m}
                          continuous={enableRollingNumber}
                          className="font-mono text-3xl leading-none tabular-nums md:text-4xl"
                          style={NUMBER_FLOW_BASELINE_STYLE}
                        />
                      ) : (
                        <span className="font-mono text-3xl leading-none tabular-nums md:text-4xl">
                          --
                        </span>
                      )}
                    </div>
                  ) : (
                    <span
                      key="realtime-metrics-empty"
                      className="inline-flex items-end font-mono text-3xl font-semibold leading-none text-foreground tabular-nums md:text-4xl"
                    >
                      -- / -- / --
                    </span>
                  )}
                </AutoTransition>
              </div>
              <div className="flex items-center gap-2 text-xs text-muted-foreground">
                <AutoTransition
                  type="fade"
                  duration={0.16}
                  initial={false}
                  presenceMode="wait"
                  className="inline-flex items-center gap-2"
                >
                  <span
                    key={`realtime-status-${realtime.status}`}
                    className="inline-flex items-center gap-2"
                  >
                    <RealtimeStatusDot status={realtime.status} />
                    <span>{statusLabel}</span>
                  </span>
                </AutoTransition>
              </div>
            </div>
          </div>
        </div>
      </div>

      <div className="mx-auto w-full max-w-[1400px] px-4 md:px-6">
        <div className="space-y-6">
          {!realtime.coverageLimited ? (
            <RealtimeTrafficTrendCard
              locale={locale}
              messages={messages}
              hasConnected={realtime.hasConnected}
              events={realtime.events}
            />
          ) : null}
          <RealtimeLogStreamCard
            locale={locale}
            messages={messages}
            hasConnected={realtime.hasConnected}
            events={realtime.events}
            visits={realtime.visits}
            siteId={siteId}
            pathname={pathname}
          />
          {!realtime.coverageLimited ? (
            <RealtimeSummaryCardsSection
              locale={locale}
              messages={messages}
              siteId={siteId}
              siteDomain={siteDomain}
              visits={realtime.visits}
              filters={filters}
            />
          ) : null}
        </div>
      </div>
    </div>
  );
}
