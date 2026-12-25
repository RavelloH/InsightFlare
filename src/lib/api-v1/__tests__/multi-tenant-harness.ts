import type { DatabaseSync } from "node:sqlite";

import { createMigratedDatabase } from "@/../scripts/schema/database";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import {
  type ApiKeyScope,
  generateApiKeySecret,
  hashApiKeySecret,
} from "@/lib/edge/auth/api-key-store";
import type { Env } from "@/lib/edge/types";
import { v1Routes } from "@/lib/hono/routes/v1";

export const MULTI_TENANT_ALL_SCOPES: readonly ApiKeyScope[] = [
  "analytics:read",
  "analysis:read",
  "analysis:write",
  "site:read",
  "site:write",
  "site_config:read",
  "site_config:write",
  "events:write",
];

export interface SeededApiKey {
  readonly id: string;
  readonly teamId: string;
  readonly apiKey: string;
  readonly prefix: string;
  readonly scopes: readonly ApiKeyScope[];
  readonly siteIds: readonly string[];
}

export interface MultiTenantRequestOptions {
  readonly method?: string;
  readonly apiKey?: string | null;
  readonly body?: unknown;
  readonly headers?: Record<string, string>;
}

export interface MultiTenantHarness {
  readonly db: DatabaseSync;
  readonly env: Env;
  readonly ctx: ExecutionContext;
  readonly nowMs: number;
  readonly keys: {
    readonly teamAFull: SeededApiKey;
    readonly teamARestricted: SeededApiKey;
    readonly teamBFull: SeededApiKey;
  };
  readonly request: (
    path: string,
    options?: MultiTenantRequestOptions,
  ) => Promise<Response>;
  readonly close: () => void;
}

export async function createMultiTenantHarness(): Promise<MultiTenantHarness> {
  const db = createMigratedDatabase();
  const nowMs = Date.now();
  const visitTimestamp = nowMs - 60_000;

  db.exec(`
    INSERT INTO users(id, email, name, username) VALUES
      ('user-a', 'alice@team-a.test', 'Alice', 'alice'),
      ('user-b', 'bob@team-b.test', 'Bob', 'bob');

    INSERT INTO teams(id, name, slug, owner_user_id) VALUES
      ('team-a', 'Team Alpha', 'team-alpha', 'user-a'),
      ('team-b', 'Team Beta', 'team-beta', 'user-b');

    INSERT INTO sites(id, team_id, name, domain, project_slug) VALUES
      ('site-a', 'team-a', 'Alpha Site', 'alpha.test', 'alpha'),
      ('site-b', 'team-b', 'Beta Site', 'beta.test', 'beta');

    INSERT INTO site_identities(site_pk, site_id) VALUES
      (1, 'site-a'),
      (2, 'site-b');

    INSERT INTO saved_filters(id, site_id, owner_user_id, visibility, name, description, filter_dsl) VALUES
      ('filter-a', 'site-a', 'user-a', 'team', 'Alpha Filter', 'Team A saved filter', 'geo.country eq "US"'),
      ('filter-b', 'site-b', 'user-b', 'team', 'Beta Filter', 'Team B saved filter', 'geo.country eq "JP"');
  `);

  const insertVisit = db.prepare(
    `INSERT INTO visits(
      visit_id, site_id, visitor_id, session_id, status,
      started_at, last_activity_at, pathname, hostname,
      referrer_url, referrer_host, country, site_pk
    ) VALUES (?, ?, ?, ?, 'complete', ?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  // Seed 1 visit for Team A (site-a) and 3 visits for Team B (site-b) so team
  // analytics totals immediately reveal any cross-tenant leakage.
  insertVisit.run(
    "visit-a-1",
    "site-a",
    "visitor-a-1",
    "session-a-1",
    visitTimestamp,
    visitTimestamp,
    "/alpha",
    "alpha.test",
    "https://ref-a.test/",
    "ref-a.test",
    "US",
    1,
  );

  for (let i = 1; i <= 3; i += 1) {
    insertVisit.run(
      `visit-b-${i}`,
      "site-b",
      `visitor-b-${i}`,
      `session-b-${i}`,
      visitTimestamp - i * 1000,
      visitTimestamp - i * 1000,
      `/beta-${i}`,
      "beta.test",
      "https://ref-b.test/",
      "ref-b.test",
      "JP",
      2,
    );
  }

  const kv = new Map<string, string>();
  const env = {
    DB: createSqliteD1Database(db),
    MAIN_SECRET: "multi-tenant-e2e-main-secret",
    DAILY_SALT_SECRET: "multi-tenant-e2e-daily-salt",
    SITE_SETTINGS_KV: {
      get: async (key: string) => kv.get(key) ?? null,
      put: async (key: string, value: string) => {
        kv.set(key, value);
      },
      delete: async (key: string) => {
        kv.delete(key);
      },
    },
  } as unknown as Env;

  const insertKey = db.prepare(
    `INSERT INTO api_keys(id, team_id, name, key_prefix, key_hash, scopes_json, site_ids_json, created_by_user_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  async function seedKey(
    id: string,
    teamId: string,
    name: string,
    ownerUserId: string,
    scopes: readonly ApiKeyScope[],
    siteIds: readonly string[],
  ): Promise<SeededApiKey> {
    const generated = generateApiKeySecret();
    const hash = await hashApiKeySecret(env, generated.apiKey);
    insertKey.run(
      id,
      teamId,
      name,
      generated.prefix,
      hash,
      JSON.stringify(scopes),
      JSON.stringify(siteIds),
      ownerUserId,
    );
    return {
      id,
      teamId,
      apiKey: generated.apiKey,
      prefix: generated.prefix,
      scopes,
      siteIds,
    };
  }

  const teamAFull = await seedKey(
    "key-a-full",
    "team-a",
    "Team A Full Access",
    "user-a",
    MULTI_TENANT_ALL_SCOPES,
    [],
  );
  const teamARestricted = await seedKey(
    "key-a-restricted",
    "team-a",
    "Team A Restricted",
    "user-a",
    MULTI_TENANT_ALL_SCOPES,
    ["site-a"],
  );
  const teamBFull = await seedKey(
    "key-b-full",
    "team-b",
    "Team B Full Access",
    "user-b",
    MULTI_TENANT_ALL_SCOPES,
    [],
  );

  const ctx = {
    waitUntil: () => {},
    passThroughOnException: () => {},
    props: {},
  } as unknown as ExecutionContext;

  async function request(
    path: string,
    options: MultiTenantRequestOptions = {},
  ): Promise<Response> {
    const normalized = path.startsWith("/api/v1")
      ? path.slice("/api/v1".length) || "/"
      : path.startsWith("/")
        ? path
        : `/${path}`;
    const headers = new Headers(options.headers);
    if (options.apiKey !== undefined && options.apiKey !== null) {
      headers.set("authorization", `Bearer ${options.apiKey}`);
    }
    const init: RequestInit = {
      method: options.method ?? "GET",
      headers,
    };
    if (options.body !== undefined) {
      if (!headers.has("content-type")) {
        headers.set("content-type", "application/json");
      }
      init.body =
        typeof options.body === "string"
          ? options.body
          : JSON.stringify(options.body);
    }
    return v1Routes.request(
      `https://multi-tenant.example.test${normalized}`,
      init,
      env,
      ctx,
    );
  }

  return {
    db,
    env,
    ctx,
    nowMs,
    keys: {
      teamAFull,
      teamARestricted,
      teamBFull,
    },
    request,
    close: () => {
      db.close();
    },
  };
}
