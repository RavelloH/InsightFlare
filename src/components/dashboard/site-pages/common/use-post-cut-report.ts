import { useCallback, useEffect, useMemo, useState } from "react";

import { useRealtimeChannelSelector } from "@/hooks/use-realtime-channel";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import type { BrowserTrendData } from "@/lib/dashboard-api/contract/types/technology";
import {
  beginObservedPostCut,
  getRealtimeChannelSnapshot,
  retainLiveOverview,
} from "@/lib/realtime/client";
import type { PostCutProjector } from "@/lib/realtime/post-cut-projection";
import { resolveObservedOverviewEnd } from "@/lib/realtime/report-window";
import {
  buildDemoShareTrendSeed,
  createShareTrendPostCutProjector,
  mergeShareTrendProjection,
  type PreparedShareTrendCapture,
  prepareShareTrendCapture,
  type ShareTrendCapture,
  type ShareTrendProjectionDelta,
} from "@/lib/realtime/share-trend-projection";
import type { RealtimeChannelState, RealtimeEvent } from "@/lib/realtime/types";

const selectReady = (state: RealtimeChannelState) =>
  state.status === "connected" && state.snapshotActiveNow !== null
    ? (state.snapshotCoverage?.toMs ?? null)
    : null;

/** Only an active, verified page consumes a suffix. Reuse the same physical
 * site socket and release the reducer on route/filter/authorization change. */
export function usePostCutReport<T>({
  siteId,
  window,
  scope,
  enabled,
  create,
  isLive,
}: {
  siteId: string;
  window: TimeWindow;
  scope: string;
  enabled: boolean;
  create: () => PostCutProjector<T>;
  isLive?: (value: T) => boolean;
}): T | null {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const update = () => setVisible(document.visibilityState !== "hidden");
    update();
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, []);
  const snapshotAt = useRealtimeChannelSelector(
    siteId,
    selectReady,
    Object.is,
    { enabled: enabled && visible },
  );
  const stableWindow = useMemo(
    () => ({
      preset: window.preset,
      from: window.from,
      to: window.to,
      interval: window.interval,
      timeZone: window.timeZone,
    }),
    [window.preset, window.from, window.to, window.interval, window.timeZone],
  );
  const token = useMemo(
    () => ({
      siteId,
      scope,
      snapshotAt,
      visible,
      enabled,
      stableWindow,
      create,
      isLive,
    }),
    [siteId, scope, snapshotAt, visible, enabled, stableWindow, create, isLive],
  );
  const [published, setPublished] = useState<{
    token: typeof token;
    value: T;
  } | null>(null);
  useEffect(() => {
    if (
      !enabled ||
      !visible ||
      snapshotAt === null ||
      resolveObservedOverviewEnd(stableWindow, stableWindow.to, Date.now()) ===
        null
    )
      return;
    let active = true,
      last = -1,
      release = () => {};
    let retaining = false;
    let timer: ReturnType<typeof setInterval> | undefined;
    const stop = () => {
      if (!active) return;
      active = false;
      clearInterval(timer);
      release();
      release = () => {};
      setPublished((current) => (current?.token === token ? null : current));
    };
    const session = beginObservedPostCut(
      siteId,
      stableWindow.to,
      create(),
      stop,
    );
    const tick = () => {
      if (!active) return;
      const now = Date.now();
      if (
        resolveObservedOverviewEnd(stableWindow, stableWindow.to, now) === null
      ) {
        session.dispose();
        stop();
        return;
      }
      session.advance(now);
      const next = session.read();
      if (!next) {
        stop();
        return;
      }
      const live = isLive ? isLive(next.value) : true;
      if (live !== retaining) {
        retaining = live;
        if (live) release = retainLiveOverview(siteId);
        else {
          release();
          release = () => {};
        }
      }
      if (next.revision !== last) {
        last = next.revision;
        setPublished({ token, value: next.value });
      }
    };
    if (active && session.read()) {
      tick();
      if (active) timer = setInterval(tick, 1000);
    }
    const pageHide = () => {
      session.dispose();
      stop();
    };
    globalThis.window.addEventListener("pagehide", pageHide);
    return () => {
      active = false;
      clearInterval(timer);
      release();
      release = () => {};
      session.dispose();
      globalThis.window.removeEventListener("pagehide", pageHide);
    };
  }, [
    siteId,
    stableWindow,
    token,
    enabled,
    visible,
    snapshotAt,
    create,
    isLive,
  ]);
  return enabled && visible && published?.token === token
    ? published.value
    : null;
}

export type ShareTrendCaptureFetcher = (
  siteId: string,
  window: TimeWindow,
  limit: number,
  signal: AbortSignal,
) => Promise<ShareTrendCapture>;
const shareProjectionIsLive = (delta: ShareTrendProjectionDelta) =>
  delta.unavailableBucket === undefined || delta.points.length > 0;

/** Capture once per visible scope and connection generation; never persist
 * identity fragments in React Query, a deferred transport or shared state. */
export function useCapturedShareTrend({
  siteId,
  window,
  scope,
  enabled,
  limit,
  fetchCapture,
  resolveLabel,
}: {
  siteId: string;
  window: TimeWindow;
  scope: string;
  enabled: boolean;
  limit: number;
  fetchCapture?: ShareTrendCaptureFetcher;
  resolveLabel?: (event: RealtimeEvent) => string;
}): BrowserTrendData | null {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (!enabled) return;
    const update = () => setVisible(document.visibilityState !== "hidden");
    update();
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, [enabled]);
  const snapshotAt = useRealtimeChannelSelector(
    siteId,
    selectReady,
    Object.is,
    {
      enabled: enabled && visible,
    },
  );
  const stableWindow = useMemo(
    () => ({
      preset: window.preset,
      from: window.from,
      to: window.to,
      interval: window.interval,
      timeZone: window.timeZone,
    }),
    [window.preset, window.from, window.to, window.interval, window.timeZone],
  );
  const token = useMemo(
    () => ({
      siteId,
      scope,
      snapshotAt,
      stableWindow,
      enabled,
      visible,
      limit,
      fetchCapture,
      resolveLabel,
    }),
    [
      siteId,
      scope,
      snapshotAt,
      stableWindow,
      enabled,
      visible,
      limit,
      fetchCapture,
      resolveLabel,
    ],
  );
  const [captured, setCaptured] = useState<{
    token: typeof token;
    value: PreparedShareTrendCapture & {
      demoSeed?: ReturnType<typeof buildDemoShareTrendSeed>;
    };
  } | null>(null);
  useEffect(() => {
    if (
      !enabled ||
      !visible ||
      document.visibilityState === "hidden" ||
      snapshotAt === null ||
      !fetchCapture ||
      !resolveLabel
    )
      return;
    const to = resolveObservedOverviewEnd(
      stableWindow,
      stableWindow.to,
      Date.now(),
    );
    if (to === null) return;
    const requested = { ...stableWindow, to };
    const controller = new AbortController();
    const clear = () => {
      controller.abort();
      setCaptured((current) => (current?.token === token ? null : current));
    };
    void fetchCapture(siteId, requested, limit, controller.signal)
      .then((response) => {
        if (controller.signal.aborted) return;
        const prepared = prepareShareTrendCapture(response, requested);
        if (!prepared) return;
        if (import.meta.env.DEV && import.meta.env.VITE_DEMO_MODE === "1") {
          const state = getRealtimeChannelSnapshot(siteId);
          const events =
            state.eventCollection?.slice(0, state.eventCollection.length) ??
            state.events;
          const demoSeed = buildDemoShareTrendSeed(
            prepared,
            events,
            resolveLabel,
          );
          setCaptured({ token, value: { ...prepared, demoSeed } });
        } else setCaptured({ token, value: prepared });
      })
      .catch(() => {});
    globalThis.window.addEventListener("pagehide", clear);
    return () => {
      globalThis.window.removeEventListener("pagehide", clear);
      clear();
    };
  }, [
    siteId,
    token,
    stableWindow,
    enabled,
    visible,
    snapshotAt,
    limit,
    fetchCapture,
    resolveLabel,
  ]);
  const baseline =
    enabled && visible && captured?.token === token ? captured.value : null;
  const liveWindow = useMemo(
    () => ({ ...stableWindow, to: baseline?.cut ?? stableWindow.to }),
    [stableWindow, baseline],
  );
  const create = useCallback(
    () =>
      createShareTrendPostCutProjector({
        cut: baseline?.cut ?? 0,
        buckets: baseline?.buckets ?? [],
        series: baseline?.trend.series ?? [],
        partialSeed: baseline?.partialSeed,
        demoPartialSeed: baseline?.demoSeed,
        resolveLabel: resolveLabel ?? (() => ""),
      }),
    [baseline, resolveLabel],
  );
  const delta = usePostCutReport({
    siteId,
    window: liveWindow,
    scope,
    enabled: Boolean(baseline),
    create,
    isLive: shareProjectionIsLive,
  });
  return useMemo(
    () =>
      baseline && delta && shareProjectionIsLive(delta)
        ? mergeShareTrendProjection(baseline.trend, delta)
        : null,
    [baseline, delta],
  );
}
