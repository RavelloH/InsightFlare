import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createSqliteD1Database,
  type SqliteD1Trace,
} from "@/lib/db/__tests__/sqlite-d1";
import { PUBLIC_QUERY_CACHE_OPTIONS } from "@/lib/edge/analytics/composition/dashboard-cache";
import { siteQueryContext } from "@/lib/edge/analytics/contract";
import { handleOverviewGeoPointsContract } from "@/lib/edge/analytics/interfaces/dashboard/protocol/overview-extras";
import { executePublicQuery } from "@/lib/edge/analytics/interfaces/dashboard/public";
import { buildVisitCardsSql } from "@/lib/edge/analytics/providers/d1/internal/visit-cards";
import type { Env } from "@/lib/edge/types";
import { publicQueryRoutes } from "@/lib/hono/routes/public/query";
import type { AppEnv } from "@/lib/hono/types";

const START_MS = Date.UTC(2026, 6, 1, 0, 0, 0);
const END_MS = START_MS + 3_600_000;

function createSeededFixture() {
  const db = new DatabaseSync(":memory:");
  const trace: SqliteD1Trace = { preparedSql: [], bindings: [] };
  db.exec(readFileSync("docs/schema.sql", "utf8"));
  db.exec(`
    INSERT INTO users(id, email, username, system_role)
    VALUES ('u1', 'owner@example.test', 'owner', 'user');
    INSERT INTO teams(id, name, slug, owner_user_id)
    VALUES ('t1', 'Team One', 'team-one', 'u1');
    INSERT INTO sites(id, team_id, name, domain, public_enabled, public_slug)
    VALUES ('site-pub', 't1', 'Public Site', 'public.example', 1, 'public-demo');
    INSERT INTO site_identities(site_pk, site_id)
    VALUES (1, 'site-pub');
  `);

  const insertVisit = db.prepare(`
    INSERT INTO visits(
      site_pk, site_id, visit_id, session_id, visitor_id,
      user_id, user_name, pathname, query_string, hash_fragment,
      referrer_host, referrer_url, browser, os, os_version, device_type,
      country, continent, region, region_code, city, as_organization, timezone,
      latitude, longitude, started_at, duration_ms, status, last_activity_at, hostname
    ) VALUES (
      1, 'site-pub', ?1, ?2, ?3,
      ?4, ?5, ?6, ?7, ?8,
      ?9, ?10, ?11, ?12, ?13, ?14,
      ?15, ?16, ?17, ?18, ?19, ?20, ?21,
      ?22, ?23, ?24, 1500, 'complete', ?24, 'public.example'
    )
  `);

  insertVisit.run(
    "v-us-1",
    "s-us-1",
    "vis-us-1",
    "usr_secret_alice",
    "Alice Secret",
    "/pricing",
    "?token=secret-1",
    "#private-section",
    "news.example",
    "https://news.example/private-article?ref=1",
    "Chrome",
    "macOS",
    "15.0",
    "desktop",
    "US",
    "NA",
    "California",
    "CA",
    "San Francisco",
    "Acme Fiber ISP",
    "America/Los_Angeles",
    37.7749,
    -122.4194,
    START_MS + 60_000,
  );
  insertVisit.run(
    "v-us-2",
    "s-us-2",
    "vis-us-2",
    "usr_secret_bob",
    "Bob Secret",
    "/docs",
    "?token=secret-2",
    "#internal",
    "search.example",
    "https://search.example/q?k=secret",
    "Chrome",
    "Windows",
    "11",
    "desktop",
    "US",
    "NA",
    "New York",
    "NY",
    "New York City",
    "Metro Broadband",
    "America/New_York",
    40.7128,
    -74.006,
    START_MS + 120_000,
  );
  insertVisit.run(
    "v-de-1",
    "s-de-1",
    "vis-de-1",
    "usr_secret_clara",
    "Clara Secret",
    "/pricing",
    "?secret=3",
    "#hash-3",
    "news.example",
    "https://news.example/de-secret",
    "Firefox",
    "Linux",
    "6.8",
    "mobile",
    "DE",
    "EU",
    "Berlin",
    "BE",
    "Berlin",
    "Deutsche Telecom",
    "Europe/Berlin",
    52.52,
    13.405,
    START_MS + 180_000,
  );

  const env = {
    DB: createSqliteD1Database(db, trace),
    MAIN_SECRET: "public-geo-privacy-test-secret",
  } as unknown as Env;

  return { db, trace, env };
}

function windowParams(extra = "") {
  return `from=${START_MS}&to=${END_MS}&timeZone=UTC${extra ? `&${extra}` : ""}`;
}

describe("public share geo privacy and map projection (SQLite D1-backed)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("returns real data for allowed public geo/client queries and denies region, city, organization, and private cross-breakdown dimensions", async () => {
    const { db, env } = createSeededFixture();
    try {
      const app = new Hono<AppEnv>();
      app.route("/api/public/share", publicQueryRoutes);
      const execCtx = {
        passThroughOnException: vi.fn(),
        waitUntil: vi.fn(),
      } as unknown as ExecutionContext;

      const fetchPublic = (subpath: string, extra = "") =>
        app.fetch(
          new Request(
            `https://app.test/api/public/share/public-demo/${subpath}?${windowParams(extra)}`,
          ),
          env as never,
          execCtx,
        );

      const countryRes = await fetchPublic("overview-geo-country");
      expect(countryRes.status).toBe(200);
      const countryPayload = (await countryRes.json()) as {
        ok: boolean;
        data: {
          items: Array<{
            value: string;
            views: number;
            sessions: number;
            visitors: number;
          }>;
        };
      };
      expect(countryPayload.ok).toBe(true);
      expect(countryPayload.data.items).toEqual([
        expect.objectContaining({
          value: "US",
          views: 2,
          sessions: 2,
          visitors: 2,
        }),
        expect.objectContaining({
          value: "DE",
          views: 1,
          sessions: 1,
          visitors: 1,
        }),
      ]);

      const continentRes = await fetchPublic("overview-geo-continent");
      expect(continentRes.status).toBe(200);
      const continentPayload = (await continentRes.json()) as {
        ok: boolean;
        data: { items: Array<{ value: string; views: number }> };
      };
      expect(continentPayload.data.items).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ value: "NA", views: 2 }),
          expect.objectContaining({ value: "EU", views: 1 }),
        ]),
      );

      const timezoneRes = await fetchPublic("overview-geo-timezone");
      expect(timezoneRes.status).toBe(200);
      const timezonePayload = (await timezoneRes.json()) as {
        ok: boolean;
        data: { items: Array<{ value: string; views: number }> };
      };
      expect(timezonePayload.data.items).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ value: "America/Los_Angeles", views: 1 }),
          expect.objectContaining({ value: "Europe/Berlin", views: 1 }),
        ]),
      );

      const crossRes = await fetchPublic(
        "client-cross-breakdown",
        "primaryDimension=deviceType&secondaryDimension=browser",
      );
      expect(crossRes.status).toBe(200);
      const crossText = await crossRes.text();
      expect(crossText).toContain("Chrome");
      expect(crossText).toContain("Firefox");

      for (const deniedPath of [
        "overview-geo-region",
        "overview-geo-city",
        "overview-geo-organization",
      ]) {
        const res = await fetchPublic(deniedPath);
        expect(res.status, deniedPath).toBe(404);
      }

      for (const deniedDimension of [
        "user.id",
        "user.name",
        "geo.region",
        "geo.city",
        "geo.organization",
        "page.query",
        "page.hash",
        "referrer.url",
      ]) {
        const res = await fetchPublic(
          "client-cross-breakdown",
          `primaryDimension=${encodeURIComponent(deniedDimension)}&secondaryDimension=browser`,
        );
        expect(res.status, deniedDimension).toBe(404);
      }
    } finally {
      db.close();
    }
  });

  it("projects overview-geo-points to country-level counts only on public shares while preserving private map detail", async () => {
    const { db, trace, env } = createSeededFixture();
    try {
      trace.preparedSql.length = 0;

      // 1. Unfiltered public overview-geo-points
      const publicUnfilteredRes = await executePublicQuery({
        env,
        siteId: "site-pub",
        pathname: "overview-geo-points",
        url: new URL(
          `https://app.test/api/public/share/public-demo/overview-geo-points?${windowParams()}`,
        ),
      });
      expect(publicUnfilteredRes.status).toBe(200);
      const publicUnfilteredText = await publicUnfilteredRes.text();
      const publicUnfiltered = JSON.parse(publicUnfilteredText) as {
        ok: boolean;
        data: unknown[];
        countryCounts: Array<{
          country: string;
          views: number;
          sessions: number;
          visitors: number;
        }>;
        regionCounts: unknown[];
        cityCounts: unknown[];
      };
      expect(publicUnfiltered).toEqual({
        ok: true,
        data: [],
        countryCounts: [
          { country: "US", views: 2, sessions: 2, visitors: 2 },
          { country: "DE", views: 1, sessions: 1, visitors: 1 },
        ],
        regionCounts: [],
        cityCounts: [],
      });
      for (const forbidden of [
        "California",
        "San Francisco",
        "New York",
        "Berlin",
        "Acme Fiber",
        "37.77",
        "52.52",
      ]) {
        expect(publicUnfilteredText).not.toContain(forbidden);
      }
      expect(
        trace.preparedSql.some((sql) =>
          /\b(ROUND\(latitude|point_rollup|geo_points)\b/i.test(sql),
        ),
      ).toBe(false);

      // 2. Country-filtered public overview-geo-points (must NOT leak regionCounts or points)
      trace.preparedSql.length = 0;
      const publicCountryRes = await executePublicQuery({
        env,
        siteId: "site-pub",
        pathname: "overview-geo-points",
        url: new URL(
          `https://app.test/api/public/share/public-demo/overview-geo-points?${windowParams("applyGeoFilter=1&filter[geo.country]=US")}`,
        ),
      });
      expect(publicCountryRes.status).toBe(200);
      const publicCountryText = await publicCountryRes.text();
      const publicCountry = JSON.parse(publicCountryText) as {
        ok: boolean;
        data: unknown[];
        countryCounts: Array<{ country: string; views: number }>;
        regionCounts: unknown[];
        cityCounts: unknown[];
      };
      expect(publicCountry).toEqual({
        ok: true,
        data: [],
        countryCounts: [{ country: "US", views: 2, sessions: 2, visitors: 2 }],
        regionCounts: [],
        cityCounts: [],
      });
      expect(publicCountryText).not.toContain("California");
      expect(publicCountryText).not.toContain("San Francisco");

      // 3. Visit-cards batch SQL with includePoints: false omits coordinates, region, and city
      const cardPlan = buildVisitCardsSql(
        {
          ctes: "visit_source AS (SELECT * FROM visits)",
          relation: "visit_source",
          bindings: [],
          filtered: false,
        },
        [
          {
            kind: "table",
            table: {
              selectExpr: "country",
              primary: "views",
              secondary: "sessions",
              sortDirection: "desc",
              pageBindings: [],
              includeTotalViews: false,
              page: (rollup) => `SELECT * FROM ${rollup}`,
            },
          },
          {
            kind: "table",
            table: {
              selectExpr: "browser",
              primary: "views",
              secondary: "sessions",
              sortDirection: "desc",
              pageBindings: [],
              includeTotalViews: false,
              page: (rollup) => `SELECT * FROM ${rollup}`,
            },
          },
          {
            kind: "table",
            table: {
              selectExpr: "device_type",
              primary: "views",
              secondary: "sessions",
              sortDirection: "desc",
              pageBindings: [],
              includeTotalViews: false,
              page: (rollup) => `SELECT * FROM ${rollup}`,
            },
          },
          { kind: "map", pointLimit: 5000, includePoints: false },
        ],
      );
      expect(cardPlan).not.toBeNull();
      expect(cardPlan!.sql).not.toMatch(/\bROUND\(latitude\b|\bmap_points_/i);
      expect(cardPlan!.sql).not.toContain("region_code");

      // 4. Authorized private overview-geo-points preserves coordinates, regionCounts, and cityCounts
      const privateUnfilteredRes = await handleOverviewGeoPointsContract(
        env,
        "site-pub",
        new URL(
          `https://app.test/api/private/overview-geo-points?${windowParams()}`,
        ),
        undefined,
        siteQueryContext("site-pub", "private-dashboard"),
      );
      expect(privateUnfilteredRes.status).toBe(200);
      const privateUnfiltered = (await privateUnfilteredRes.json()) as {
        ok: boolean;
        data: Array<{
          latitude: number;
          longitude: number;
          country: string;
          region: string;
          regionCode: string;
          city: string;
        }>;
        countryCounts: Array<{ country: string; views: number }>;
      };
      expect(privateUnfiltered.data).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            country: "US",
            region: "California",
            regionCode: "CA",
            city: "San Francisco",
            latitude: 37.775,
            longitude: -122.419,
          }),
          expect.objectContaining({
            country: "DE",
            region: "Berlin",
            regionCode: "BE",
            city: "Berlin",
            latitude: 52.52,
            longitude: 13.405,
          }),
        ]),
      );

      const privateCountryRes = await handleOverviewGeoPointsContract(
        env,
        "site-pub",
        new URL(
          `https://app.test/api/private/overview-geo-points?${windowParams("applyGeoFilter=1&filter[geo.country]=US")}`,
        ),
        undefined,
        siteQueryContext("site-pub", "private-dashboard"),
      );
      expect(privateCountryRes.status).toBe(200);
      const privateCountry = (await privateCountryRes.json()) as {
        regionCounts: Array<{ label: string; views: number }>;
        data: Array<{ country: string }>;
      };
      expect(privateCountry.data.length).toBeGreaterThan(0);
      expect(privateCountry.regionCounts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ label: "California", views: 1 }),
          expect.objectContaining({ label: "New York", views: 1 }),
        ]),
      );

      const privateRegionRes = await handleOverviewGeoPointsContract(
        env,
        "site-pub",
        new URL(
          `https://app.test/api/private/overview-geo-points?${windowParams("applyGeoFilter=1&filter[geo.country]=US&filter[geo.region]=California")}`,
        ),
        undefined,
        siteQueryContext("site-pub", "private-dashboard"),
      );
      expect(privateRegionRes.status).toBe(200);
      const privateRegion = (await privateRegionRes.json()) as {
        cityCounts: Array<{ label: string; views: number }>;
      };
      expect(privateRegion.cityCounts).toEqual([
        expect.objectContaining({ label: "San Francisco", views: 1 }),
      ]);
    } finally {
      db.close();
    }
  });

  it("misses seeded pre-change public cache responses for geo-points, removed geo routes, and disallowed cross-breakdown dimensions", async () => {
    const { db, env } = createSeededFixture();
    try {
      const buckets = new Map<string, Map<string, Response>>();
      const getBucket = (name: string) => {
        let bucket = buckets.get(name);
        if (!bucket) {
          bucket = new Map();
          buckets.set(name, bucket);
        }
        return bucket;
      };
      vi.stubGlobal("caches", {
        open: vi.fn(async (name: string) => {
          const bucket = getBucket(name);
          return {
            match: async (request: Request) => bucket.get(request.url)?.clone(),
            put: async (request: Request, response: Response) => {
              bucket.set(request.url, response.clone());
            },
          };
        }),
      });

      const baseQuery = `from=${START_MS}&timeZone=UTC&to=${END_MS}`;
      const preChangeKey = (route: string, query = baseQuery) =>
        `https://analytics-cache.insightflare.internal/analytics/v2-analytics-filter-v5/public/site-pub/shared/${route}?${query}`;

      const preChangeGeoPoints = Response.json({
        ok: true,
        data: [
          {
            country: "US",
            region: "California",
            regionCode: "CA",
            city: "San Francisco",
            latitude: 37.775,
            longitude: -122.419,
            views: 2,
          },
        ],
        countryCounts: [{ country: "US", views: 2, sessions: 2, visitors: 2 }],
        regionCounts: [{ label: "California", views: 2 }],
        cityCounts: [{ label: "San Francisco", views: 2 }],
      });
      const preChangeRegion = Response.json({
        ok: true,
        data: { items: [{ value: "California", views: 2 }] },
      });
      const preChangeCity = Response.json({
        ok: true,
        data: { items: [{ value: "San Francisco", views: 2 }] },
      });
      const preChangeOrg = Response.json({
        ok: true,
        data: { items: [{ value: "Acme Fiber ISP", views: 2 }] },
      });
      const preChangeCross = Response.json({
        ok: true,
        data: {
          rows: [
            { primary: "usr_secret_alice", secondary: "Chrome", views: 1 },
          ],
        },
      });
      const crossQuery = `from=${START_MS}&primaryDimension=user.id&secondaryDimension=browser&timeZone=UTC&to=${END_MS}`;

      // Seed both the pre-change cache bucket ("insightflare-public-query") and
      // the pre-change schema key inside the rotated bucket to prove isolation.
      for (const bucketName of [
        "insightflare-public-query",
        PUBLIC_QUERY_CACHE_OPTIONS.cacheName,
      ]) {
        const bucket = getBucket(bucketName);
        bucket.set(
          preChangeKey("overview-geo-points"),
          preChangeGeoPoints.clone(),
        );
        bucket.set(
          preChangeKey("overview-geo-region"),
          preChangeRegion.clone(),
        );
        bucket.set(preChangeKey("overview-geo-city"), preChangeCity.clone());
        bucket.set(
          preChangeKey("overview-geo-organization"),
          preChangeOrg.clone(),
        );
        bucket.set(
          preChangeKey("client-cross-breakdown", crossQuery),
          preChangeCross.clone(),
        );
      }

      const app = new Hono<AppEnv>();
      app.route("/api/public/share", publicQueryRoutes);
      const pendingWrites: Promise<unknown>[] = [];
      const execCtx = {
        passThroughOnException: vi.fn(),
        waitUntil: vi.fn((promise: Promise<unknown>) => {
          pendingWrites.push(promise);
        }),
      } as unknown as ExecutionContext;

      const fetchPublic = (subpath: string, extra = "") =>
        app.fetch(
          new Request(
            `https://app.test/api/public/share/public-demo/${subpath}?${windowParams(extra)}`,
          ),
          env as never,
          execCtx,
        );

      // 1. overview-geo-points misses pre-change cache and returns fresh country-only data
      const geoPointsMiss = await fetchPublic("overview-geo-points");
      expect(geoPointsMiss.status).toBe(200);
      expect(geoPointsMiss.headers.get("x-edge-cache")).toBe("MISS");
      expect(geoPointsMiss.headers.get("x-insightflare-cache-version")).toBe(
        "v2-analytics-filter-v5-public-v2",
      );
      const geoPointsText = await geoPointsMiss.text();
      expect(JSON.parse(geoPointsText)).toEqual({
        ok: true,
        data: [],
        countryCounts: [
          { country: "US", views: 2, sessions: 2, visitors: 2 },
          { country: "DE", views: 1, sessions: 1, visitors: 1 },
        ],
        regionCounts: [],
        cityCounts: [],
        requestId: expect.any(String),
        timestamp: expect.any(String),
      });
      for (const forbidden of [
        "California",
        "San Francisco",
        "37.775",
        "-122.419",
      ]) {
        expect(geoPointsText).not.toContain(forbidden);
      }
      await Promise.all(pendingWrites);

      // Subsequent request hits the rotated public cache and remains country-only
      const geoPointsHit = await fetchPublic("overview-geo-points");
      expect(geoPointsHit.status).toBe(200);
      expect(geoPointsHit.headers.get("x-edge-cache")).toBe("HIT");
      expect(await geoPointsHit.json()).toEqual({
        ok: true,
        data: [],
        countryCounts: [
          { country: "US", views: 2, sessions: 2, visitors: 2 },
          { country: "DE", views: 1, sessions: 1, visitors: 1 },
        ],
        regionCounts: [],
        cityCounts: [],
        requestId: expect.any(String),
        timestamp: expect.any(String),
      });

      // 2. Removed public geo routes return 404 instead of stale cached 200 responses
      for (const [deniedPath, forbidden] of [
        ["overview-geo-region", "California"],
        ["overview-geo-city", "San Francisco"],
        ["overview-geo-organization", "Acme Fiber ISP"],
      ] as const) {
        const res = await fetchPublic(deniedPath);
        expect(res.status, deniedPath).toBe(404);
        expect(await res.text()).not.toContain(forbidden);
      }

      // 3. Disallowed cross-breakdown dimension returns 404 instead of stale cached 200
      const deniedCross = await fetchPublic(
        "client-cross-breakdown",
        "primaryDimension=user.id&secondaryDimension=browser",
      );
      expect(deniedCross.status).toBe(404);
      expect(await deniedCross.text()).not.toContain("usr_secret_alice");

      // 4. Private analytics dimensions remain intact
      const privateRes = await handleOverviewGeoPointsContract(
        env,
        "site-pub",
        new URL(
          `https://app.test/api/private/overview-geo-points?${windowParams()}`,
        ),
        undefined,
        siteQueryContext("site-pub", "private-dashboard"),
      );
      expect(privateRes.status).toBe(200);
      const privatePayload = (await privateRes.json()) as {
        data: Array<{ city: string; region: string }>;
      };
      expect(privatePayload.data).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            region: "California",
            city: "San Francisco",
          }),
        ]),
      );
    } finally {
      db.close();
    }
  });
});
