import { describe, expect, it } from "vitest";

import { apiV1CustomAnalysisRoutes } from "@/lib/api-v1/application/custom-analysis-routes";
import { handleApiV1CustomAnalysis } from "@/lib/api-v1/resources/custom-analyses-handler";
import {
  openPresetDatabase,
  REPORT,
} from "@/lib/custom-dashboards/presets/__tests__/real-data";
import type { ApiKeyPrincipal } from "@/lib/edge/auth/api-key-auth";
import type { Env } from "@/lib/edge/types";
import { toolsFor } from "@/lib/mcp/analytics";

const baseKey: ApiKeyPrincipal = {
  keyId: "key-a",
  teamId: "team-a",
  prefix: "test",
  siteIds: ["site-a"],
  scopes: ["analysis:read", "analysis:write", "analytics:read"],
};
const eventRecipe = {
  kind: "preset",
  preset: "event-overview",
  eventKeys: ["custom:signup"],
};
const timeRange = {
  kind: "absolute",
  from: new Date(REPORT.from).toISOString(),
  to: new Date(REPORT.to).toISOString(),
  timeZone: "UTC",
} as const;

function api(env: Env) {
  return async (
    action: (typeof apiV1CustomAnalysisRoutes)[number]["action"],
    options: {
      site?: string;
      id?: string;
      key?: ApiKeyPrincipal;
      body?: unknown;
      etag?: string;
      receipt?: string;
    } = {},
  ) => {
    const route = apiV1CustomAnalysisRoutes.find(
      (entry) => entry.action === action,
    )!;
    const headers = new Headers({ accept: "application/json" });
    if (options.body !== undefined)
      headers.set("content-type", "application/json");
    if (options.etag) headers.set("if-match", options.etag);
    if (options.receipt) headers.set("idempotency-key", options.receipt);
    const path = route.path
      .replace("{projectId}", options.site ?? "site-a")
      .replace("{analysisId}", options.id ?? "");
    const request = new Request(`https://app.test${path}`, {
      method: route.method,
      headers,
      ...(options.body !== undefined
        ? { body: JSON.stringify(options.body) }
        : {}),
    });
    const response = await handleApiV1CustomAnalysis(
      request,
      env,
      options.key ?? baseKey,
      route,
      options.site ?? "site-a",
      options.id,
    );
    return {
      response,
      envelope: (await response.json()) as {
        data?: Record<string, unknown>;
        error?: { code: string };
      },
    };
  };
}

describe("custom analysis API v1", () => {
  it("prepares and previews without writes, reads the same dataset after saving, and enforces versions and site permissions", async () => {
    const { db, env } = openPresetDatabase();
    const call = api(env);
    try {
      const prepared = await call("prepare", { body: eventRecipe });
      expect(prepared.response.status).toBe(200);
      const config = prepared.envelope.data?.config;
      const dataQuery = { cardIds: ["activity-1"], timeRange };
      const preview = await call("preview", { body: { ...dataQuery, config } });
      expect(preview.response.status).toBe(200);
      expect(preview.envelope.data?.cards).toMatchObject([
        { cardId: "activity-1", data: { status: "complete" } },
      ]);
      const conversion = await call("prepare", {
        body: {
          kind: "preset",
          preset: "business-conversion",
          eventKeys: [],
          values: { goal: "goal-1", funnel: "funnel-1" },
        },
      });
      const conversionPreview = await call("preview", {
        body: {
          cardIds: ["goal-rate-1", "conversion-funnel-2"],
          timeRange,
          config: conversion.envelope.data?.config,
        },
      });
      expect(conversionPreview.envelope.data?.cards).toMatchObject([
        { cardId: "goal-rate-1", data: { status: "complete" } },
        { cardId: "conversion-funnel-2", data: { status: "complete" } },
      ]);
      expect(
        db
          .prepare(
            "SELECT COUNT(*) AS count FROM analysis_definitions WHERE kind = 'custom_analysis'",
          )
          .get()?.count,
      ).toBe(0);
      const body = { name: "Signups", config };
      const first = await call("create", {
        body,
        receipt: "stable-resource-key",
      });
      const replay = await call("create", {
        body,
        receipt: "stable-resource-key",
      });
      expect(first.response.status).toBe(201);
      expect(replay.envelope.data).toEqual(first.envelope.data);
      const id = String(first.envelope.data?.id);
      const etag = first.response.headers.get("etag")!;
      const saved = await call("data", { id, body: dataQuery });
      const withoutCaptureTime = (value: unknown) =>
        JSON.stringify(value, (key, child) =>
          key === "capturedAtMs" ? undefined : child,
        );
      expect(withoutCaptureTime(saved.envelope.data)).toEqual(
        withoutCaptureTime(preview.envelope.data),
      );
      const restricted = {
        ...baseKey,
        scopes: ["analysis:read"],
      } satisfies ApiKeyPrincipal;
      expect(
        (await call("read", { id, key: restricted })).envelope.data?.canEdit,
      ).toBe(false);
      expect(
        (await call("data", { id, body: dataQuery, key: restricted })).response
          .status,
      ).toBe(403);
      expect(
        (
          await call("update", {
            id,
            body: { name: "Forbidden" },
            etag,
            key: restricted,
          })
        ).response.status,
      ).toBe(403);
      expect((await call("read", { id, site: "site-b" })).response.status).toBe(
        404,
      );
      const otherSiteKey = { ...baseKey, siteIds: ["site-b"] };
      expect(
        (await call("read", { id, site: "site-b", key: otherSiteKey })).response
          .status,
      ).toBe(404);
      expect(
        (await call("read", { id, key: { ...baseKey, status: "revoked" } }))
          .response.status,
      ).toBe(404);
      expect(
        (await call("update", { id, body: { name: "New name" } })).response
          .status,
      ).toBe(412);
      const changed = await call("update", {
        id,
        etag,
        body: { name: "New name" },
      });
      expect(changed.response.status).toBe(200);
      expect(
        (await call("update", { id, etag, body: { name: "Old token" } }))
          .response.status,
      ).toBe(412);
      expect(
        (await call("create", { body, receipt: "stable-resource-key" }))
          .response.status,
      ).toBe(409);
      const copy = await call("copy", {
        id,
        etag: changed.response.headers.get("etag")!,
        body: { name: "Signups copy" },
      });
      expect(copy.response.status).toBe(201);
      expect(copy.envelope.data?.id).not.toBe(id);
      expect(copy.envelope.data?.config).toEqual(config);
      expect(
        (
          await call("archive", {
            id,
            etag: changed.response.headers.get("etag")!,
          })
        ).response.status,
      ).toBe(200);
      expect((await call("read", { id })).response.status).toBe(404);
      expect((await call("list")).envelope.data?.items).toMatchObject([
        { id: copy.envelope.data?.id },
      ]);
    } finally {
      db.close();
    }
  });

  it("makes the active quota atomic and acknowledges a previous idempotent creation even when full", async () => {
    const { db, env } = openPresetDatabase();
    const call = api(env);
    try {
      const config = {
        version: 2,
        defaults: {},
        cards: [],
        layout: { baseColumns: 6, items: [] },
      };
      db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<199)
        INSERT INTO analysis_definitions(id, site_id, kind, name, config_json, config_version)
        SELECT 'seed-' || i, 'site-a', 'custom_analysis', 'Seed', '${JSON.stringify(config)}', 2 FROM n;`);
      const body = { name: "Last analysis", config };
      const outcomes = await Promise.all([
        call("create", { body, receipt: "last-resource-key" }),
        call("create", { body: { ...body, name: "Other analysis" } }),
      ]);
      expect(outcomes.map(({ response }) => response.status).sort()).toEqual([
        201, 429,
      ]);
      const replay = await call("create", {
        body,
        receipt: "last-resource-key",
      });
      if (outcomes[0]?.response.status === 201)
        expect(replay.envelope.data).toEqual(outcomes[0]?.envelope.data);
      else expect(replay.envelope.error?.code).toBe("resource_limit");
      expect(
        db
          .prepare(
            "SELECT COUNT(*) AS count FROM analysis_definitions WHERE kind = 'custom_analysis' AND site_id = 'site-a'",
          )
          .get()?.count,
      ).toBe(200);
    } finally {
      db.close();
    }
  });
});

describe("custom analysis MCP resources", () => {
  it("uses the existing project resource tools for preparation, update and authorized card access", async () => {
    const { db, env } = openPresetDatabase();
    const subject = { type: "site", id: "site-a" } as const;
    const principal = {
      kind: "oauth",
      teamId: "team-a",
      userId: "owner",
      grantId: "grant-a",
      siteIds: ["site-a"],
      scopes: baseKey.scopes,
    } as const;
    const send = toolsFor(env, principal, new AbortController().signal);
    try {
      expect(
        await send("discover", {
          type: "resource",
          resourceType: "analysis_preset",
          subject,
        }),
      ).toMatchObject({
        items: expect.arrayContaining([
          expect.objectContaining({ id: "event-overview" }),
        ]),
      });
      const input = {
        type: "custom_analysis",
        subject,
        action: "create",
        data: { name: "Signup analysis", prepare: eventRecipe },
      };
      const draft = await send("save_resource", input);
      expect(draft).toMatchObject({ executed: false, config: { version: 2 } });
      expect(
        db
          .prepare(
            "SELECT COUNT(*) AS count FROM analysis_definitions WHERE kind = 'custom_analysis'",
          )
          .get()?.count,
      ).toBe(0);
      const saved = (await send("save_resource", {
        ...input,
        dryRun: false,
        idempotencyKey: "mcp-resource-key",
      })) as { data: { id: string; version: string } };
      const { id, version } = saved.data;
      expect(
        await send("get_resource", {
          type: "custom_analysis",
          subject,
          id,
          view: "data",
          cardId: "activity-1",
          timeRange,
        }),
      ).toMatchObject({
        data: {
          cards: [
            {
              cardId: "activity-1",
              data: { datasetEncoding: "typed-dataset-refs-v1", status: "ok" },
            },
          ],
        },
      });
      await expect(
        send("get_resource", {
          type: "custom_analysis",
          subject: { type: "site", id: "site-b" },
          id,
        }),
      ).rejects.toThrow("unavailable");
      expect(
        await send("delete_resource", { type: "custom_analysis", subject, id }),
      ).toMatchObject({ executed: false, version });
      expect(
        await send("delete_resource", {
          type: "custom_analysis",
          subject,
          id,
          confirmId: id,
          expectedVersion: version,
        }),
      ).toMatchObject({ executed: true, data: { id } });
    } finally {
      db.close();
    }
  });
});
