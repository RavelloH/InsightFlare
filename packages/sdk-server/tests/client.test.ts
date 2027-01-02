// @vitest-environment node
import { PURCHASE_KINDS } from "@insightflare/sdk-core/registry";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createInsightFlare,
  type DeliveryError,
  type InsightFlareServerOptions,
  type PurchaseKind,
} from "../src";

interface SentBody {
  siteId: string;
  events: Array<Record<string, unknown>>;
}

const results = (body: SentBody) =>
  body.events.map((event, index) => ({
    index,
    eventId: event.eventId,
    status: "accepted",
  }));

const confirm = (list: unknown, status = 202) =>
  Response.json(
    { data: { durability: "accepted", results: list } },
    { status },
  );

const accepted = (body: SentBody) => confirm(results(body));

function setup(
  reply: (
    body: SentBody,
    call: number,
  ) => Response | Promise<Response> = accepted,
  options: Partial<InsightFlareServerOptions> = {},
) {
  const bodies: SentBody[] = [];
  const errors: DeliveryError[] = [];
  const fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as SentBody;
    bodies.push(body);
    return reply(body, bodies.length);
  });
  const client = createInsightFlare({
    host: "https://analytics.example",
    siteId: "site-1",
    apiKey: "key",
    fetch: fetch as typeof globalThis.fetch,
    onError: (error) => errors.push(error),
    ...options,
  });
  return { client, bodies, errors, fetch };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("createInsightFlare", () => {
  it("sends an authorized batch to the events endpoint", async () => {
    const { client, bodies, fetch } = setup();
    expect(client.track("signup", { userId: "u1", eventId: "e1" })).toBe(true);
    expect(client.track("viewed", { visitId: "v1" })).toBe(true);
    expect(await client.flush()).toBe(true);

    const [url, init] = fetch.mock.calls[0];
    expect(String(url)).toBe("https://analytics.example/api/v1/events");
    expect(init?.headers).toMatchObject({ authorization: "Bearer key" });
    expect(bodies[0].siteId).toBe("site-1");
    expect(bodies[0].events[0]).toMatchObject({
      eventId: "e1",
      name: "signup",
      userId: "u1",
      occurredAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/),
    });
    expect(bodies[0].events[1]).toMatchObject({ visitId: "v1" });
  });

  it("sends an unlinked event when the visit id is null", async () => {
    const { client, bodies } = setup();
    client.track("signup", { visitId: null });
    await client.flush();
    expect(bodies[0].events[0]).not.toHaveProperty("visitId");
  });

  it("refuses events the server would reject", () => {
    const { client, errors } = setup();
    const mixed = { visitId: "v1", userId: "u1" } as never;
    expect(client.track("signup", mixed)).toBe(false);
    expect(client.track("")).toBe(false);
    expect(client.track("big", { properties: { n: 1n } })).toBe(false);
    expect(client.track("late", { occurredAt: Number.NaN })).toBe(false);
    expect(errors.map((error) => error.code)).toEqual([
      "invalid_identity",
      "invalid_event_name",
      "invalid_properties",
      "invalid_occurred_at",
    ]);
  });

  it("splits batches by count and by body size", async () => {
    const { client, bodies } = setup(accepted, { flushAt: 1000 });
    for (let i = 0; i < 60; i++) client.track("small");
    await client.flush();
    expect(bodies.map((body) => body.events.length)).toEqual([50, 10]);

    bodies.length = 0;
    const text = "x".repeat(15_000);
    for (let i = 0; i < 40; i++)
      client.track("large", { properties: { text } });
    await client.flush();
    expect(bodies.length).toBe(2);
    for (const body of bodies)
      expect(JSON.stringify(body).length).toBeLessThanOrEqual(512 * 1024);
  });

  it("retries the same event ids after a temporary failure", async () => {
    vi.useFakeTimers();
    const { client, bodies, errors } = setup((body, call) =>
      call === 1
        ? new Response(null, { status: 503, headers: { "retry-after": "2" } })
        : accepted(body),
    );
    client.track("signup");
    const flushed = client.flush();
    await vi.advanceTimersByTimeAsync(2000);
    expect(await flushed).toBe(true);
    expect(bodies[1]).toEqual(bodies[0]);
    expect(errors).toEqual([]);
  });

  it("gives up after the retry limit", async () => {
    const { client, errors, fetch } = setup(
      () => Promise.reject(new Error("offline")),
      { maxRetries: 0 },
    );
    client.track("signup", { eventId: "e1" });
    expect(await client.flush()).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(errors).toEqual([{ code: "send_failed", eventIds: ["e1"] }]);
  });

  it("retries three times with growing delays by default", async () => {
    vi.useFakeTimers();
    const { client, fetch } = setup(() => new Response(null, { status: 503 }));
    client.track("a");
    const flushed = client.flush();
    for (const [delay, calls] of [
      [0, 1],
      [500, 2],
      [1000, 3],
      [2000, 4],
      [60_000, 4],
    ]) {
      await vi.advanceTimersByTimeAsync(delay);
      expect(fetch).toHaveBeenCalledTimes(calls);
    }
    expect(await flushed).toBe(false);
  });

  const hang = (_url: unknown, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("abort")));
    });

  it("times out a request that gets no reply", async () => {
    vi.useFakeTimers();
    const { client, errors } = setup(accepted, {
      fetch: hang as typeof fetch,
      maxRetries: 0,
      timeoutMs: 100,
    });
    client.track("a", { eventId: "e1" });
    const flushed = client.flush();
    await vi.advanceTimersByTimeAsync(100);
    expect(await flushed).toBe(false);
    expect(errors).toEqual([{ code: "send_failed", eventIds: ["e1"] }]);
  });

  it.each([
    ["a request", hang as typeof fetch],
    [
      "a retry delay",
      (async () =>
        new Response(null, {
          status: 429,
          headers: { "retry-after": "30" },
        })) as typeof fetch,
    ],
  ])("ends shutdown during %s", async (_label, fetch) => {
    vi.useFakeTimers();
    const { client, errors } = setup(accepted, {
      fetch,
      timeoutMs: 60_000,
      shutdownTimeoutMs: 1000,
      flushAt: 1000,
    });
    for (let i = 0; i < 60; i++) client.track("a");
    const done = client.shutdown();
    await vi.advanceTimersByTimeAsync(1000);
    expect(await done).toBe(false);
    expect(errors.map((error) => [error.code, error.eventIds.length])).toEqual([
      ["shutdown_timeout", 50],
      ["shutdown_timeout", 10],
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not wait for events queued after flush() was called", async () => {
    const replies: Array<() => void> = [];
    const { client, bodies } = setup(
      (body) =>
        new Promise<Response>((resolve) =>
          replies.push(() => resolve(accepted(body))),
        ),
    );
    client.track("a");
    const flushed = client.flush();
    client.track("b");
    await vi.waitFor(() => expect(replies).toHaveLength(1));
    replies[0]();
    expect(await flushed).toBe(true);
    await vi.waitFor(() => expect(replies).toHaveLength(2));
    expect(bodies[1].events).toMatchObject([{ name: "b" }]);
    replies[1]();
  });

  it("survives an async error handler that rejects", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    const { client } = setup(accepted, {
      onError: async () => {
        throw new Error("handler failed");
      },
    });
    expect(client.track("")).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 20));
    process.off("unhandledRejection", unhandled);
    expect(unhandled).not.toHaveBeenCalled();
  });

  it("requires an offset in a time string", async () => {
    const { client, bodies, errors } = setup();
    expect(client.track("a", { occurredAt: "2026-12-22T13:55:12" })).toBe(
      false,
    );
    const zoned = new Date(Date.now() - 60_000).toISOString();
    expect(
      client.track("a", { occurredAt: zoned.replace("Z", "+00:00") }),
    ).toBe(true);
    await client.flush();
    expect(bodies[0].events[0].occurredAt).toBe(zoned);
    expect(errors.map((error) => error.code)).toEqual(["invalid_occurred_at"]);
  });

  it("does not retry a refused key", async () => {
    const { client, errors, fetch } = setup(() =>
      Response.json({ error: { code: "unauthorized" } }, { status: 401 }),
    );
    client.track("signup", { eventId: "e1" });
    expect(await client.flush()).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(errors).toEqual([
      { code: "unauthorized", eventIds: ["e1"], status: 401 },
    ]);
  });

  it("reports the events the server rejected", async () => {
    const { client, errors } = setup(() =>
      confirm([
        {
          index: 1,
          eventId: "e2",
          status: "rejected",
          error: "system_event_forbidden",
        },
        { index: 0, eventId: "e1", status: "accepted" },
      ]),
    );
    client.track("a", { eventId: "e1" });
    client.track("b", { eventId: "e2" });
    expect(await client.flush()).toBe(false);
    expect(errors).toEqual([
      { code: "system_event_forbidden", eventIds: ["e2"], status: 202 },
    ]);
  });

  const ok = (index: number, eventId = `e${index + 1}`) => ({
    index,
    eventId,
    status: "accepted",
  });
  it.each<[string, unknown, number?]>([
    ["results that are not an array", {}],
    ["a null result", [null, ok(1)]],
    ["no results", []],
    ["a missing result", [ok(0)]],
    ["a repeated index", [ok(0), ok(0)]],
    ["an index out of range", [ok(0), ok(2)]],
    ["a negative index", [ok(0), ok(-1)]],
    ["another event id", [ok(0), ok(1, "other")]],
    ["an unknown status", [ok(0), { ...ok(1), status: "queued" }]],
    ["a rejection without a code", [ok(0), { ...ok(1), status: "rejected" }]],
    ["a confirmation with an error status", [ok(0), ok(1)], 500],
    ["a confirmation with the wrong status", [ok(0), ok(1)], 200],
  ])("does not trust %s", async (_label, list, status) => {
    const { client, errors, fetch } = setup(() => confirm(list, status), {
      maxRetries: 0,
    });
    client.track("a", { eventId: "e1" });
    client.track("b", { eventId: "e2" });
    expect(await client.flush()).toBe(false);
    expect(errors).toMatchObject([
      { code: "send_failed", eventIds: ["e1", "e2"] },
    ]);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("retries an unconfirmed batch unchanged", async () => {
    vi.useFakeTimers();
    const { client, bodies, errors } = setup((body, call) =>
      call === 1 ? confirm({}) : accepted(body),
    );
    client.track("a");
    const flushed = client.flush();
    await vi.advanceTimersByTimeAsync(500);
    expect(await flushed).toBe(true);
    expect(bodies[1]).toEqual(bodies[0]);
    expect(errors).toEqual([]);
  });

  it("keeps sending after a batch could not be confirmed", async () => {
    const { client, bodies } = setup(
      (body, call) => (call === 1 ? confirm([null]) : accepted(body)),
      { maxRetries: 0 },
    );
    client.track("a");
    expect(await client.flush()).toBe(false);
    client.track("b");
    expect(await client.shutdown()).toBe(true);
    expect(bodies).toHaveLength(2);
  });

  it("releases the sender when a response is unusable", async () => {
    const { client, errors } = setup(
      () => ({ status: 503, json: async () => null }) as unknown as Response,
    );
    client.track("a", { eventId: "e1" });
    expect(await client.flush()).toBe(false);
    client.track("b", { eventId: "e2" });
    expect(await client.flush()).toBe(false);
    expect(errors.map((error) => error.eventIds)).toEqual([["e1"], ["e2"]]);
  });

  it("tells the next flush about a failed automatic send once", async () => {
    const { client, fetch } = setup(
      (body, call) =>
        call === 1 ? new Response(null, { status: 503 }) : accepted(body),
      { flushAt: 1, maxRetries: 0 },
    );
    client.track("a");
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(await client.flush()).toBe(false);
    client.track("b");
    expect(await client.shutdown()).toBe(true);
    expect(await client.shutdown()).toBe(true);
  });

  it("gives concurrent callers one send and one answer", async () => {
    const { client, fetch } = setup(() => new Response(null, { status: 503 }), {
      maxRetries: 0,
    });
    client.track("a");
    expect(await Promise.all([client.flush(), client.shutdown()])).toEqual([
      false,
      false,
    ]);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("sends on the interval and when the batch threshold is reached", async () => {
    vi.useFakeTimers();
    const { client, bodies } = setup(accepted, { flushAt: 2 });
    client.track("a");
    await vi.advanceTimersByTimeAsync(5000);
    expect(bodies).toHaveLength(1);
    client.track("b");
    client.track("c");
    await vi.advanceTimersByTimeAsync(0);
    expect(bodies).toHaveLength(2);
  });

  it("bounds the queue and closes on shutdown", async () => {
    const { client, errors, bodies } = setup(accepted, {
      maxQueueSize: 1,
      flushAt: 10,
    });
    expect(client.track("a")).toBe(true);
    expect(client.track("b")).toBe(false);
    expect(await client.shutdown()).toBe(true);
    expect(client.track("c")).toBe(false);
    expect(bodies).toHaveLength(1);
    expect(errors.map((error) => error.code)).toEqual(["queue_full", "closed"]);
  });

  it("rejects an unusable configuration", () => {
    expect(() =>
      createInsightFlare({ host: "ftp://x", siteId: "s", apiKey: "k" }),
    ).toThrow(TypeError);
    for (const options of [
      { maxRetries: Number.NaN },
      { maxRetries: Number.POSITIVE_INFINITY },
      { maxRetries: -1 },
      { flushAt: 0 },
      { maxQueueSize: 1.5 },
      { timeoutMs: 0 },
      { flushIntervalMs: 2 ** 31 },
      { shutdownTimeoutMs: 0 },
    ])
      expect(() => setup(accepted, options)).toThrow(TypeError);
  });
});

describe("purchase() and refund()", () => {
  const properties = { orderId: "o1", amountMinor: 1999, currency: "USD" };
  const occurredAt = new Date(Date.now() - 60_000).toISOString();
  const order = { ...properties, occurredAt };

  it("sends system events with ids derived from the business ids", async () => {
    const { client, bodies } = setup();
    expect(client.purchase({ ...order, visitId: "v1" })).toBe(true);
    expect(client.refund({ ...order, refundId: "r1" })).toBe(true);
    expect(await client.flush()).toBe(true);
    expect(bodies[0].events).toEqual([
      {
        eventId: "purchase:o1",
        name: "@purchase",
        occurredAt,
        properties,
        visitId: "v1",
      },
      {
        eventId: "refund:r1",
        name: "@refund",
        occurredAt,
        properties: { ...properties, refundId: "r1" },
      },
    ]);
  });

  it("keeps the given event id, time, identity and kind", async () => {
    const { client, bodies } = setup();
    const time = new Date(Date.now() - 30_000);
    const kinds: readonly PurchaseKind[] = PURCHASE_KINDS;
    for (const kind of kinds)
      client.purchase({
        ...order,
        kind,
        userId: "u1",
        eventId: kind,
        occurredAt: time,
      });
    client.refund({
      ...order,
      refundId: "r1",
      eventId: "mine",
      occurredAt: time.getTime(),
    });
    await client.flush();
    expect(bodies[0].events.map((event) => event.eventId)).toEqual([
      ...kinds,
      "mine",
    ]);
    expect(bodies[0].events[0]).toMatchObject({
      userId: "u1",
      occurredAt: time.toISOString(),
      properties: { kind: "one_time" },
    });
    expect(bodies[0].events[3].occurredAt).toBe(time.toISOString());
  });

  it("lets the reserved fields win over extra properties", async () => {
    const { client, bodies } = setup();
    const extra = {
      orderId: "x",
      refundId: "x",
      amountMinor: 1,
      currency: "EUR",
      kind: "renewal",
      plan: "pro",
    };
    client.purchase({ ...order, properties: extra });
    client.refund({ ...order, refundId: "r1", properties: extra });
    await client.flush();
    // Without a kind of its own, a purchase has none.
    expect(bodies[0].events[0].properties).toEqual({
      ...properties,
      refundId: "x",
      plan: "pro",
    });
    expect(bodies[0].events[1].properties).toEqual({
      ...properties,
      refundId: "r1",
      kind: "renewal",
      plan: "pro",
    });
  });

  it("derives stable event ids within the limit for long ids", async () => {
    const { client, bodies } = setup();
    const fits = "a".repeat(128 - "purchase:".length);
    const first = "b".repeat(128);
    const second = `${"b".repeat(127)}c`;
    for (const orderId of [fits, first, first, second])
      expect(client.purchase({ ...order, orderId })).toBe(true);
    client.refund({ ...order, refundId: first });
    await client.flush();
    const ids = bodies[0].events.map((event) => String(event.eventId));
    expect(ids[0]).toBe(`purchase:${fits}`);
    expect(ids[1]).toMatch(/^purchase-sha256:[0-9a-f]{64}$/);
    expect(ids[2]).toBe(ids[1]);
    expect(ids[3]).not.toBe(ids[1]);
    expect(ids[4]).toMatch(/^refund-sha256:[0-9a-f]{64}$/);
  });

  it("refuses a missing time instead of using the current one", async () => {
    const { client, errors, fetch } = setup();
    for (const missing of [undefined, null, ""]) {
      const input = { ...order, occurredAt: missing as never };
      expect(client.purchase(input)).toBe(false);
      expect(client.refund({ ...input, refundId: "r1" })).toBe(false);
    }
    expect(client.purchase(properties as never)).toBe(false);
    expect(client.purchase(undefined as never)).toBe(false);
    expect(client.refund(undefined as never)).toBe(false);
    expect(errors.map((error) => error.code)).toEqual(
      Array(9).fill("invalid_occurred_at"),
    );
    expect(await client.flush()).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("refuses invalid input without throwing", async () => {
    const { client, errors } = setup();
    expect(client.purchase({ ...order, amountMinor: 19.99 })).toBe(false);
    expect(client.purchase({ ...order, currency: "usd" })).toBe(false);
    expect(client.purchase({ ...order, orderId: 1 as never })).toBe(false);
    expect(client.refund({ ...order, refundId: "r1", amountMinor: 0 })).toBe(
      false,
    );
    expect(errors.map((error) => error.code)).toEqual(
      Array(4).fill("invalid_system_properties"),
    );
    await client.shutdown();
    expect(client.purchase(order)).toBe(false);
    expect(errors.at(-1)).toEqual({
      code: "closed",
      eventIds: ["purchase:o1"],
    });
  });
});

describe("server crawler collection", () => {
  const request = {
    path: "/docs/install",
    status: 200,
    userAgent: "GPTBot/1.2",
  };
  const receipt = (ids: string[], duplicate = false) =>
    Response.json(
      {
        data: {
          durability: "accepted",
          accepted: duplicate ? 0 : ids.length,
          duplicate: duplicate ? ids.length : 0,
          ignored: 0,
          rejected: 0,
          results: ids.map((requestId, index) => ({
            index,
            requestId,
            status: duplicate ? "duplicate" : "accepted",
          })),
        },
      },
      { status: duplicate ? 200 : 202 },
    );

  it.each([
    ["http://localhost:3000", false, true],
    ["http://127.0.0.1", false, true],
    ["http://[::1]", false, true],
    ["http://example.test", false, false],
    ["http://example.test", true, true],
    ["https://example.test", false, true],
  ] as const)(
    "uses explicit transport consent for %s opt-in=%s",
    async (host, optIn, allowed) => {
      const fetcher = vi.fn(async () => receipt(["transport"]));
      const onAIRequestError = vi.fn();
      const client = createInsightFlare({
        host,
        siteId: "site",
        apiKey: "fixture",
        allowInsecureAiHttp: optIn,
        onAIRequestError,
        fetch: fetcher,
      });
      expect(
        client.trackAIRequest({ ...request, requestId: "transport" }),
      ).toBe(allowed);
      await client.shutdown();
      expect(fetcher).toHaveBeenCalledTimes(Number(allowed));
      if (!allowed)
        expect(onAIRequestError).toHaveBeenCalledWith({
          code: "insecure_transport",
          requestIds: ["transport"],
        });
    },
  );

  it("keeps event and AI delivery independent and splits 413 without changing IDs", async () => {
    const sent: Array<{
      url: string;
      authorization: string | null;
      ids: string[];
    }> = [];
    const client = createInsightFlare({
      host: "https://example.com",
      siteId: "site",
      apiKey: "event-key",
      aiRequestApiKey: "ai-key",
      flushAt: 10,
      fetch: async (url, init) => {
        const data = JSON.parse(String(init?.body));
        const endpoint = String(url);
        if (endpoint.endsWith("/events")) {
          sent.push({
            url: endpoint,
            authorization: new Headers(init?.headers).get("authorization"),
            ids: data.events.map((event: { eventId: string }) => event.eventId),
          });
          return Response.json(
            {
              data: {
                durability: "accepted",
                results: [{ index: 0, eventId: "event", status: "accepted" }],
              },
            },
            { status: 202 },
          );
        }
        expect(init?.redirect).toBe("error");
        const ids = data.requests.map(
          (item: { requestId: string }) => item.requestId,
        );
        sent.push({
          url: endpoint,
          authorization: new Headers(init?.headers).get("authorization"),
          ids,
        });
        return ids.length > 1
          ? new Response(null, { status: 413 })
          : receipt(ids, ids[0] === "one");
      },
    });
    expect(client.track("signup", { eventId: "event" })).toBe(true);
    expect(client.trackAIRequest({ ...request, requestId: "one" })).toBe(true);
    expect(client.trackAIRequest({ ...request, requestId: "two" })).toBe(true);
    await expect(client.flush()).resolves.toBe(true);
    expect(sent).toEqual([
      {
        url: "https://example.com/api/v1/events",
        authorization: "Bearer event-key",
        ids: ["event"],
      },
      {
        url: "https://example.com/api/v1/ai-requests",
        authorization: "Bearer ai-key",
        ids: ["one", "two"],
      },
      {
        url: "https://example.com/api/v1/ai-requests",
        authorization: "Bearer ai-key",
        ids: ["one"],
      },
      {
        url: "https://example.com/api/v1/ai-requests",
        authorization: "Bearer ai-key",
        ids: ["two"],
      },
    ]);
  });

  it("captures public requests without reading bodies or taking an untrusted forwarded address", async () => {
    let delivered: Record<string, unknown> | undefined;
    const client = createInsightFlare({
      host: "https://example.com",
      siteId: "site",
      apiKey: "ai-key",
      fetch: async (_url, init) => {
        const batch = JSON.parse(String(init?.body)) as {
          requests: { requestId: string }[];
        };
        delivered = batch.requests[0];
        return receipt([batch.requests[0]!.requestId]);
      },
    });
    const headers = {
      "user-agent": "GPTBot/1.2",
      "x-forwarded-for": "198.51.100.22",
    };
    const origin = new Request(
      "https://docs.example.com/docs/install?token=private",
      { headers },
    );
    const response = new Response("content", {
      headers: { "content-type": "text/markdown", "content-length": "7" },
    });
    expect(
      client.collectAIRequest(
        new Request("https://docs.example.com/private/reset", { headers }),
        response,
      ),
    ).toBe(false);
    expect(
      client.collectAIRequest(
        new Request("https://docs.example.com/docs/install", {
          method: "POST",
          headers,
          body: "unused",
        }),
        response,
      ),
    ).toBe(false);
    expect(
      client.collectAIRequest(origin, response, {
        mapPath: () => "/docs/:slug",
      }),
    ).toBe(true);
    expect(origin.bodyUsed).toBe(false);
    expect(response.bodyUsed).toBe(false);
    await expect(client.shutdown()).resolves.toBe(true);
    expect(delivered).toMatchObject({
      path: "/docs/:slug",
      hostname: "docs.example.com",
      contentType: "text/markdown",
    });
    expect(delivered).not.toHaveProperty("ip");
    expect(delivered).not.toHaveProperty("responseBytes");
  });

  it("reports invalid crawler inputs without sending them through the event queue", () => {
    const onAIRequestError = vi.fn();
    const onError = vi.fn();
    const fetcher = vi.fn();
    const client = createInsightFlare({
      host: "https://example.com",
      siteId: "site",
      apiKey: "key",
      fetch: fetcher,
      onAIRequestError,
      onError,
    });

    expect(
      client.trackAIRequest({
        ...request,
        requestId: "invalid",
        path: "/docs?token=private",
      }),
    ).toBe(false);
    expect(onAIRequestError).toHaveBeenCalledWith({
      code: "invalid_path",
      requestIds: ["invalid"],
    });
    expect(onError).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([
    ["/sitemap.xml", true],
    ["/maps/sitemap-news.2027_en.xml", true],
    ["/sitemap_archive-en.xml", true],
    ["/sitemap-.xml", false],
    ["/sitemap..xml", false],
    ["/sitemap-news.txt", false],
  ])(
    "recognizes sitemap requests by filename at %s",
    async (path, expected) => {
      const fetcher = vi.fn(async () => receipt(["sitemap"]));
      const client = createInsightFlare({
        host: "https://example.com",
        siteId: "site",
        apiKey: "key",
        fetch: fetcher,
      });
      const origin = new Request(`https://docs.example.com${path}`, {
        headers: { "user-agent": request.userAgent },
      });
      const response = new Response(null, {
        headers: { "content-type": "application/octet-stream" },
      });

      expect(
        client.collectAIRequest(origin, response, { requestId: "sitemap" }),
      ).toBe(expected);
      await expect(client.shutdown()).resolves.toBe(true);
      expect(fetcher).toHaveBeenCalledTimes(Number(expected));
    },
  );
});
