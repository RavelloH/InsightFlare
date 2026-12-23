import { DatabaseSync } from "node:sqlite";

import { SERVER_EVENT_LIMITS } from "@insightflare/sdk-core/protocol";
import {
  createInsightFlare,
  type DeliveryError,
  type InsightFlareServerOptions,
} from "@insightflare/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ServerEventsRequestSchema,
  ServerEventsResponseSchema,
} from "@/lib/api-v1/contract/dto/events";
import { handleServerEventIngest } from "@/lib/api-v1/events/ingest";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import type { ApiKeyScope } from "@/lib/edge/auth/api-key-store";

const databases: DatabaseSync[] = [];

afterEach(() => {
  vi.useRealTimers();
  for (const db of databases.splice(0)) db.close();
});

/** The SDK against the real handler, with a stub for the Durable Object. */
function setup({
  scopes = ["events:write"],
  storage = () => 202,
  ...options
}: Partial<InsightFlareServerOptions> & {
  scopes?: ApiKeyScope[];
  storage?: (call: number) => number;
} = {}) {
  const db = new DatabaseSync(":memory:");
  databases.push(db);
  db.exec(`
    CREATE TABLE sites(id TEXT PRIMARY KEY, team_id TEXT NOT NULL);
    INSERT INTO sites VALUES ('site-a', 'team-1');
  `);
  const stored: Array<{ eventId: string }[]> = [];
  const bodies: string[] = [];
  const errors: DeliveryError[] = [];
  let calls = 0;
  const env = {
    DB: createSqliteD1Database(db),
    INGEST_DO: {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: async (_url: string, init: RequestInit) => {
          const status = storage(++calls);
          if (status === 202) stored.push(JSON.parse(String(init.body)).events);
          return new Response(null, { status });
        },
      }),
    },
  } as unknown as Parameters<typeof handleServerEventIngest>[0]["env"];
  const client = createInsightFlare({
    host: "https://app.test",
    siteId: "site-a",
    apiKey: "key",
    onError: (error) => errors.push(error),
    fetch: (async (url: URL, init: RequestInit) => {
      const body = String(init.body);
      bodies.push(body);
      ServerEventsRequestSchema.parse(JSON.parse(body));
      const response = await handleServerEventIngest({
        request: new Request(url, init),
        env,
        principal: {
          keyId: "k",
          teamId: "team-1",
          prefix: "ifk",
          scopes,
          siteIds: [],
        },
      });
      if (response.status === 202)
        ServerEventsResponseSchema.parse(await response.clone().json());
      return response;
    }) as unknown as typeof fetch,
    ...options,
  });
  return { client, stored, bodies, errors };
}

const purchase = {
  properties: { orderId: "o1", amountMinor: 1999, currency: "USD" },
};

describe("server SDK ingestion", () => {
  it("delivers accepted events and reports a partial rejection", async () => {
    const { client, stored, errors } = setup();
    client.track("signup", { eventId: "e1", visitId: "v1" });
    client.track("@purchase", { eventId: "e2", ...purchase });
    expect(await client.flush()).toBe(false);
    expect(stored).toMatchObject([[{ eventId: "e1", source: "server" }]]);
    expect(errors).toEqual([
      { code: "system_event_forbidden", eventIds: ["e2"], status: 202 },
    ]);
  });

  it("accepts purchase() and refund() with the system scope", async () => {
    const { client, stored, errors } = setup({
      scopes: ["events:system:write"],
    });
    const order = {
      orderId: "o".repeat(128),
      amountMinor: 1999,
      currency: "USD",
      occurredAt: new Date(),
    };
    client.purchase({ ...order, kind: "initial", visitId: "v1" });
    client.refund({ ...order, refundId: "r1" });
    expect(await client.flush()).toBe(true);
    expect(stored).toMatchObject([
      [{ name: "@purchase" }, { name: "@refund", eventId: "refund:r1" }],
    ]);
    expect(errors).toEqual([]);
  });

  it("treats an event id repeated in a batch as delivered", async () => {
    const { client, stored, errors } = setup();
    client.track("signup", { eventId: "e1" });
    client.track("signup", { eventId: "e1" });
    expect(await client.flush()).toBe(true);
    expect(stored).toMatchObject([[{ eventId: "e1" }]]);
    expect(stored[0]).toHaveLength(1);
    expect(errors).toEqual([]);
  });

  it("reports a batch in which everything was rejected", async () => {
    const { client, stored, errors, bodies } = setup();
    client.track("@purchase", { eventId: "e1", ...purchase });
    expect(await client.flush()).toBe(false);
    expect(stored).toEqual([]);
    expect(bodies).toHaveLength(1);
    expect(errors).toEqual([
      { code: "system_event_forbidden", eventIds: ["e1"], status: 400 },
    ]);
  });

  it("does not retry a key without the scope", async () => {
    const { client, errors, bodies } = setup({ scopes: [] });
    client.track("signup", { eventId: "e1" });
    expect(await client.flush()).toBe(false);
    expect(bodies).toHaveLength(1);
    expect(errors).toEqual([
      { code: "insufficient_scope", eventIds: ["e1"], status: 403 },
    ]);
  });

  it("retries unavailable storage with the same request", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { client, stored, bodies, errors } = setup({
      storage: (call) => (call === 1 ? 500 : 202),
    });
    client.track("signup", { eventId: "e1" });
    const flushed = client.flush();
    await vi.waitFor(() => expect(bodies).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(5000);
    expect(await flushed).toBe(true);
    expect(bodies[1]).toBe(bodies[0]);
    expect(stored).toHaveLength(1);
    expect(errors).toEqual([]);
  });

  it("reports unavailable storage and then recovers", async () => {
    const { client, stored, errors } = setup({
      maxRetries: 0,
      storage: (call) => (call === 1 ? 500 : 202),
    });
    client.track("signup", { eventId: "e1" });
    expect(await client.flush()).toBe(false);
    client.track("signup", { eventId: "e2" });
    expect(await client.flush()).toBe(true);
    expect(stored).toMatchObject([[{ eventId: "e2" }]]);
    expect(errors).toEqual([
      { code: "temporarily_unavailable", eventIds: ["e1"], status: 503 },
    ]);
  });

  it("keeps multi-byte batches within the body limit", async () => {
    const { client, stored, bodies } = setup({ flushAt: 1000 });
    const text = "界".repeat(5000);
    for (let i = 0; i < 40; i++)
      client.track("large", { properties: { text } });
    expect(await client.flush()).toBe(true);
    expect(stored.map((events) => events.length)).toEqual([34, 6]);
    for (const body of bodies)
      expect(Buffer.byteLength(body)).toBeLessThanOrEqual(
        SERVER_EVENT_LIMITS.maxBodyBytes,
      );
  });
});
