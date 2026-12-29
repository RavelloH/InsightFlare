// @vitest-environment node
import { describe, expect, it } from "vitest";

import { createMigratedDatabase } from "@/../scripts/schema/database";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import { createSiteWithDefaultSettings } from "@/lib/edge/admin/sites/handler";
import {
  generateApiKeySecret,
  hashApiKeySecret,
} from "@/lib/edge/auth/api-key-store";
import type { Env } from "@/lib/edge/types";
import { v1Routes } from "@/lib/hono/routes/v1";

describe("authenticated project management", () => {
  it("enforces Web writes on both Hono resources before project or settings mutations", async () => {
    const db = createMigratedDatabase();
    try {
      db.exec(
        "INSERT INTO users(id,email,username) VALUES('u','qa@example.test','qa'); INSERT INTO teams(id,name,slug,owner_user_id) VALUES('t','Team','team','u'); INSERT INTO sites(id,team_id,name,domain,project_slug) VALUES('s','t','Historic','','stable')",
      );
      const kv = new Map<string, string>();
      const env = {
        DB: createSqliteD1Database(db),
        MAIN_SECRET: "project-e2e-secret",
        SITE_SETTINGS_KV: {
          get: async (k: string) => kv.get(k) ?? null,
          put: async (k: string, v: string) => {
            kv.set(k, v);
          },
        },
      } as unknown as Env;
      const key = generateApiKeySecret();
      const read = generateApiKeySecret();
      const scoped = generateApiKeySecret();
      for (const [id, secret, scopes, ids] of [
        ["write", key, ["site:read", "site:write"], []],
        ["read", read, ["site:read"], []],
        ["scoped", scoped, ["site:write"], ["s"]],
      ] as const) {
        db.prepare(
          "INSERT INTO api_keys(id,team_id,name,key_prefix,key_hash,scopes_json,site_ids_json) VALUES(?,'t','QA',?,?,?,?)",
        ).run(
          id,
          secret.prefix,
          await hashApiKeySecret(env, secret.apiKey),
          JSON.stringify(scopes),
          JSON.stringify(ids),
        );
      }
      const ctx = {
        waitUntil: () => {},
        passThroughOnException: () => {},
        props: {},
      } as unknown as ExecutionContext;
      const call = (
        path: string,
        method: string,
        body?: object,
        secret = key,
        version?: string,
      ) =>
        v1Routes.request(
          "https://qa.example.test/" + path,
          {
            method,
            headers: {
              authorization: "Bearer " + secret.apiKey,
              ...(version ? { "If-Match": version } : {}),
              "content-type": "application/json",
            },
            body: JSON.stringify(body),
          },
          env,
          ctx,
        );
      const valid = { name: "Docs", domain: "docs.test" };
      const sites = () => db.prepare("SELECT * FROM sites ORDER BY id").all();
      const before = sites();
      for (const path of ["sites", "projects"]) {
        for (const denied of [read, scoped])
          expect((await call(path, "POST", valid, denied)).status).toBe(403);
        expect(
          (await call(path, "POST", { name: "Missing domain" })).status,
        ).toBe(400);
        for (const invalid of [
          { type: "app" },
          { type: "server" },
          { type: "other" },
          { type: null },
          { projectType: "app" },
          { domain: null },
          { domain: "" },
          { domain: "   " },
          { domain: "bad_host" },
          { domain: "..." },
        ]) {
          expect(
            (await call(path, "POST", { ...valid, ...invalid })).status,
          ).toBe(400);
          expect(
            (await call(path + "/s", "PATCH", { ...valid, ...invalid })).status,
          ).toBe(400);
        }
        expect(
          (await call(path + "/s", "PATCH", { ...valid, type: "web" })).status,
        ).toBe(400);
      }
      for (const invalid of [
        { projectType: "app" },
        { project_type: "app" },
        { type: "server" },
        { domain: "" },
      ]) {
        await expect(
          createSiteWithDefaultSettings(env, {
            ...valid,
            teamId: "t",
            publicEnabled: false,
            publicSlug: null,
            ...invalid,
          }),
        ).rejects.toThrow("invalid_input");
      }
      expect(sites()).toEqual(before);
      expect(kv.size).toBe(0);
      expect(
        db.prepare("SELECT * FROM mcp_resource_create_receipts").all(),
      ).toEqual([]);
      expect(await (await call("projects/s", "GET")).json()).toMatchObject({
        data: { id: "s", type: "web", domain: null, slug: "stable" },
      });
      expect(
        await (await call("sites/s", "PATCH", { domain: "fixed.test" })).json(),
      ).toMatchObject({ data: { domain: "fixed.test" } });
      expect(
        await (await call("projects/s", "PATCH", { name: "Repaired" })).json(),
      ).toMatchObject({
        data: { type: "web", domain: "fixed.test", slug: "stable" },
      });
      for (const path of ["sites", "projects"]) {
        for (const fields of [{}, { type: "web" }]) {
          const response = await call(path, "POST", { ...valid, ...fields });
          expect(response.status).toBe(201);
          expect(await response.json()).toMatchObject({
            data: {
              ...valid,
              ...(path === "projects"
                ? { type: "web", slug: expect.any(String) }
                : {}),
            },
          });
          // Only new sites start without the code for beforeSend.
          expect(JSON.parse([...kv.values()].at(-1)!)).toMatchObject({
            beforeSendEnabled: false,
          });
        }
      }
      const shared = {
        ...valid,
        publicEnabled: true,
        publicSlug: "published-docs",
      };
      expect((await call("projects", "POST", shared)).status).toBe(201);
      const beforeConflicts = sites();
      const beforeConflictSettings = [...kv];
      for (const path of ["sites", "projects"]) {
        expect((await call(path, "POST", shared)).status).toBe(409);
        expect(
          (
            await call(path + "/s", "PATCH", {
              publicEnabled: true,
              publicSlug: shared.publicSlug,
            })
          ).status,
        ).toBe(409);
      }
      expect((await call("projects/s", "PATCH", { slug: "---" })).status).toBe(
        400,
      );
      expect(
        (await call("projects/s", "PATCH", { slug: "Settings" })).status,
      ).toBe(400);
      expect(sites()).toEqual(beforeConflicts);
      expect([...kv]).toEqual(beforeConflictSettings);
      const current = (await call("projects/s", "GET")).headers.get("etag");
      if (!current) throw Error("missing_project_version");
      expect(
        (await call("projects/s", "PATCH", { slug: "docs" }, key, current))
          .status,
      ).toBe(409);
      const edited = await call(
        "projects/s",
        "PATCH",
        { slug: "new-slug" },
        key,
        current,
      );
      expect(edited.status).toBe(200);
      const next = edited.headers.get("etag");
      expect(next).toBeTruthy();
      expect(next).not.toBe(current);
      const editedSites = sites();
      const editedKv = [...kv];
      expect(
        (
          await call(
            "projects/s",
            "PATCH",
            { slug: "stale-slug", domain: "stale.test" },
            key,
            current,
          )
        ).status,
      ).toBe(412);
      expect(
        (await call("projects/s", "PATCH", { slug: "bad" }, key, "malformed"))
          .status,
      ).toBe(400);
      expect(sites()).toEqual(editedSites);
      expect([...kv]).toEqual(editedKv);
      const reserved = await call("projects", "POST", {
        name: "Settings",
        domain: "settings.test",
      });
      expect(reserved.status).toBe(201);
      expect(await reserved.json()).toMatchObject({
        data: { slug: "settings-project", type: "web" },
      });
      expect(sites()).toHaveLength(7);
      expect(
        db
          .prepare(
            "SELECT COUNT(DISTINCT project_slug) AS paths FROM sites WHERE project_type='web'",
          )
          .get(),
      ).toEqual({ paths: 7 });
    } finally {
      db.close();
    }
  });
});
