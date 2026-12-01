import { useCallback, useEffect, useRef, useState } from "react";
import {
  type InfiniteData,
  type QueryKey,
  useQueryClient,
} from "@tanstack/react-query";

import {
  resolveTimeWindow,
  type TimeWindow,
} from "@/lib/dashboard/query-state";
import { type LiveListStatus, retainLiveList } from "@/lib/realtime/client";

export {
  useDashboardQuery,
  useDashboardTimeWindow,
} from "@/components/dashboard/shell/dashboard-query-provider";

export function isLiveListWindow(window: TimeWindow, now = Date.now()) {
  return (
    window.preset !== "yesterday" &&
    (window.preset !== "custom" || (window.from <= now && window.to > now))
  );
}

/** Tell the header's live dashboard what this activity list is doing. */
export function useLiveListRegistration(
  siteId: string,
  status: LiveListStatus | null,
) {
  useEffect(() => {
    if (!siteId || !status) return;
    return retainLiveList(siteId, status);
  }, [siteId, status]);
}

export function resolveListRefreshWindow(
  window: TimeWindow,
  now = Date.now(),
): TimeWindow {
  if (window.preset === "custom") return window;
  return resolveTimeWindow(window.preset, now, {
    interval: window.interval,
    timeZone: window.timeZone,
  });
}

interface ListRefreshOptions<Page> {
  generation: string;
  enabled?: boolean;
  baseWindow: TimeWindow;
  queryKey: (window: TimeWindow) => QueryKey;
  fetchFirstPage: (window: TimeWindow, signal: AbortSignal) => Promise<Page>;
  onSuccess: (page: Page, window: TimeWindow) => void;
  onRefreshStarted?: () => ((from: number, to: number) => void) | undefined;
}

/** Replace only the first page after a successful user-initiated read.
 * Do not invalidate the infinite query (which re-reads all accumulated pages).
 */
export function useListActivityRefresh<Page>({
  generation,
  enabled = true,
  baseWindow,
  queryKey,
  fetchFirstPage,
  onSuccess,
  onRefreshStarted,
}: ListRefreshOptions<Page>) {
  const client = useQueryClient();
  const [override, setOverride] = useState<{
    generation: string;
    window: TimeWindow;
  }>();
  const [status, setStatus] = useState<{
    generation: string;
    loading: boolean;
    error: boolean;
  }>();
  const active = useRef<AbortController | null>(null);
  const currentGeneration = useRef(generation);
  currentGeneration.current = generation;
  const currentEnabled = useRef(enabled);
  currentEnabled.current = enabled;
  useEffect(() => {
    setStatus(undefined);
    return () => {
      active.current?.abort();
      active.current = null;
    };
  }, [generation, enabled]);

  const window =
    override?.generation === generation ? override.window : baseWindow;
  const refresh = useCallback(async () => {
    if (active.current || !enabled) return;
    const controller = new AbortController();
    active.current = controller;
    setStatus({ generation, loading: true, error: false });
    const target = resolveListRefreshWindow(baseWindow);
    const completeNotice = onRefreshStarted?.();
    const current = () =>
      !controller.signal.aborted &&
      active.current === controller &&
      currentGeneration.current === generation &&
      currentEnabled.current;
    try {
      await client.cancelQueries({ queryKey: queryKey(window), exact: true });
      if (!current()) return;
      const page = await fetchFirstPage(target, controller.signal);
      if (!current()) return;
      const key = queryKey(target);
      await client.cancelQueries({ queryKey: key, exact: true });
      if (!current()) return;
      client.setQueryData<InfiniteData<Page, string | null>>(key, {
        pages: [page],
        pageParams: [null],
      });
      setOverride({ generation, window: target });
      onSuccess(page, target);
      completeNotice?.(target.from, target.to);
      setStatus({ generation, loading: false, error: false });
    } catch {
      if (current()) setStatus({ generation, loading: false, error: true });
    } finally {
      if (active.current === controller) active.current = null;
    }
  }, [
    baseWindow,
    client,
    enabled,
    fetchFirstPage,
    generation,
    onSuccess,
    onRefreshStarted,
    queryKey,
    window,
  ]);

  return {
    window,
    refresh,
    refreshing: enabled && status?.generation === generation && status.loading,
    refreshError: enabled && status?.generation === generation && status.error,
  };
}
