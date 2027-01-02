import { createDatabaseRuntime, type DatabaseStatement } from "@/lib/db";
import {
  decryptSecret,
  encryptSecret,
} from "@/lib/edge/auth/secret-encryption";
import type { Env } from "@/lib/edge/types";
import { SECRET_PURPOSES } from "@/lib/secrets";

import {
  type CloudflareCapability,
  CloudflareSyncError,
  fetchCloudflareHour,
  getCloudflareCapability,
} from "./cloudflare-query";
import { aiRequestSitePolicy } from "./policy";
import { hostname, HOUR_MS } from "./protocol";

const purpose = SECRET_PURPOSES.aiCloudflareTokenEncryption;

interface Connection {
  generation: number;
  id: string;
  zone_id: string;
  enabled: number;
  token_ciphertext: string;
  capability_json: string;
}

interface SiteTarget {
  siteId: string;
  teamId: string;
  domain: string;
}

interface AttachOptions {
  zoneId: string;
  token?: string;
  hosts: readonly string[];
  primary: boolean;
}

export async function attachCloudflareSite(
  env: Env,
  site: SiteTarget,
  input: AttachOptions,
  now = Date.now(),
): Promise<void> {
  const policy = await aiRequestSitePolicy(env, site.siteId, site.domain);
  const hosts = Array.from(new Set(input.hosts.map(hostname)));
  if (
    hosts.length === 0 ||
    hosts.length > 20 ||
    hosts.some((host) => !host || !policy.allowsHostname(host))
  )
    throw new CloudflareSyncError("incompatible");

  const db = createDatabaseRuntime(env.DB);
  const zoneId = input.zoneId.toLowerCase();
  // Read one snapshot before the network round trip. A scheduler lease is not
  // a configuration change; only active membership, site edits or credentials
  // invalidate the probe.
  const activeIds =
    "(SELECT coalesce(group_concat(h.id), '') FROM (SELECT id FROM ai_cf_hosts WHERE site_pk = a.site_pk AND active = 1 ORDER BY id) h)";
  const snapshotQuery =
    "SELECT c.id, c.generation, c.enabled, c.token_ciphertext, coalesce(a.settings_nonce, '') AS nonce, " +
    activeIds +
    " AS members FROM sites s LEFT JOIN ai_cf_sites a ON a.site_id = s.id LEFT JOIN ai_cf_connections c ON c.team_id = s.team_id AND c.zone_id = ? WHERE s.id = ? AND s.team_id = ? AND s.domain = ?";
  const snapshotKeys = [zoneId, site.siteId, site.teamId, site.domain];
  const snapshot = await db.first<
    Connection & { nonce: string; members: string }
  >({
    sql: snapshotQuery,
    bindings: snapshotKeys,
    tag: "ai_requests.cloudflare.connection",
  });
  if (!snapshot) throw new CloudflareSyncError("stale_binding");
  const existing = snapshot.id ? snapshot : null;
  if (!input.token && (!existing || existing.enabled !== 1))
    throw new CloudflareSyncError("credentials");
  const token =
    input.token ??
    (await decryptSecret(env, existing!.token_ciphertext, purpose));
  const capability = await getCloudflareCapability({ zoneId, token });
  // Only attach after the intended fields work together under this token.
  const sampleUntil = Math.floor((now - 5 * 60_000) / 60_000) * 60_000;
  await fetchCloudflareHour({
    zoneId,
    token,
    capability,
    host: hosts[0]!,
    from: sampleUntil - 60_000,
    until: sampleUntil,
    preparePath: () => null,
  });

  const activeHour = Math.floor(now / HOUR_MS);
  const boundary = activeHour + 1;
  const retentionStart = Math.max(
    activeHour - 30 * 24,
    Math.ceil((now - capability.lookbackSeconds * 1_000) / HOUR_MS),
  );

  const latestPolicy = await aiRequestSitePolicy(env, site.siteId, site.domain);
  if (hosts.some((host) => !latestPolicy.allowsHostname(host)))
    throw new CloudflareSyncError("stale_binding");

  const nonce = crypto.randomUUID();
  const matchesSnapshot =
    "EXISTS (SELECT 1 FROM (" +
    snapshotQuery +
    ") WHERE nonce = ? AND members = ? AND id IS ? AND generation IS ? AND enabled IS ?)";
  const snapshotBindings = [
    ...snapshotKeys,
    snapshot.nonce,
    snapshot.members,
    existing?.id ?? null,
    existing?.generation ?? null,
    existing?.enabled ?? null,
  ];
  const owned =
    "SELECT site_id FROM ai_cf_sites WHERE site_id = ? AND settings_nonce = ?";
  const ownedKeys = [site.siteId, nonce];
  const siteKey =
    "(SELECT site_pk FROM ai_cf_sites WHERE site_id = ? AND settings_nonce = ?)";
  const selectedConnection =
    "(SELECT id FROM ai_cf_connections WHERE team_id = ? AND zone_id = ? AND enabled = 1)";
  const hostsJson = JSON.stringify(hosts);
  const statements: DatabaseStatement[] = [
    {
      sql:
        "INSERT OR IGNORE INTO site_identities(site_id) SELECT ? WHERE " +
        matchesSnapshot,
      bindings: [site.siteId, ...snapshotBindings],
      tag: "ai_requests.cloudflare.identity",
    },
    {
      sql:
        "INSERT INTO ai_cf_sites(site_pk, site_id, settings_nonce) SELECT site_pk, site_id, ? FROM site_identities WHERE site_id = ? AND " +
        matchesSnapshot +
        " ON CONFLICT(site_pk) DO UPDATE SET settings_nonce = excluded.settings_nonce RETURNING site_pk",
      bindings: [nonce, site.siteId, ...snapshotBindings],
      tag: "ai_requests.cloudflare.reserve_binding",
    },
  ];
  if (input.token) {
    const cipher = await encryptSecret(env, token, purpose);
    statements.push({
      sql:
        "INSERT INTO ai_cf_connections (id, team_id, zone_id, token_ciphertext, capability_json, updated_at_ms) " +
        "SELECT ?, ?, ?, ?, ?, ? WHERE EXISTS (" +
        owned +
        ") " +
        "ON CONFLICT(team_id, zone_id) DO UPDATE SET token_ciphertext = excluded.token_ciphertext, enabled = 1, " +
        "generation = generation + 1, capability_json = excluded.capability_json, updated_at_ms = excluded.updated_at_ms, retry_at_ms = 0",
      bindings: [
        crypto.randomUUID(),
        site.teamId,
        zoneId,
        cipher,
        JSON.stringify(capability),
        now,
        ...ownedKeys,
      ],
      tag: "ai_requests.cloudflare.save_token",
    });
  } else {
    statements.push({
      sql:
        "UPDATE ai_cf_connections SET capability_json = ?, updated_at_ms = ? " +
        "WHERE team_id = ? AND zone_id = ? AND token_ciphertext = ? AND enabled = 1 AND EXISTS (" +
        owned +
        ")",
      bindings: [
        JSON.stringify(capability),
        now,
        site.teamId,
        zoneId,
        existing!.token_ciphertext,
        ...ownedKeys,
      ],
      tag: "ai_requests.cloudflare.refresh_capability",
    });
  }
  statements.push(
    {
      sql:
        "UPDATE ai_cf_hosts SET active = 0, end_hour = MAX(first_hour, ?), lease_until_ms = 0 " +
        "WHERE site_pk = " +
        siteKey +
        " AND active = 1 AND " +
        selectedConnection +
        " IS NOT NULL AND " +
        "(connection_id <> " +
        selectedConnection +
        " OR hostname NOT IN (SELECT value FROM json_each(?)))",
      bindings: [
        boundary,
        ...ownedKeys,
        site.teamId,
        zoneId,
        site.teamId,
        zoneId,
        hostsJson,
      ],
      tag: "ai_requests.cloudflare.retire_hosts",
    },
    {
      sql:
        "INSERT INTO ai_cf_hosts (site_pk, connection_id, hostname, first_hour, active, initial_hour, recent_backfill_hour, backfill_hour, next_run_at_ms) " +
        "SELECT a.site_pk, c.id, j.value, MAX(a.reset_hour, CASE WHEN EXISTS " +
        "(SELECT 1 FROM ai_cf_hosts prior WHERE prior.site_pk = a.site_pk AND prior.hostname = j.value) THEN ? ELSE ? END), " +
        "1, ?, ?, MAX(a.reset_hour, ?), ? " +
        "FROM ai_cf_sites a JOIN sites s ON s.id = a.site_id JOIN ai_cf_connections c ON c.team_id = s.team_id AND c.zone_id = ? " +
        "JOIN json_each(?) j WHERE s.id = ? AND s.team_id = ? AND a.settings_nonce = ? AND c.enabled = 1 AND NOT EXISTS " +
        "(SELECT 1 FROM ai_cf_hosts h WHERE h.site_pk = a.site_pk AND h.hostname = j.value AND h.active = 1)",
      bindings: [
        boundary,
        retentionStart,
        activeHour,
        activeHour - 2,
        retentionStart,
        now,
        zoneId,
        hostsJson,
        site.siteId,
        site.teamId,
        nonce,
      ],
      tag: "ai_requests.cloudflare.attach_hosts",
    },
    {
      sql:
        "INSERT INTO ai_cf_source_changes(host_id, from_hour, is_primary) SELECT h.id, MAX(h.first_hour, ?), ? " +
        "FROM ai_cf_hosts h WHERE h.active = 1 AND h.site_pk = " +
        siteKey +
        " AND COALESCE((SELECT ch.is_primary FROM ai_cf_source_changes ch WHERE ch.host_id = h.id AND ch.from_hour <= MAX(h.first_hour, ?) ORDER BY ch.from_hour DESC LIMIT 1), 0) <> ? " +
        "ON CONFLICT(host_id, from_hour) DO UPDATE SET is_primary = excluded.is_primary",
      bindings: [
        boundary,
        Number(input.primary),
        ...ownedKeys,
        boundary,
        Number(input.primary),
      ],
      tag: "ai_requests.cloudflare.select_primary",
    },
  );
  const results = await db.batch(statements);
  if (results.some((result) => !result.success))
    throw new Error("cloudflare_site_attach_failed");
  if (!results[1]?.results.length)
    throw new CloudflareSyncError("stale_binding");
}

export async function detachCloudflareSite(
  env: Env,
  { siteId, teamId }: SiteTarget,
  now = Date.now(),
): Promise<void> {
  const db = createDatabaseRuntime(env.DB);
  await db.batch([
    {
      sql: "UPDATE ai_cf_sites SET settings_nonce = ? WHERE site_id IN (SELECT id FROM sites WHERE id = ? AND team_id = ?)",
      bindings: [crypto.randomUUID(), siteId, teamId],
      tag: "ai_requests.cloudflare.invalidate_probe",
    },
    {
      sql:
        "UPDATE ai_cf_hosts SET active = 0, end_hour = MAX(first_hour, ?), lease_until_ms = 0 " +
        "WHERE active = 1 AND site_pk IN (SELECT a.site_pk FROM ai_cf_sites a JOIN sites s ON s.id = a.site_id " +
        "WHERE s.id = ? AND s.team_id = ?)",
      bindings: [Math.floor(now / HOUR_MS) + 1, siteId, teamId],
      tag: "ai_requests.cloudflare.detach_site",
    },
  ]);
}

export async function disableCloudflareZone(
  env: Env,
  teamId: string,
  zoneId: string,
  now = Date.now(),
): Promise<void> {
  const db = createDatabaseRuntime(env.DB);
  const results = await db.batch([
    {
      sql:
        "UPDATE ai_cf_connections SET enabled = 0, generation = generation + 1, token_ciphertext = '', updated_at_ms = ? " +
        "WHERE team_id = ? AND zone_id = ? AND enabled = 1",
      bindings: [now, teamId, zoneId],
      tag: "ai_requests.cloudflare.disable_connection",
    },
    {
      sql:
        "UPDATE ai_cf_hosts SET active = 0, end_hour = MAX(first_hour, ?), lease_until_ms = 0 " +
        "WHERE active = 1 AND connection_id IN (SELECT id FROM ai_cf_connections WHERE team_id = ? AND zone_id = ?)",
      bindings: [Math.floor(now / HOUR_MS) + 1, teamId, zoneId],
      tag: "ai_requests.cloudflare.disable_hosts",
    },
  ]);
  if (results.some((result) => !result.success))
    throw new Error("cloudflare_disconnect_failed");
}

export async function cloudflareSiteStatus(
  env: Env,
  { siteId, teamId }: SiteTarget,
) {
  const db = createDatabaseRuntime(env.DB);
  const { results } = await db.all<{
    hostname: string;
    zoneId: string;
    enabled: number;
    backfillHour: number;
    firstHour: number;
    backfillPending: number;
    closedHourGap: number;
    primaryFromHour: number | null;
    error: string | null;
    observedAt: number | null;
  }>({
    sql:
      "SELECT h.hostname, c.zone_id AS zoneId, c.enabled, h.backfill_hour AS backfillHour, h.first_hour AS firstHour, " +
      "(h.recent_backfill_hour >= MAX(h.first_hour, h.initial_hour - 23, clock.floor) OR " +
      "MAX(h.backfill_hour, h.first_hour, clock.floor) < h.initial_hour - 23) AS backfillPending, " +
      "MAX(0, ? - MAX(clock.floor, h.first_hour, COALESCE(h.next_complete_hour, h.initial_hour - 1))) AS closedHourGap, " +
      "(SELECT CASE WHEN ch.is_primary = 1 THEN ch.from_hour END FROM ai_cf_source_changes ch WHERE ch.host_id = h.id ORDER BY ch.from_hour DESC LIMIT 1) AS primaryFromHour, h.last_error AS error, " +
      "(SELECT MAX(observed_at_ms) FROM ai_cf_hour_state WHERE host_id = h.id) AS observedAt " +
      "FROM ai_cf_hosts h JOIN ai_cf_sites a ON a.site_pk = h.site_pk JOIN sites s ON s.id = a.site_id " +
      "JOIN ai_cf_connections c ON c.id = h.connection_id AND c.team_id = s.team_id " +
      "JOIN (SELECT id, CAST((? - json_extract(capability_json, '$.lookbackSeconds') * 1000 + 3599999) / 3600000 AS INTEGER) AS floor FROM ai_cf_connections) clock ON clock.id = c.id " +
      "WHERE s.id = ? AND s.team_id = ? AND h.active = 1 ORDER BY h.hostname",
    bindings: [
      Math.floor((Date.now() - 5 * 60_000) / HOUR_MS),
      Date.now(),
      siteId,
      teamId,
    ],
    tag: "ai_requests.cloudflare.site_status",
  });
  return results;
}

export function readCloudflareToken(env: Env, cipher: string): Promise<string> {
  return decryptSecret(env, cipher, purpose);
}

export function readStoredCloudflareCapability(
  json: string,
): CloudflareCapability {
  return JSON.parse(json) as CloudflareCapability;
}
