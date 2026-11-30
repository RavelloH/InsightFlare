import { useEffect, useMemo, useState } from "react";

import { useRealtimeChannelSelector } from "@/hooks/use-realtime-channel";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import {
  beginObservedPostCut,
  retainLiveOverview,
} from "@/lib/realtime/client";
import type { PostCutProjector } from "@/lib/realtime/post-cut-projection";
import { resolveObservedOverviewEnd } from "@/lib/realtime/report-window";
import type { RealtimeChannelState } from "@/lib/realtime/types";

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
}: {
  siteId: string;
  window: TimeWindow;
  scope: string;
  enabled: boolean;
  create: () => PostCutProjector<T>;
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
    }),
    [siteId, scope, snapshotAt, visible, enabled, stableWindow, create],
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
      if (next.revision !== last) {
        last = next.revision;
        setPublished({ token, value: next.value });
      }
    };
    if (active && session.read()) {
      release = retainLiveOverview(siteId);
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
  }, [siteId, stableWindow, token, enabled, visible, snapshotAt, create]);
  return enabled && visible && published?.token === token
    ? published.value
    : null;
}
