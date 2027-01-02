import { createDatabaseRuntime } from "@/lib/db";
import type {
  ScheduledTaskContext,
  ScheduledTaskOutcome,
} from "@/lib/edge/scheduled-tasks/runner";

import { encodeGroupedRequestBlocks } from "./blocks";
import { CloudflareSyncError, fetchCloudflareHour } from "./cloudflare-query";
import {
  readCloudflareToken,
  readStoredCloudflareCapability,
} from "./cloudflare-settings";
import {
  claimCloudflareHost,
  cloudflareAttempt,
  deferCloudflareConnection,
  finishCloudflareHost,
  publishCloudflareSnapshot,
} from "./cloudflare-store";
import { aiRequestSitePolicy } from "./policy";
import { HOUR_MS } from "./protocol";

const halfHour = HOUR_MS / 2;
const safetyLag = 5 * 60_000;

/** One bounded tick. A host's lease and connection generation fence each hour publication. */
export async function runAiCloudflareSync(
  context: ScheduledTaskContext,
): Promise<ScheduledTaskOutcome> {
  const { env, externalFetch, shouldStop } = context;
  const db = createDatabaseRuntime(env.DB);
  const tickStarted = Date.now();
  const counts = {
    hosts: 0,
    queries: 0,
    published: 0,
    unobserved: 0,
    failed: 0,
    truncated: 0,
  };
  const due = await db.all<{ hostId: number; siteId: string; domain: string }>({
    sql:
      "SELECT h.id AS hostId, s.id AS siteId, s.domain FROM ai_cf_hosts h " +
      "JOIN ai_cf_connections c ON c.id = h.connection_id JOIN ai_cf_sites a ON a.site_pk = h.site_pk " +
      "JOIN sites s ON s.id = a.site_id AND s.team_id = c.team_id " +
      "WHERE h.active = 1 AND c.enabled = 1 AND c.retry_at_ms <= ? AND h.next_run_at_ms <= ? AND h.lease_until_ms <= ? " +
      "ORDER BY h.next_run_at_ms, h.id LIMIT 12",
    bindings: [tickStarted, tickStarted, tickStarted],
    tag: "ai_requests.cloudflare.due",
  });

  const canContinue = () =>
    counts.queries < 48 && Date.now() - tickStarted < 90_000 && !shouldStop?.();
  for (const site of due.results) {
    if (!canContinue()) break;
    const lease = await claimCloudflareHost(db, site.hostId, Date.now());
    if (!lease) continue;
    counts.hosts++;
    // Reserve a whole dense-hour budget for another due host.
    const startQueries = counts.queries;
    const hostBudget = due.results.length > 1 ? 24 : 48;
    let budgetInterrupted = false;
    const available = () =>
      canContinue() && counts.queries - startQueries < hostBudget;
    const fetcher: typeof fetch = (url, init) => {
      if (!available()) {
        budgetInterrupted = true;
        return Promise.reject(new Error("cloudflare_sync_budget"));
      }
      counts.queries++;
      const deadline = AbortSignal.timeout(
        Math.max(1, tickStarted + 90_000 - Date.now()),
      );
      return externalFetch(url, {
        ...init,
        signal: init?.signal
          ? AbortSignal.any([init.signal, deadline])
          : deadline,
      });
    };
    let nextCompleteHour = lease.nextCompleteHour;
    let recentBackfillHour = lease.recentBackfillHour;
    let backfillHour = lease.backfillHour;
    let error: string | null = null;
    let coolDown = halfHour;
    try {
      const capability = readStoredCloudflareCapability(lease.capability);
      const token = await readCloudflareToken(env, lease.cipher);
      const policy = await aiRequestSitePolicy(env, site.siteId, site.domain);
      if (!policy.allowsHostname(lease.hostname))
        throw new CloudflareSyncError("incompatible");

      const now = Date.now();
      const safeUntil = Math.floor((now - safetyLag) / 60_000) * 60_000;
      const currentHour = Math.floor(safeUntil / HOUR_MS);
      const oldestHour = Math.max(
        lease.firstHour,
        Math.ceil((now - capability.lookbackSeconds * 1000) / HOUR_MS),
      );
      nextCompleteHour = Math.max(nextCompleteHour, oldestHour);
      const recentFloor = Math.max(oldestHour, lease.initialHour - 23);
      if (recentBackfillHour < oldestHour) recentBackfillHour = recentFloor - 1;
      backfillHour = Math.max(backfillHour, oldestHour);
      const recent = Array.from(
        { length: 4 },
        (_, index) => recentBackfillHour - index,
      ).filter((hour) => hour >= recentFloor && hour < currentHour - 1);
      const older =
        recentBackfillHour - recent.length < recentFloor
          ? Array.from(
              { length: 6 },
              (_, index) => backfillHour + index,
            ).filter(
              (hour) => hour < lease.initialHour - 23 && hour < currentHour - 1,
            )
          : [];
      const closing = Array.from(
        { length: 6 },
        (_, i) => nextCompleteHour + i,
      ).filter((h) => h < currentHour);
      // Rotate the first lane so expensive hours cannot permanently starve
      // the latest observations, post-attachment recovery or historical work.
      const lanes = [
        [currentHour, currentHour - 1],
        closing,
        [...recent, ...older],
      ];
      const first = (lease.revision - 1) % lanes.length;
      const work = new Set(
        [...lanes.slice(first), ...lanes.slice(0, first)].flat(),
      );
      const settled = new Set<number>();
      const markDone = (hour: number) => {
        if (hour < currentHour) settled.add(hour);
        while (settled.has(nextCompleteHour)) nextCompleteHour++;
        while (
          recent.includes(recentBackfillHour) &&
          settled.has(recentBackfillHour)
        )
          recentBackfillHour--;
        while (older.includes(backfillHour) && settled.has(backfillHour))
          backfillHour++;
      };
      for (const hour of work) {
        if (!available()) break;
        if (hour < oldestHour) continue;
        const from = hour * HOUR_MS;
        const until = Math.min(from + HOUR_MS, safeUntil);
        if (from >= until) continue;
        try {
          const groups = await fetchCloudflareHour({
            zoneId: lease.zoneId,
            token,
            fetcher,
            capability,
            host: lease.hostname,
            from,
            until,
            preparePath: policy.preparePath,
          });
          const blocks = encodeGroupedRequestBlocks(groups.rows);
          if (blocks.length > 0) {
            if (
              await publishCloudflareSnapshot(db, lease, {
                hour,
                from,
                until,
                sampling: groups.sampling,
                blocks,
                now: Date.now(),
              })
            )
              counts.published++;
            else break;
          } else {
            if (
              !(await cloudflareAttempt(
                db,
                lease,
                hour,
                "unobserved",
                Date.now(),
              ))
            )
              break;
            counts.unobserved++;
          }
          markDone(hour);
        } catch (failure) {
          // Do not mark a deferred subquery failed; do record a live request that timed out.
          if (budgetInterrupted) break;
          const kind =
            failure instanceof CloudflareSyncError ? failure.code : "upstream";
          error = kind;
          if (kind === "truncated") {
            counts.truncated++;
            if (
              !(await cloudflareAttempt(
                db,
                lease,
                hour,
                "truncated",
                Date.now(),
              ))
            )
              break;
            // A saturated historical hour is recorded as a gap. Advance to older hours.
            markDone(hour);
          } else {
            counts.failed++;
            await cloudflareAttempt(db, lease, hour, "failed", Date.now());
            if (
              failure instanceof CloudflareSyncError &&
              failure.retryAfterMs !== undefined
            )
              coolDown = Math.max(halfHour, failure.retryAfterMs);
            if (kind === "rate_limited")
              await deferCloudflareConnection(db, lease, Date.now() + coolDown);
            break;
          }
        }
      }
    } catch (failure) {
      counts.failed++;
      error =
        failure instanceof CloudflareSyncError ? failure.code : "upstream";
    } finally {
      const now = Date.now();
      await finishCloudflareHost(db, lease, {
        now,
        nextRun:
          coolDown > halfHour
            ? now + coolDown
            : (Math.floor(now / halfHour) + 1) * halfHour,
        nextCompleteHour,
        recentBackfillHour,
        backfillHour,
        error,
      });
    }
  }
  await context.logger.info(
    "ai_requests.cloudflare.sync",
    "Cloudflare AI requests synchronized",
    counts,
  );
  const stopped = shouldStop?.();
  const failures = counts.failed + counts.truncated;
  return {
    status: failures
      ? counts.published + counts.unobserved
        ? "partial"
        : "failed"
      : "success",
    summary: counts,
    ...(stopped ? { stopped } : {}),
  };
}
