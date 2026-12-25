// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  createMultiTenantHarness,
  type MultiTenantHarness,
} from "@/lib/api-v1/__tests__/multi-tenant-harness";

const DEFAULT_RANGE = {
  timeRange: { kind: "preset", preset: "last_7_days", timeZone: "UTC" },
};

describe("API v1 multi-tenant isolation over migrated SQLite", () => {
  let harness: MultiTenantHarness;

  beforeAll(async () => {
    harness = await createMultiTenantHarness();
  });

  afterAll(() => {
    harness.close();
  });

  it("rejects anonymous and invalid API keys before touching tenant data", async () => {
    const endpoints: ReadonlyArray<{
      path: string;
      method: string;
      body?: unknown;
    }> = [
      {
        path: "/api/v1/token/check",
        method: "POST",
        body: { checks: [{ scope: "analytics:read", siteId: "site-a" }] },
      },
      {
        path: "/api/v1/sites/site-a/analytics/overview",
        method: "POST",
        body: DEFAULT_RANGE,
      },
      { path: "/api/v1/sites/site-a", method: "GET" },
      {
        path: "/api/v1/team/analytics/overview",
        method: "POST",
        body: DEFAULT_RANGE,
      },
    ];

    for (const endpoint of endpoints) {
      const anonymous = await harness.request(endpoint.path, {
        method: endpoint.method,
        body: endpoint.body,
      });
      expect(anonymous.status).toBe(401);
      await expect(anonymous.json()).resolves.toMatchObject({
        error: { code: "invalid_api_key" },
      });

      const invalid = await harness.request(endpoint.path, {
        method: endpoint.method,
        body: endpoint.body,
        apiKey: "ifk_live_invalid_000000000000000000000000",
      });
      expect(invalid.status).toBe(401);
      await expect(invalid.json()).resolves.toMatchObject({
        error: { code: "invalid_api_key" },
      });
    }
  });

  it("enforces team site ownership in POST /api/v1/token/check for full-access and restricted keys", async () => {
    const payload = {
      checks: [
        { scope: "analytics:read", siteId: "site-a" },
        { scope: "analytics:read", siteId: "site-b" },
        { scope: "analytics:read", siteId: "nonexistent-site" },
        { scope: "analytics:read" },
      ],
    };

    for (const key of [harness.keys.teamAFull, harness.keys.teamARestricted]) {
      const response = await harness.request("/api/v1/token/check", {
        method: "POST",
        apiKey: key.apiKey,
        body: payload,
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        data: {
          checks: [
            { scope: "analytics:read", siteId: "site-a", allowed: true },
            {
              scope: "analytics:read",
              siteId: "site-b",
              allowed: false,
              reason: "site_not_allowed",
            },
            {
              scope: "analytics:read",
              siteId: "nonexistent-site",
              allowed: false,
              reason: "site_not_allowed",
            },
            { scope: "analytics:read", allowed: true },
          ],
        },
      });
    }
  });

  it("isolates site analytics routes across teams for full-access and restricted keys", async () => {
    for (const key of [harness.keys.teamAFull, harness.keys.teamARestricted]) {
      const own = await harness.request(
        "/api/v1/sites/site-a/analytics/overview",
        {
          method: "POST",
          apiKey: key.apiKey,
          body: DEFAULT_RANGE,
        },
      );
      expect(own.status).toBe(200);
      const ownBody = (await own.json()) as {
        data: { views: number; visitors: number };
      };
      expect(ownBody.data.views).toBe(1);
      expect(ownBody.data.visitors).toBe(1);

      const foreign = await harness.request(
        "/api/v1/sites/site-b/analytics/overview",
        {
          method: "POST",
          apiKey: key.apiKey,
          body: DEFAULT_RANGE,
        },
      );
      expect(foreign.status).toBe(404);
      await expect(foreign.json()).resolves.toMatchObject({
        error: { code: "site_not_found" },
      });
    }
  });

  it("isolates site resources on GET and PATCH against foreign sites", async () => {
    const ownGet = await harness.request("/api/v1/sites/site-a", {
      method: "GET",
      apiKey: harness.keys.teamAFull.apiKey,
    });
    expect(ownGet.status).toBe(200);
    await expect(ownGet.json()).resolves.toMatchObject({
      data: { id: "site-a", name: "Alpha Site", domain: "alpha.test" },
    });

    const foreignGet = await harness.request("/api/v1/sites/site-b", {
      method: "GET",
      apiKey: harness.keys.teamAFull.apiKey,
    });
    expect(foreignGet.status).toBe(404);

    const foreignPatch = await harness.request("/api/v1/sites/site-b", {
      method: "PATCH",
      apiKey: harness.keys.teamAFull.apiKey,
      body: { name: "Hijacked Beta" },
    });
    expect(foreignPatch.status).toBe(404);

    const persistedSiteB = harness.db
      .prepare("SELECT name FROM sites WHERE id = ?")
      .get("site-b") as { name: string };
    expect(persistedSiteB.name).toBe("Beta Site");
  });

  it("isolates saved filters across teams", async () => {
    const own = await harness.request("/api/v1/sites/site-a/saved-filters", {
      method: "GET",
      apiKey: harness.keys.teamAFull.apiKey,
    });
    expect(own.status).toBe(200);
    const ownBody = (await own.json()) as {
      data: { items: Array<{ id: string; name: string }> };
    };
    expect(ownBody.data.items.map((item) => item.id)).toEqual(["filter-a"]);

    const foreignList = await harness.request(
      "/api/v1/sites/site-b/saved-filters",
      {
        method: "GET",
        apiKey: harness.keys.teamAFull.apiKey,
      },
    );
    expect(foreignList.status).toBe(200);
    await expect(foreignList.json()).resolves.toMatchObject({
      data: { items: [], pagination: { returned: 0 } },
    });

    const foreignGet = await harness.request(
      "/api/v1/sites/site-b/saved-filters/filter-b",
      {
        method: "GET",
        apiKey: harness.keys.teamAFull.apiKey,
      },
    );
    expect(foreignGet.status).toBe(404);
    await expect(foreignGet.json()).resolves.toMatchObject({
      error: { code: "resource_not_found" },
    });
  });

  it("scopes team analytics overview strictly to the authenticated team's sites", async () => {
    const teamAResponse = await harness.request(
      "/api/v1/team/analytics/overview",
      {
        method: "POST",
        apiKey: harness.keys.teamAFull.apiKey,
        body: DEFAULT_RANGE,
      },
    );
    expect(teamAResponse.status).toBe(200);
    const teamABody = (await teamAResponse.json()) as {
      data: { views: number; visitors: number };
    };
    expect(teamABody.data.views).toBe(1);
    expect(teamABody.data.visitors).toBe(1);

    const teamBResponse = await harness.request(
      "/api/v1/team/analytics/overview",
      {
        method: "POST",
        apiKey: harness.keys.teamBFull.apiKey,
        body: DEFAULT_RANGE,
      },
    );
    expect(teamBResponse.status).toBe(200);
    const teamBBody = (await teamBResponse.json()) as {
      data: { views: number; visitors: number };
    };
    expect(teamBBody.data.views).toBe(3);
    expect(teamBBody.data.visitors).toBe(3);
  });

  it("enforces tenant isolation inside POST /api/v1/batch and rejects /api/v1/token/check children", async () => {
    const mixedBatch = await harness.request("/api/v1/batch", {
      method: "POST",
      apiKey: harness.keys.teamAFull.apiKey,
      body: {
        requests: [
          {
            id: "own-overview",
            method: "POST",
            path: "/api/v1/sites/site-a/analytics/overview",
            body: DEFAULT_RANGE,
          },
          {
            id: "foreign-overview",
            method: "POST",
            path: "/api/v1/sites/site-b/analytics/overview",
            body: DEFAULT_RANGE,
          },
          {
            id: "foreign-filter",
            method: "GET",
            path: "/api/v1/sites/site-b/saved-filters/filter-b",
          },
        ],
      },
    });
    expect(mixedBatch.status).toBe(200);
    await expect(mixedBatch.json()).resolves.toMatchObject({
      data: {
        responses: [
          {
            id: "own-overview",
            status: 200,
            body: { data: { views: 1, visitors: 1 } },
          },
          {
            id: "foreign-overview",
            status: 404,
            body: { error: { code: "site_not_found" } },
          },
          {
            id: "foreign-filter",
            status: 404,
            body: { error: { code: "resource_not_found" } },
          },
        ],
      },
      meta: { partialFailure: true },
    });

    const disallowedChild = await harness.request("/api/v1/batch", {
      method: "POST",
      apiKey: harness.keys.teamAFull.apiKey,
      body: {
        requests: [
          {
            id: "token-check-child",
            method: "POST",
            path: "/api/v1/token/check",
            body: { checks: [{ scope: "analytics:read", siteId: "site-b" }] },
          },
        ],
      },
    });
    expect(disallowedChild.status).toBe(422);
    await expect(disallowedChild.json()).resolves.toMatchObject({
      error: {
        code: "batch_child_not_allowed",
        details: { itemIds: ["token-check-child"] },
      },
    });
  });
});
