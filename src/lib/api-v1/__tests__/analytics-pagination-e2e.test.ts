// @vitest-environment node
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it, vi } from "vitest";

import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import {
  generateApiKeySecret,
  hashApiKeySecret,
} from "@/lib/edge/auth/api-key-store";
import type { Env } from "@/lib/edge/types";
import { v1Routes } from "@/lib/hono/routes/v1";

describe("authenticated analytics pagination across real D1-compatible SQLite", () => {
  it("continues every paged analytics route after a calendar boundary", async () => {
    const db = new DatabaseSync(":memory:");
    const firstClock = Date.parse("2026-12-14T23:59:59Z");
    let now = firstClock;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      db.exec(readFileSync("docs/schema.sql", "utf8"));
      db.exec(`INSERT INTO users(id,email,username) VALUES('u','qa@example.test','qa');
        INSERT INTO teams(id,name,slug,owner_user_id) VALUES('t','Team','team','u');
        INSERT INTO sites(id,team_id,name,domain) VALUES('s','t','Site','example.test'),('s2','t','Other','other.test');
        INSERT INTO site_identities(site_pk,site_id) VALUES(1,'s'),(2,'s2');
        INSERT INTO custom_event_names(id,site_id,name,last_seen_at,site_pk) VALUES(1,'s','signup',${firstClock},1),(2,'s','purchase',${firstClock},1);
        INSERT INTO custom_event_json_paths(id,site_id,path,last_seen_at,site_pk) VALUES(1,'s','/plan',${firstClock},1),(2,'s','/tier',${firstClock},1);`);
      const visit = db.prepare(
        "INSERT INTO visits(visit_id,site_id,visitor_id,session_id,status,started_at,last_activity_at,pathname,hostname,referrer_url,referrer_host,country,perf_lcp_ms,site_pk) VALUES(?,?,?,?, 'complete',?,?,?,?,?,?,?,?,1)",
      );
      const event = db.prepare(
        "INSERT INTO custom_events(event_pk,event_id,site_id,visit_id,event_name_id,occurred_at,received_at,node_count,value_count,site_pk) VALUES(?,?,'s',?,?,?,?,2,2,1)",
      );
      const node = db.prepare(
        "INSERT INTO custom_event_json_nodes(event_pk,node_id,path_id,value_type,depth) VALUES(?,?,?,1,1)",
      );
      const val = db.prepare(
        "INSERT INTO custom_event_json_values(event_pk,node_id,site_id,event_name_id,path_id,occurred_at,value_type,string_value,site_pk) VALUES(?,?,'s',?,?,?,1,?,1)",
      );
      for (let i = 1; i <= 8; i++) {
        const stamp = firstClock - i * 1000;
        visit.run(
          "v" + i,
          "s",
          i <= 5 ? "visitor" : "visitor" + i,
          i <= 3 ? "session" : i <= 5 ? "session2" : "session" + i,
          stamp,
          stamp,
          "/p" + i,
          "example.test",
          "https://ref" + i + ".test/",
          "ref" + i + ".test",
          i % 2 ? "JP" : "US",
          100 + i,
        );
        const name = i <= 6 ? 1 : 2;
        event.run(i, "e" + i, "v" + i, name, stamp, stamp);
        for (const field of [1, 2]) {
          node.run(i, field, field);
          val.run(i, field, name, field, stamp, "value" + i);
        }
      }
      const env = {
        DB: createSqliteD1Database(db),
        MAIN_SECRET: "pagination-e2e-secret",
      } as Env;
      const key = generateApiKeySecret();
      db.prepare(
        "INSERT INTO api_keys(id,team_id,name,key_prefix,key_hash,scopes_json) VALUES('k','t','QA',?,?,?)",
      ).run(
        key.prefix,
        await hashApiKeySecret(env, key.apiKey),
        JSON.stringify(["analytics:read", "analysis:read"]),
      );
      const ctx = {
        waitUntil: () => {},
        passThroughOnException: () => {},
        props: {},
      } as unknown as ExecutionContext;
      const range = { kind: "preset", preset: "last_7_days", timeZone: "UTC" };
      const side = {
        timeRange: { kind: "preset", preset: "today" },
        filter: null,
      };
      const comparison = {
        version: 2,
        timeZone: "UTC",
        current: side,
        reference: { timeRange: { kind: "previous_period" }, filter: null },
      };
      const routes = [
        ["/team/analytics/sites", {}],
        ["/sites/s/analytics/pages", {}],
        ["/sites/s/analytics/referrers", {}],
        ["/sites/s/analytics/filter-values", { field: "geo.country" }],
        ["/sites/s/analytics/events/search", {}],
        ["/sites/s/analytics/visitors/search", {}],
        ["/sites/s/analytics/sessions/search", {}],
        ["/sites/s/analytics/visitors/events", { visitorId: "visitor" }],
        ["/sites/s/analytics/visitors/sessions", { visitorId: "visitor" }],
        ["/sites/s/analytics/sessions/events", { sessionId: "session" }],
        ["/sites/s/analytics/event-types", {}],
        ["/sites/s/analytics/event-types/fields", { eventName: "signup" }],
        [
          "/sites/s/analytics/event-types/field-values",
          { eventName: "signup", fieldPath: "/plan", fieldValueType: "string" },
        ],
        ["/sites/s/analytics/breakdowns/page.path", {}],
        ["/sites/s/analytics/breakdowns/event.name", {}],
        ["/sites/s/analytics/breakdowns/session.entryPath", {}],
        ["/sites/s/analytics/breakdowns/session.exitPath", {}],
        ["/team/analytics/breakdowns/page.path", {}],
        [
          "/sites/s/analytics/performance/breakdowns/page.path",
          { metric: "lcp" },
        ],
        ["/sites/s/analytics/comparison/breakdowns/page.path", comparison],
        ["/team/analytics/comparison/breakdowns/page.path", comparison],
      ] as const;
      const absolute = {
        kind: "absolute",
        from: "2026-12-14T00:00:00Z",
        to: "2026-12-15T00:00:00Z",
        timeZone: "UTC",
      };
      for (const mode of ["preset", "absolute"] as const) {
        for (const [path, extra] of routes) {
          const body = path.includes("/comparison/")
            ? mode === "preset"
              ? extra
              : {
                  ...comparison,
                  current: {
                    timeRange: {
                      kind: "absolute",
                      from: absolute.from,
                      to: absolute.to,
                    },
                    filter: null,
                  },
                }
            : { timeRange: mode === "preset" ? range : absolute, ...extra };
          async function query(limit: number, cursor?: string) {
            const response = await v1Routes.request(
              "https://qa.example.test" + path,
              {
                method: "POST",
                headers: {
                  authorization: "Bearer " + key.apiKey,
                  "content-type": "application/json",
                },
                body: JSON.stringify({
                  ...body,
                  page: { limit, ...(cursor ? { cursor } : {}) },
                }),
              },
              env,
              ctx,
            );
            const result = (await response.json()) as {
              data: {
                items: unknown[];
                pagination: {
                  limit: number;
                  returned: number;
                  hasMore: boolean;
                  nextCursor: string | null;
                };
              };
              meta: Record<string, unknown>;
              error?: unknown;
            };
            expect(
              response.status,
              path + " " + JSON.stringify(result.error),
            ).toBe(200);
            return result;
          }
          now = firstClock;
          const full = await query(path.includes("/comparison/") ? 10 : 100);
          expect(full.data.items.length, path).toBeGreaterThan(1);
          const first = await query(1);
          expect(first.data.pagination, path).toMatchObject({
            limit: 1,
            returned: 1,
            hasMore: true,
          });
          const items = [...first.data.items];
          let cursor = first.data.pagination.nextCursor;
          now = firstClock + 86400000;
          for (let n = 0; cursor && n < 20; n++) {
            const next = await query(2, cursor);
            expect(next.data.pagination.limit, path).toBe(2);
            for (const field of ["timeRange", "current", "reference"])
              expect(next.meta[field], path).toEqual(first.meta[field]);
            items.push(...next.data.items);
            expect(next.data.pagination.nextCursor, path).not.toBe(cursor);
            cursor = next.data.pagination.nextCursor;
          }
          expect(cursor, path).toBeNull();
          expect(items, path).toEqual(full.data.items);
        }
      }
    } finally {
      clock.mockRestore();
      db.close();
    }
  }, 60000);
});
