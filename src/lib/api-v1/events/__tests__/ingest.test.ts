import { DatabaseSync } from "node:sqlite";

import { SERVER_EVENT_LIMITS } from "@insightflare/sdk-core/protocol";
import { afterEach, describe, expect, it } from "vitest";

import { handleServerEventIngest } from "@/lib/api-v1/events/ingest";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import type { ApiKeyPrincipal } from "@/lib/edge/auth/api-key-auth";
import type { ApiKeyScope } from "@/lib/edge/auth/api-key-store";

const NOW = 1_800_000_000_000;
const databases: DatabaseSync[] = [];

afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

function principal(
  scopes: ApiKeyScope[],
  siteIds: string[] = [],
): ApiKeyPrincipal {
  return { keyId: "k", teamId: "team-1", prefix: "ifk", scopes, siteIds };
}

function environment(status = 202) {
  const db = new DatabaseSync(":memory:");
  databases.push(db);
  db.exec(`
    CREATE TABLE sites(id TEXT PRIMARY KEY, team_id TEXT NOT NULL);
    INSERT INTO sites VALUES ('site-a', 'team-1'), ('site-other', 'team-2');
  `);
  const calls: Array<{ name: string; body: unknown }> = [];
  const env = {
    DB: createSqliteD1Database(db),
    INGEST_DO: {
      idFromName: (name: string) => ({ name }),
      get: (id: { name: string }) => ({
        fetch: async (_url: string, init: RequestInit) => {
          if (status === 0) throw new Error("do unavailable");
          calls.push({ name: id.name, body: JSON.parse(String(init.body)) });
          return new Response(null, { status });
        },
      }),
    },
  } as unknown as Parameters<typeof handleServerEventIngest>[0]["env"];
  return { env, calls };
}

function request(body: unknown, init: RequestInit = {}): Request {
  return new Request("https://app.test/api/v1/events", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
    ...init,
  });
}

async function call(
  body: unknown,
  scopes: ApiKeyScope[] = ["events:write"],
  options: { status?: number; siteIds?: string[]; init?: RequestInit } = {},
) {
  const { env, calls } = environment(options.status);
  const response = await handleServerEventIngest({
    request: request(body, options.init),
    env,
    principal: principal(scopes, options.siteIds),
    now: NOW,
  });
  return {
    response,
    json: (await response.json()) as Record<string, unknown>,
    calls,
  };
}

const purchase = {
  eventId: "pay-1",
  name: "@purchase",
  userId: "u1",
  properties: { orderId: "o1", amountMinor: 19900, currency: "CNY" },
};

describe("POST /api/v1/events", () => {
  it("preserves trusted ordinary and business facts when browser projection is configured", async () => {
    const { env, calls } = environment();
    const properties = { plan: "pro", channel: "newsletter" };
    const configured = {
      ...env,
      SITE_SETTINGS_KV: {
        get: async () =>
          JSON.stringify({
            ingestEventRules: {
              rules: [
                {
                  from: "signup",
                  to: "signup_public",
                  fields: [
                    {
                      from: "plan",
                      to: "tier",
                      values: [{ from: "pro", to: "paid" }],
                    },
                  ],
                },
              ],
            },
          }),
      },
    } as unknown as typeof env;
    const response = await handleServerEventIngest({
      request: request({
        siteId: "site-a",
        events: [
          { eventId: "trusted-ordinary", name: "signup", properties },
          purchase,
        ],
      }),
      env: configured,
      principal: principal(["events:write", "events:system:write"]),
      now: NOW,
    });
    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toMatchObject({
      data: { durability: "accepted", accepted: 2, rejected: 0 },
    });
    expect(calls).toHaveLength(1);
    const { events } = calls[0]!.body as {
      events: Array<{
        eventId: string;
        name: string;
        systemId: number | null;
        source: string;
        properties: string;
      }>;
    };
    expect(events).toHaveLength(2);
    for (const [index, id, name, systemId, data] of [
      [0, "trusted-ordinary", "signup", null, properties],
      [1, purchase.eventId, "@purchase", -1, purchase.properties],
    ] as const) {
      expect(events[index]).toMatchObject({
        eventId: id,
        name,
        systemId,
        source: "server",
      });
      expect(JSON.parse(events[index]!.properties)).toEqual(data);
    }
  });

  it("accepts a single ordinary event and stores it in the site LogDO", async () => {
    const { response, json, calls } = await call({
      siteId: "site-a",
      eventId: "e1",
      name: "subscription_started",
      properties: { plan: "pro" },
    });
    expect(response.status).toBe(202);
    expect(json.data).toEqual({
      durability: "accepted",
      accepted: 1,
      rejected: 0,
      results: [{ index: 0, eventId: "e1", status: "accepted" }],
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      name: "site-a",
      body: {
        siteId: "site-a",
        events: [
          {
            v: 1,
            eventId: "e1",
            name: "subscription_started",
            systemId: null,
            properties: '{"plan":"pro"}',
            source: "server",
            receivedAt: NOW,
          },
        ],
      },
    });
  });

  it("authorizes ordinary and system events per event in a partial batch", async () => {
    const batch = {
      siteId: "site-a",
      events: [
        { eventId: "e1", name: "click" },
        purchase,
        { eventId: "e1", name: "click" },
        { eventId: "bad", name: "@custom" },
      ],
    };
    const writeOnly = await call(batch, ["events:write"]);
    expect(writeOnly.response.status).toBe(202);
    expect((writeOnly.json.data as { results: unknown[] }).results).toEqual([
      { index: 0, eventId: "e1", status: "accepted" },
      {
        index: 1,
        eventId: "pay-1",
        status: "rejected",
        error: "system_event_forbidden",
      },
      {
        index: 2,
        eventId: "e1",
        status: "rejected",
        error: "duplicate_event_id",
      },
      {
        index: 3,
        eventId: "bad",
        status: "rejected",
        error: "reserved_event_name",
      },
    ]);
    const systemOnly = await call(batch, ["events:system:write"]);
    expect(
      (
        systemOnly.json.data as {
          results: Array<{ status: string; error?: string }>;
        }
      ).results.map((r) => r.error ?? r.status),
    ).toEqual([
      "event_write_forbidden",
      "accepted",
      "event_write_forbidden",
      "reserved_event_name",
    ]);
    expect(
      (systemOnly.calls[0]!.body as { events: Array<{ systemId: number }> })
        .events[0]!.systemId,
    ).toBe(-1);
  });

  it("rejects when no event is accepted, without touching the LogDO", async () => {
    const { response, json, calls } = await call(
      {
        siteId: "site-a",
        events: [
          { eventId: "x", name: "@purchase", properties: { amountMinor: 1e2 } },
        ],
      },
      ["events:write", "events:system:write"],
    );
    expect(response.status).toBe(400);
    expect(json.error).toMatchObject({
      code: "validation_failed",
      details: {
        results: [
          {
            index: 0,
            eventId: "x",
            status: "rejected",
            error: "invalid_system_properties",
          },
        ],
      },
    });
    expect(calls).toEqual([]);
  });

  it.each([
    [[], 403, "insufficient_scope"],
    [["analytics:read"], 403, "insufficient_scope"],
  ] as const)("requires an event scope: %j", async (scopes, status, code) => {
    const { response, json } = await call(
      { siteId: "site-a", eventId: "e", name: "x" },
      [...scopes],
    );
    expect(response.status).toBe(status);
    expect(json.error).toMatchObject({ code });
  });

  it("hides sites outside the key's team or site allowlist", async () => {
    for (const [body, siteIds] of [
      [{ siteId: "site-other", eventId: "e", name: "x" }, []],
      [{ siteId: "missing", eventId: "e", name: "x" }, []],
      [{ eventId: "e", name: "x" }, []],
      [{ siteId: "site-a", eventId: "e", name: "x" }, ["site-b"]],
    ] as const) {
      const { response, json, calls } = await call(body, ["events:write"], {
        siteIds: [...siteIds],
      });
      expect(response.status).toBe(404);
      expect(json.error).toMatchObject({ code: "resource_not_found" });
      expect(calls).toEqual([]);
    }
  });

  it("validates media type, size, UTF-8, strict JSON and protocol version", async () => {
    const cases: Array<[unknown, RequestInit, number, string]> = [
      [
        "{}",
        { headers: { "content-type": "text/plain" } },
        415,
        "unsupported_media_type",
      ],
      ["", {}, 400, "validation_failed"],
      [
        '{"siteId":"site-a","eventId":"e","eventId":"f","name":"x"}',
        {},
        400,
        "validation_failed",
      ],
      [
        '{"siteId":"site-a","version":2,"eventId":"e","name":"x"}',
        {},
        400,
        "validation_failed",
      ],
      ['{"siteId":"site-a","events":[]}', {}, 400, "validation_failed"],
      ['{"siteId":"site-a","events":{}}', {}, 400, "validation_failed"],
      [
        "x".repeat(SERVER_EVENT_LIMITS.maxBodyBytes + 1),
        {},
        413,
        "payload_too_large",
      ],
      [
        {
          siteId: "site-a",
          events: Array.from(
            { length: SERVER_EVENT_LIMITS.maxBatchEvents + 1 },
            (_, i) => ({ eventId: `e${i}`, name: "x" }),
          ),
        },
        {},
        413,
        "payload_too_large",
      ],
      [new Uint8Array([0x7b, 0xff, 0x7d]), {}, 400, "validation_failed"],
    ];
    for (const [body, init, status, code] of cases) {
      const { response, json } = await call(body, ["events:write"], {
        init: {
          ...init,
          headers: {
            "content-type": "application/json",
            ...((init.headers as Record<string, string>) ?? {}),
          },
          ...(body instanceof Uint8Array ? { body: body as BodyInit } : {}),
        },
      });
      expect([response.status, (json.error as { code: string }).code]).toEqual([
        status,
        code,
      ]);
    }
    const versioned = await call({
      siteId: "site-a",
      version: 1,
      eventId: "e",
      name: "x",
    });
    expect(versioned.response.status).toBe(202);
  });

  it("returns a retryable 503 when the LogDO cannot store the events", async () => {
    for (const status of [503, 0]) {
      const { response, json } = await call(
        { siteId: "site-a", ...purchase },
        ["events:system:write"],
        { status },
      );
      expect(response.status).toBe(503);
      expect(response.headers.get("retry-after")).toBe("5");
      expect(json.error).toMatchObject({ code: "temporarily_unavailable" });
    }
  });
});
