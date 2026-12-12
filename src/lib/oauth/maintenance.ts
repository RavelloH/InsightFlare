import type { DatabaseRuntime } from "@/lib/db";

// Remove leaves first. Never cascade an unbounded token family in a maintenance run.
export async function cleanupOAuth(db: DatabaseRuntime, budget = 500) {
  let deleted = 0;
  for (const [table, expiry, guard] of [
    ["oauth_limits", "expires_at", ""],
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
      "AND NOT EXISTS (SELECT 1 FROM oauth_grants WHERE client_id=oauth_clients.id) AND NOT EXISTS (SELECT 1 FROM oauth_consents WHERE client_id=oauth_clients.id)",
    ],
  ] as const) {
    if (deleted >= budget) break;
    const result = await db.run({
      sql: `DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table}
 WHERE ${expiry} <= unixepoch() ${guard} ORDER BY ${expiry} LIMIT ?)`,
      bindings: [Math.min(100, budget - deleted)],
      tag: "oauth.cleanup",
    });
    deleted += result.meta.changes;
  }
  return deleted;
}
