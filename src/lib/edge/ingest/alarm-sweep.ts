import { createDatabaseRuntime } from "@/lib/db";
import {
  errorLogData,
  type InvocationLogger,
} from "@/lib/edge/observability/logger";
import type { DoReportCollector } from "@/lib/edge/performance-report/do";
import type { Env } from "@/lib/edge/types";
const SWEEP_PARALLELISM = 8;
interface SiteRow {
  id: string;
}
/**
 * Wake every site DO so previously stranded due work can re-enter the normal
 * per-DO Alarm pipeline. This only reconciles the Alarm; it does not force a
 * flush or delete any buffered rows.
 */
export async function sweepIngestAlarms(
  env: Env,
  logger: InvocationLogger,
  diagnostic?: DoReportCollector | Promise<DoReportCollector | undefined>,
): Promise<void> {
  let sites: SiteRow[];
  try {
    const result = await createDatabaseRuntime(env.DB).all<SiteRow>({
      sql: "SELECT id FROM sites ORDER BY created_at ASC",
      tag: "ingest.alarm_sweep.sites",
    });
    sites = result.results;
  } catch (error) {
    logger.error("scheduled.ingest_alarm_sweep_failed", errorLogData(error));
    // The coordinator will still release its bounded diagnostic decision.
    void Promise.resolve(diagnostic).then((collector) => collector?.fail());
    return;
  }

  const collector = await diagnostic;
  const selection = collector?.select(sites);
  if (selection) sites = [...selection.selected, ...selection.rest];
  const selectedCount = selection?.selected.length ?? 0;
  let cursor = 0;
  let reconciled = 0;
  let failed = 0;
  const workers = Array.from(
    { length: Math.min(SWEEP_PARALLELISM, sites.length) },
    async () => {
      while (true) {
        const index = cursor;
        cursor += 1;
        if (index >= sites.length) return;

        const siteId = String(sites[index]?.id ?? "");
        if (!siteId) continue;
        const collect = index < selectedCount && collector?.active;
        try {
          const stub = env.INGEST_DO.get(env.INGEST_DO.idFromName(siteId));
          const response = await stub.fetch(
            collect
              ? "https://ingest.internal/reconcile?diagnostic=summary"
              : "https://ingest.internal/reconcile",
            { method: "POST" },
          );
          if (!response.ok) {
            throw new Error(`reconcile_status_${response.status}`);
          }
          reconciled += 1;
          if (collect) {
            try {
              const payload = (await response.json()) as {
                diagnostic?: unknown;
              };
              collector?.observe(payload.diagnostic);
            } catch {
              collector?.observe(null);
            }
          }
        } catch (error) {
          failed += 1;
          if (collect) collector?.observe(null);
          logger.warn("scheduled.ingest_alarm_sweep_site_failed", {
            siteId,
            ...errorLogData(error),
          });
        }
      }
    },
  );

  await Promise.all(workers);
  collector?.finish();
  logger.info("scheduled.ingest_alarm_sweep_completed", {
    siteCount: sites.length,
    reconciled,
    failed,
  });
}
