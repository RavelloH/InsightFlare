import type { DatabaseRuntime } from "@/lib/db";

// Remove leaves first. Never cascade an unbounded token family in a maintenance run.
export async function cleanupOAuth(db: DatabaseRuntime, budget = 10000) {
  let deleted = 0;
  for (const [table, expiry, guard] of [
    ["oauth_limits", "expires_at", ""],
    ["oauth_login_requests", "expires_at", ""],
    ["oauth_consents", "expires_at", ""],
    ["oauth_credentials", "purge_at", ""],
    [
      "oauth_grants",
      "expires_at",
      "AND NOT EXISTS (SELECT 1 FROM oauth_credentials WHERE grant_id=oauth_grants.id)",
    ],
    [
      "oauth_clients",
      "expires_at",
      "AND NOT EXISTS (SELECT 1 FROM oauth_grants WHERE client_id=oauth_clients.id) AND NOT EXISTS (SELECT 1 FROM oauth_consents WHERE client_id=oauth_clients.id) AND NOT EXISTS (SELECT 1 FROM oauth_login_requests WHERE client_id=oauth_clients.id)",
    ],
  ] as const) {
    const quota = Math.min(2000, budget - deleted);
    if (quota <= 0) break;
    for (let remaining = quota; remaining > 0;) {
      const limit = Math.min(250, remaining);
      const result = await db.run({
        sql: `DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table}
 WHERE ${expiry} <= unixepoch() ${guard} ORDER BY ${expiry} LIMIT ?)`,
        bindings: [limit],
        tag: "oauth.cleanup",
      });
      deleted += result.meta.changes;
      remaining -= result.meta.changes;
      if (result.meta.changes < limit) break;
    }
  }
  return deleted;
}
