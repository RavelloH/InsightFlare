import { validateServerEvent } from "@insightflare/sdk-core/protocol";
import { parseStrictJsonObject } from "@insightflare/sdk-core/strict-json";
import { describe, expect, it } from "vitest";

import { ServerEventInputSchema } from "@/lib/api-v1/contract/dto/events";

const order = { orderId: "o1", amountMinor: 1999, currency: "USD" };
const refund = { ...order, refundId: "r1" };

function serverAccepts(event: Record<string, unknown>): boolean {
  const parsed = parseStrictJsonObject(JSON.stringify(event), {
    maxBytes: 65_536,
    maxNodes: 1_000,
    maxDepth: 12,
  });
  if (!parsed.ok) throw new Error(parsed.error);
  return validateServerEvent(parsed.value, {
    receivedAt: Date.parse("2026-12-23T08:00:00Z"),
    scopes: { write: true, systemWrite: true },
    numberToken: parsed.numberToken,
  }).ok;
}

describe("published server event contract", () => {
  it.each([
    [true, { name: "signup" }],
    [true, { name: "signup", properties: { plan: "pro" }, userId: "u1" }],
    [true, { name: "signup", occurredAt: "2026-12-22T08:00:00+08:00" }],
    [true, { name: "@purchase", properties: order, visitId: "v1" }],
    [true, { name: "@purchase", properties: order, visitId: null }],
    [true, { name: "@purchase", properties: { ...order, kind: "renewal" } }],
    [true, { name: "@purchase", properties: { ...order, coupon: "X" } }],
    [true, { name: "@refund", properties: refund }],
    [false, { name: "" }],
    [false, { name: "@unknown" }],
    [false, { name: "signup", visitId: "" }],
    [false, { name: "signup", occurredAt: "yesterday" }],
    [false, { name: "@purchase" }],
    [false, { name: "@purchase", properties: { ...order, kind: "trial" } }],
    [false, { name: "@purchase", properties: { ...order, amountMinor: -1 } }],
    [false, { name: "@purchase", properties: { ...order, amountMinor: 1.5 } }],
    [false, { name: "@purchase", properties: { ...order, currency: "usd" } }],
    [false, { name: "@refund", properties: order }],
    [false, { name: "@refund", properties: { ...refund, amountMinor: 0 } }],
  ])("agrees with the server: %s %j", (expected, fields) => {
    const event = { eventId: "e1", ...fields };
    expect(ServerEventInputSchema.safeParse(event).success).toBe(expected);
    expect(serverAccepts(event)).toBe(expected);
  });
});
