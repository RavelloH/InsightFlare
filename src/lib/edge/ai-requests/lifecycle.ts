import {
  createDatabaseRuntime,
  type DatabaseRuntime,
  type DatabaseStatement,
} from "@/lib/db";
import type { Env } from "@/lib/edge/types";

interface GenerationRow {
  site_pk: number;
  generation: number;
}

const maintenanceLimit = 40;
const retryAfterMs = 5 * 60_000;

export function aiRequestBufferName(
  sitePk: number,
  generation: number,
): string {
  return generation === 1 ? String(sitePk) : sitePk + ":" + generation;
}

function buffer(
  namespace: DurableObjectNamespace,
  job: GenerationRow,
): DurableObjectStub {
  return namespace.get(
    namespace.idFromName(aiRequestBufferName(job.site_pk, job.generation)),
  );
}

function ensureSucceeded(results: readonly D1Result[]): void {
  if (results.some((result) => !result.success))
    throw new Error("ai_request_lifecycle_write_failed");
}

function generations(result: D1Result | undefined): GenerationRow[] {
  return (result?.results ?? []) as GenerationRow[];
}

async function dispatchCleanup(
  db: DatabaseRuntime,
  namespace: DurableObjectNamespace,
  job: GenerationRow,
  now: number,
): Promise<void> {
  const bindings = [job.site_pk, job.generation] as const;
  try {
    const response = await buffer(namespace, job).fetch(
      "https://ai-requests.internal/close",
      { method: "POST" },
    );
    if (response.status !== 204)
      throw new Error("ai_request_buffer_cleanup_unconfirmed");
    ensureSucceeded([
      await db.run({
        sql: "DELETE FROM ai_request_buffer_cleanup WHERE site_pk = ? AND generation = ?",
        bindings,
        tag: "ai_requests.cleanup.confirm",
      }),
    ]);
  } catch {
    // The job was written with the fence and can be retried on a future cron.
    ensureSucceeded([
      await db.run({
        sql: "UPDATE ai_request_buffer_cleanup SET retry_at = ? WHERE site_pk = ? AND generation = ?",
        bindings: [now + retryAfterMs, ...bindings],
        tag: "ai_requests.cleanup.defer",
      }),
    ]);
  }
}

/** Block old writes before the site row and its analytics tables are deleted. */
export async function fenceDeletedAiRequestSites(
  env: Env,
  siteIds: readonly string[],
): Promise<void> {
  const namespace = env.AI_REQUESTS_DO;
  if (!namespace || siteIds.length === 0) return;
  const db = createDatabaseRuntime(env.DB);
  for (let start = 0; start < siteIds.length; start += 50) {
    const ids = siteIds.slice(start, start + 50);
    const match = "(" + ids.map(() => "?").join(",") + ")";
    const results = await db.batch([
      {
        sql:
          "INSERT OR IGNORE INTO site_identities (site_id) SELECT id FROM sites WHERE id IN " +
          match,
        bindings: ids,
        tag: "ai_requests.delete.identity",
      },
      {
        sql:
          "INSERT OR IGNORE INTO ai_request_buffer_cleanup (site_pk, generation) " +
          "SELECT site_pk, generation FROM ai_request_server_sites WHERE closed = 0 AND site_id IN " +
          match +
          " RETURNING site_pk, generation",
        bindings: ids,
        tag: "ai_requests.delete.queue_cleanup",
      },
      {
        sql:
          "INSERT INTO ai_request_server_sites (site_pk, site_id, closed) " +
          "SELECT i.site_pk, s.id, 1 FROM sites s JOIN site_identities i ON i.site_id = s.id WHERE s.id IN " +
          match +
          " ON CONFLICT(site_pk) DO UPDATE SET closed = 1, recover_after = NULL",
        bindings: ids,
        tag: "ai_requests.delete.fence",
      },
      {
        sql:
          "UPDATE ai_cf_hosts SET active = 0, lease_until_ms = 0 WHERE active = 1 AND site_pk IN " +
          "(SELECT site_pk FROM ai_cf_sites WHERE site_id IN " +
          match +
          ")",
        bindings: ids,
        tag: "ai_requests.cloudflare.delete_fence",
      },
    ]);
    ensureSucceeded(results);
    if (siteIds.length === 1) {
      await Promise.allSettled(
        generations(results[1]).map((job) =>
          dispatchCleanup(db, namespace, job, Date.now()),
        ),
      );
    }
  }
}

/** The cutoff applies only to the AI write scope of this site's older keys. */
export async function resetAiRequestData(
  env: Env,
  siteId: string,
  teamId: string,
  now = Date.now(),
): Promise<{ minimumKeyCreatedAt: number } | null> {
  const db = createDatabaseRuntime(env.DB);
  const namespace = env.AI_REQUESTS_DO;
  if (!namespace) throw new Error("ai_request_buffer_not_configured");
  const authorizedSite = "SELECT id FROM sites WHERE id = ? AND team_id = ?";
  const currentSite =
    "SELECT site_pk FROM ai_request_server_sites WHERE closed = 0 AND site_id IN (" +
    authorizedSite +
    ")";
  const bindings = [siteId, teamId];
  const statements: DatabaseStatement[] = [
    {
      sql: "INSERT OR IGNORE INTO site_identities (site_id) " + authorizedSite,
      bindings,
      tag: "ai_requests.reset.identity",
    },
    {
      sql:
        "INSERT OR IGNORE INTO ai_request_buffer_cleanup (site_pk, generation) " +
        "SELECT site_pk, generation FROM ai_request_server_sites WHERE site_pk IN (" +
        currentSite +
        ")" +
        " RETURNING site_pk, generation",
      bindings,
      tag: "ai_requests.reset.queue_cleanup",
    },
    {
      sql:
        "INSERT INTO ai_request_server_sites (site_pk, site_id, generation, reset_at_ms) " +
        "SELECT i.site_pk, i.site_id, 2, ? FROM site_identities i WHERE i.site_id IN (" +
        authorizedSite +
        ") " +
        "ON CONFLICT(site_pk) DO UPDATE SET generation = ai_request_server_sites.generation + 1, " +
        "reset_at_ms = MAX(reset_at_ms, excluded.reset_at_ms), recover_after = NULL WHERE closed = 0 " +
        "RETURNING reset_at_ms",
      bindings: [now, ...bindings],
      tag: "ai_requests.reset.generation",
    },
    {
      sql:
        "DELETE FROM ai_request_hostnames WHERE site_pk IN (" +
        currentSite +
        ")",
      bindings,
      tag: "ai_requests.reset.hostnames",
    },
    {
      sql:
        "DELETE FROM ai_request_server_batches WHERE site_pk IN (" +
        currentSite +
        ")",
      bindings,
      tag: "ai_requests.reset.batches",
    },
    {
      sql:
        "DELETE FROM ai_request_server_hour_issues WHERE site_pk IN (" +
        currentSite +
        ")",
      bindings,
      tag: "ai_requests.reset.hour_issues",
    },
    {
      sql:
        "INSERT INTO ai_cf_sites (site_pk, site_id, reset_hour, settings_nonce) SELECT site_pk, site_id, ?, hex(randomblob(16)) " +
        "FROM ai_request_server_sites WHERE site_pk IN (" +
        currentSite +
        ") " +
        "ON CONFLICT(site_pk) DO UPDATE SET reset_hour = MAX(ai_cf_sites.reset_hour, excluded.reset_hour), settings_nonce = hex(randomblob(16))",
      bindings: [Math.floor(now / 3_600_000) + 1, ...bindings],
      tag: "ai_requests.reset.cloudflare_cutoff",
    },
    {
      sql: "DELETE FROM ai_cf_hosts WHERE site_pk IN (" + currentSite + ")",
      bindings,
      tag: "ai_requests.reset.cloudflare_hosts",
    },
  ];
  const results = await db.batch(statements);
  ensureSucceeded(results);
  const state = results[2]?.results[0] as { reset_at_ms: number } | undefined;
  if (!state) return null;
  await Promise.allSettled(
    generations(results[1]).map((job) =>
      dispatchCleanup(db, namespace, job, now),
    ),
  );
  return { minimumKeyCreatedAt: Math.floor(state.reset_at_ms / 1_000) + 1 };
}

export async function retryAiRequestHour(
  env: Env,
  siteId: string,
  teamId: string,
  hour: number,
): Promise<"scheduled" | "missing" | "unavailable"> {
  if (!env.AI_REQUESTS_DO) return "unavailable";
  const db = createDatabaseRuntime(env.DB);
  const job = await db.first<GenerationRow>({
    sql:
      "SELECT a.site_pk, a.generation FROM ai_request_server_sites a JOIN sites s ON s.id = a.site_id " +
      "JOIN ai_request_server_hour_issues i ON i.site_pk = a.site_pk " +
      "WHERE a.closed = 0 AND s.id = ? AND s.team_id = ? AND i.hour_bucket = ?",
    bindings: [siteId, teamId, hour],
    tag: "ai_requests.retry_hour.lookup",
  });
  if (!job) return "missing";
  const response = await buffer(env.AI_REQUESTS_DO, job).fetch(
    "https://ai-requests.internal/retry-hour",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ hour }),
    },
  );
  return response.ok ? "scheduled" : "unavailable";
}

export async function registerAiBufferRecovery(
  db: DatabaseRuntime,
  {
    sitePk,
    generation,
    after,
  }: { sitePk: number; generation: number; after: number },
): Promise<boolean> {
  const result = await db.run({
    sql:
      "UPDATE ai_request_server_sites SET recover_after = MIN(COALESCE(recover_after, ?), ?) " +
      "WHERE site_pk = ? AND generation = ? AND closed = 0 RETURNING site_pk",
    bindings: [after, after, sitePk, generation],
    tag: "ai_requests.recovery.register",
  });
  ensureSucceeded([result]);
  return result.results.length > 0;
}

export async function clearAiBufferRecovery(
  db: DatabaseRuntime,
  site: GenerationRow,
): Promise<void> {
  ensureSucceeded([
    await db.run({
      sql:
        "UPDATE ai_request_server_sites SET recover_after = NULL WHERE site_pk = ? AND generation = ? " +
        "AND recover_after IS NOT NULL",
      bindings: [site.site_pk, site.generation],
      tag: "ai_requests.recovery.clear",
    }),
  ]);
}

/** Cron only touches retired buffers and active queues whose recovery deadline has passed. */
export async function maintainAiRequestBuffers(
  env: Env,
  now = Date.now(),
): Promise<void> {
  const namespace = env.AI_REQUESTS_DO;
  if (!namespace) return;
  const db = createDatabaseRuntime(env.DB);
  const [cleanup, recovery] = await Promise.all([
    db.all<GenerationRow>({
      sql:
        "SELECT site_pk, generation FROM ai_request_buffer_cleanup WHERE retry_at <= ? " +
        "ORDER BY retry_at, site_pk, generation LIMIT ?",
      bindings: [now, maintenanceLimit],
      tag: "ai_requests.cleanup.due",
    }),
    db.all<GenerationRow & { recover_after: number }>({
      sql:
        "SELECT site_pk, generation, recover_after FROM ai_request_server_sites " +
        "WHERE recover_after <= ? AND closed = 0 ORDER BY recover_after, site_pk LIMIT ?",
      bindings: [now, maintenanceLimit],
      tag: "ai_requests.recovery.due",
    }),
  ]);
  ensureSucceeded([cleanup, recovery]);
  for (
    let start = 0;
    start < Math.max(cleanup.results.length, recovery.results.length);
    start += 4
  ) {
    await Promise.all([
      ...cleanup.results
        .slice(start, start + 4)
        .map((job) => dispatchCleanup(db, namespace, job, now)),
      ...recovery.results.slice(start, start + 4).map(async (job) => {
        // Leave a later deadline if this call or the next alarm is interrupted.
        ensureSucceeded([
          await db.run({
            sql: "UPDATE ai_request_server_sites SET recover_after = ? WHERE site_pk = ? AND generation = ? AND recover_after = ?",
            bindings: [
              now + retryAfterMs,
              job.site_pk,
              job.generation,
              job.recover_after,
            ],
            tag: "ai_requests.recovery.defer",
          }),
        ]);
        const response = await buffer(namespace, job).fetch(
          "https://ai-requests.internal/recover",
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(job),
          },
        );
        if (!response.ok) throw new Error("ai_request_buffer_wake_failed");
      }),
    ]);
  }
}
