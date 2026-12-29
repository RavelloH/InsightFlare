import { afterAll, describe, expect, it, vi } from "vitest";

import { generateDemoEventRecordDetail } from "@/lib/demo/realtime/events";
import { createDemoCustomEventFacts } from "@/lib/demo/realtime/events-facts";
import { generateDemoSessionDetail } from "@/lib/demo/realtime/journeys";
import { generateDemoRevenueOrders } from "@/lib/demo/realtime/revenue";
import type { DemoVisitFact } from "@/lib/demo/realtime/types";
import type { RevenueOrder } from "@/lib/revenue/report";

describe("demo event record timestamps", () => {
  it("uses integer milliseconds for strict list refresh", () => {
    const visit = {
      visitId: "v",
      eventType: "signup",
      startedAt: 1234.567,
      durationMs: 3000,
    } as DemoVisitFact;
    const [event] = createDemoCustomEventFacts([visit]);
    expect(event.occurredAt).toBe(2234);
    expect(event.receivedAt).toBe(2354);
    expect(Number.isSafeInteger(event.occurredAt)).toBe(true);
  });
});

describe("orders outside the revenue page", () => {
  const to = Date.UTC(2026, 11, 20);
  // The demo data changes every day, and on some days no order lacks a visit.
  vi.useFakeTimers({ now: to, toFake: ["Date"] });
  afterAll(() => vi.useRealTimers());
  const window = { from: to - 7 * 86_400_000, to };
  const siteId = "demo-site-002";
  const orders = (
    generateDemoRevenueOrders(siteId, {
      ...window,
      currency: "USD",
      limit: 200,
    }) as { data: { items: RevenueOrder[] } }
  ).data.items;
  const detailOf = (eventId: string) =>
    generateDemoEventRecordDetail(siteId, { ...window, eventId }).data as {
      context: Record<string, unknown>;
      eventData: Record<string, unknown>;
    };

  it("lists an order in its session and shows its extra properties", () => {
    // A session at an edge of the window has events outside it, which the list
    // leaves out, so take one from inside.
    const order = orders.find(
      (item) =>
        item.identity === "visit" &&
        item.occurredAt > window.from + 86_400_000 &&
        item.occurredAt < window.to - 86_400_000,
    )!;
    const { events, session } = generateDemoSessionDetail(siteId, {
      ...window,
      sessionId: order.sessionId!,
    }).data as {
      events: { id: string; kind: string; eventType: string }[];
      session: { events: number };
    };
    expect(events).toContainEqual(
      expect.objectContaining({ id: order.eventId, eventType: "@purchase" }),
    );
    expect(session.events).toBe(
      events.filter((event) => event.kind === "custom").length,
    );
    const { eventData, context } = detailOf(order.eventId);
    expect(eventData).toMatchObject({
      orderId: order.orderId,
      productId: expect.any(String),
    });
    expect(context.sessionId).toBe(order.sessionId);
  });

  it("shows no visit for an order without one", () => {
    const order = orders.find((item) => item.identity !== "visit")!;
    expect(detailOf(order.eventId).context).toMatchObject({
      sessionId: "",
      visitorId: "",
      country: "",
      startedAt: null,
    });
  });
});
