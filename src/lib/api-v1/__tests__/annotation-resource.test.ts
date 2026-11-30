import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";

import { createMigratedDatabase } from "@/../scripts/schema/database";
import { handlePlannedResourceRoute } from "@/lib/api-v1/resources/handler";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import type { ApiKeyPrincipal } from "@/lib/edge/auth/api-key-auth";
import { resolvePrivateSiteForSession } from "@/lib/edge/auth/site-access";
import type { Env } from "@/lib/edge/types";
import { privateAnnotationRoutes } from "@/lib/hono/routes/private/annotations";
import type { AppEnv } from "@/lib/hono/types";

vi.mock("@/lib/edge/auth/site-access", () => ({
  resolvePrivateSiteForSession: vi.fn(),
}));

describe("annotation resource HTTP API", () => {
  it("enforces scopes, site boundaries, signed range cursors and private management access", async () => {
    const db = createMigratedDatabase();
    try {
      db.exec(`
        INSERT INTO users (id, email) VALUES ('owner', 'owner@example.test');
        INSERT INTO teams (id, name, slug, owner_user_id) VALUES ('t','Team','team','owner');
        INSERT INTO sites (id,team_id,name,domain) VALUES ('a','t','A','a.test'),('b','t','B','b.test');
      `);
      const env = {
        DB: createSqliteD1Database(db),
        MAIN_SECRET: "annotation-test-secret",
      } as unknown as Env;
      const principal: ApiKeyPrincipal = {
        keyId: "key",
        teamId: "t",
        prefix: "test",
        scopes: ["analysis:read", "analysis:write"],
        siteIds: ["a"],
      };
      const call = (
        routeId: Parameters<typeof handlePlannedResourceRoute>[0]["routeId"],
        method = "GET",
        query = "",
        body?: object,
        annotationId?: string,
        siteId = "a",
        actor = principal,
      ) =>
        handlePlannedResourceRoute({
          env,
          principal: actor,
          routeId,
          siteId,
          annotationId,
          request: new Request(
            "https://test.invalid/api/v1/sites/" +
              siteId +
              "/annotations" +
              query,
            {
              method,
              ...(body
                ? {
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify(body),
                  }
                : {}),
            },
          ),
        });
      const forbidden = {
        ...principal,
        scopes: ["analysis:read"] as ApiKeyPrincipal["scopes"],
      };
      expect(
        (
          await call(
            "annotations.create",
            "POST",
            "",
            { title: "Release", occurredAt: 1000 },
            undefined,
            "a",
            forbidden,
          )
        ).status,
      ).toBe(403);
      const created = await call("annotations.create", "POST", "", {
        title: "Release",
        occurredAt: 1000,
      });
      expect(created.status).toBe(201);
      expect((await created.clone().json<{ meta: unknown }>()).meta).toEqual({
        requestId: expect.any(String),
      });
      const { data: first } = await created.json<{ data: { id: string } }>();
      expect(
        (
          await call("annotations.create", "POST", "", {
            title: "Second",
            occurredAt: 1500,
          })
        ).status,
      ).toBe(201);
      expect(
        (await call("annotations.get", "GET", "", undefined, first.id, "b"))
          .status,
      ).toBe(404);
      expect(
        (
          await call("annotations.get", "GET", "", undefined, first.id, "b", {
            ...principal,
            siteIds: [],
          })
        ).status,
      ).toBe(404);
      expect(
        (await call("annotations.list", "GET", "?from=2000&to=1000")).status,
      ).toBe(400);
      expect(
        (await call("annotations.list", "GET", "?from=1000&from=2000")).status,
      ).toBe(400);
      const pageResponse = await call(
        "annotations.list",
        "GET",
        "?from=1000&to=2000&limit=1",
      );
      expect(pageResponse.status).toBe(200);
      const page = await pageResponse.json<{
        data: { items: { id: string }[]; pagination: { nextCursor: string } };
      }>();
      const cursor = encodeURIComponent(page.data.pagination.nextCursor);
      expect(
        (
          await call(
            "annotations.list",
            "GET",
            "?from=0&to=2000&limit=1&cursor=" + cursor,
          )
        ).status,
      ).toBe(400);
      const next = await call(
        "annotations.list",
        "GET",
        "?from=1000&to=2000&limit=1&cursor=" + cursor,
      );
      expect(await next.json()).toMatchObject({
        data: { items: [{ id: first.id }], pagination: { hasMore: false } },
      });

      const app = new Hono<AppEnv>();
      app.use("*", async (c, next) => {
        c.set("session", {
          userId: "owner",
          username: "owner",
          displayName: "Owner",
          systemRole: "user",
          exp: 9999999999,
        });
        await next();
      });
      app.route("/api/private/annotations", privateAnnotationRoutes);
      vi.mocked(resolvePrivateSiteForSession).mockResolvedValue({
        id: "a",
        name: "A",
        domain: "a.test",
        canManage: false,
      });
      const privateUrl = "https://test.invalid/api/private/annotations";
      const privatePatch = () =>
        app.request(
          privateUrl + "/" + first.id + "?siteId=a",
          {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ title: "Updated" }),
          },
          env,
        );
      expect(
        (await app.request(privateUrl + "?siteId=a", {}, env)).status,
      ).toBe(200);
      expect((await privatePatch()).status).toBe(403);
      vi.mocked(resolvePrivateSiteForSession).mockResolvedValue({
        id: "a",
        name: "A",
        domain: "a.test",
        canManage: true,
      });
      expect((await privatePatch()).status).toBe(200);
      for (const query of [
        "?siteId=a&limit=0",
        "?siteId=a&limit=2&limit=3",
        "?siteId=a&unexpected=1",
      ]) {
        expect((await app.request(privateUrl + query, {}, env)).status).toBe(
          400,
        );
      }
      const malformed = await app.request(
        privateUrl + "?siteId=a",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{",
        },
        env,
      );
      expect(malformed.status).toBe(400);
      expect(
        (
          await app.request(
            privateUrl + "?siteId=a",
            { method: "POST", body: "bad" },
            env,
          )
        ).status,
      ).toBe(415);
      const privateCreated = await app.request(
        privateUrl + "?siteId=a",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ title: "Private", occurredAt: 2500 }),
        },
        env,
      );
      expect(privateCreated.status).toBe(201);
      expect(
        db
          .prepare(
            "SELECT created_by_user_id FROM annotations WHERE title='Private'",
          )
          .get(),
      ).toEqual({ created_by_user_id: "owner" });
      expect(
        (await call("annotations.delete", "DELETE", "", undefined, first.id))
          .status,
      ).toBe(204);
      expect(
        (await call("annotations.get", "GET", "", undefined, first.id)).status,
      ).toBe(404);
    } finally {
      db.close();
    }
  });
});
