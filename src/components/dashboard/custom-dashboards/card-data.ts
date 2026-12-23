import { queryOptions } from "@tanstack/react-query";

import { fetchGoals } from "@/lib/dashboard/client/data";

/** Shared browser-only budget for card queries. TanStack Query deduplicates
 * before a query enters this queue. Aborted queued reads never start. */
export const CARD_READ_CONCURRENCY = 4;

export function createCardReadScheduler(limit = CARD_READ_CONCURRENCY) {
  let running = 0;
  const queue: (() => void)[] = [];
  const drain = () => {
    while (running < limit && queue.length > 0) queue.shift()?.();
  };
  return <T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> => {
    if (signal.aborted) return Promise.reject(signal.reason);
    return new Promise<T>((resolve, reject) => {
      const cancel = () => {
        const index = queue.indexOf(start);
        if (index >= 0) queue.splice(index, 1);
        reject(signal.reason);
      };
      const start = () => {
        signal.removeEventListener("abort", cancel);
        if (signal.aborted) {
          reject(signal.reason);
          return;
        }
        running++;
        void Promise.resolve()
          .then(() => {
            signal.throwIfAborted();
            return run();
          })
          .then(resolve, reject)
          .finally(() => {
            running--;
            drain();
          });
      };
      signal.addEventListener("abort", cancel, { once: true });
      queue.push(start);
      drain();
    });
  };
}
export const scheduleCardRead = createCardReadScheduler();

/** Goals of one site, for the card editor and the dashboard page. */
export function siteGoalsQueryOptions(siteId: string, enabled: boolean) {
  return queryOptions({
    queryKey: ["custom-dashboard", "site-goals", siteId],
    queryFn: ({ signal }) =>
      scheduleCardRead(signal, () => fetchGoals(siteId, { signal })),
    enabled: enabled && Boolean(siteId),
    staleTime: 60_000,
  });
}
