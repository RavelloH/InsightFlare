import {
  currencyExponent,
  isRevenueCurrency,
} from "@insightflare/sdk-core/currencies";
import {
  businessFingerprint,
  businessKey,
  canonicalEventPayload,
  type EventEnvelopeV1,
  isEventEnvelopeV1,
  isReservedEventName,
  jsonNodeCount,
  SERVER_EVENT_LIMITS,
  systemEventId,
  validateServerEvent,
} from "@insightflare/sdk-core/protocol";
import { parseStrictJsonObject } from "@insightflare/sdk-core/strict-json";
import { describe, expect, it } from "vitest";

const NOW = 1_800_000_000_000;

function validate(text: string, systemAllowed = true) {
  const parsed = parseStrictJsonObject(text, {
    maxBytes: 1 << 20,
    maxNodes: 10_000,
    maxDepth: 12,
  });
  if (!parsed.ok) throw new Error(parsed.error);
  return validateServerEvent(parsed.value, {
    receivedAt: NOW,
    scopes: { write: true, systemWrite: systemAllowed },
    numberToken: parsed.numberToken,
    traceId: "trace",
  });
}

describe("event protocol v1", () => {
  it("builds a canonical server envelope preserving member order", () => {
    const result = validate(
      '{"eventId":"e1","name":"signup","userId":"u1","properties":{"b":1,"a":[true,null]}}',
    );
    expect(result).toEqual({
      ok: true,
      envelope: {
        v: 1,
        eventId: "e1",
        name: "signup",
        systemId: null,
        properties: '{"b":1,"a":[true,null]}',
        nodeCount: 5,
        payloadBytes: 23,
        occurredAt: NOW,
        receivedAt: NOW,
        sequence: null,
        source: "server",
        visitId: null,
        sessionId: null,
        visitorId: null,
        userId: "u1",
        traceId: "trace",
      },
    });
    const noProps = validate('{"eventId":"e2","name":"x","visitId":"v1"}');
    expect(noProps.ok && noProps.envelope).toMatchObject({
      properties: "{}",
      nodeCount: 1,
      visitId: "v1",
    });
  });

  it("accepts millisecond and ISO occurredAt within the clock window", () => {
    expect(
      validate(`{"eventId":"e","name":"x","occurredAt":${NOW - 1000}}`),
    ).toMatchObject({ ok: true, envelope: { occurredAt: NOW - 1000 } });
    const iso = new Date(NOW - 60_000).toISOString();
    expect(
      validate(`{"eventId":"e","name":"x","occurredAt":"${iso}"}`),
    ).toMatchObject({ ok: true, envelope: { occurredAt: NOW - 60_000 } });
    for (const occurredAt of [
      `${NOW - SERVER_EVENT_LIMITS.maxPastMs - 1}`,
      `${NOW + SERVER_EVENT_LIMITS.maxFutureMs + 1}`,
    ])
      expect(
        validate(`{"eventId":"e","name":"x","occurredAt":${occurredAt}}`),
      ).toEqual({ ok: false, error: "occurred_at_out_of_range" });
    for (const occurredAt of ['"yesterday"', "1.5", "-1", "true"])
      expect(
        validate(`{"eventId":"e","name":"x","occurredAt":${occurredAt}}`),
      ).toEqual({ ok: false, error: "invalid_occurred_at" });
  });

  it.each([
    ['{"name":"x"}', "invalid_event_id"],
    [`{"eventId":"${"e".repeat(129)}","name":"x"}`, "invalid_event_id"],
    ['{"eventId":"e","name":""}', "invalid_event_name"],
    ['{"eventId":"e","name":" padded"}', "invalid_event_name"],
    ['{"eventId":"e","name":"@custom"}', "reserved_event_name"],
    [
      '{"eventId":"e","name":"x","visitId":"v","userId":"u"}',
      "invalid_identity",
    ],
    ['{"eventId":"e","name":"x","sessionId":""}', "invalid_identity"],
    ['{"eventId":"e","name":"x","properties":[]}', "invalid_properties"],
    ['{"eventId":"e","name":"x","properties":null}', "invalid_properties"],
  ])("rejects %s", (text, error) => {
    expect(validate(text)).toEqual({ ok: false, error });
  });

  it("rejects non-object events", () => {
    for (const event of [[], null, "x"])
      expect(
        validateServerEvent(event, {
          receivedAt: NOW,
          scopes: { write: true, systemWrite: true },
          numberToken: () => undefined,
        }),
      ).toEqual({ ok: false, error: "invalid_event" });
  });

  it("bounds property size and depth", () => {
    const wide = JSON.stringify(
      Object.fromEntries(
        Array.from(
          { length: SERVER_EVENT_LIMITS.maxPropertiesNodes },
          (_, i) => [`k${i}`, i],
        ),
      ),
    );
    expect(validate(`{"eventId":"e","name":"x","properties":${wide}}`)).toEqual(
      { ok: false, error: "properties_too_large" },
    );
    const deep = '{"a":'.repeat(10) + "1" + "}".repeat(10);
    expect(validate(`{"eventId":"e","name":"x","properties":${deep}}`)).toEqual(
      { ok: false, error: "properties_too_large" },
    );
    const big = JSON.stringify({
      s: "x".repeat(SERVER_EVENT_LIMITS.maxPropertiesBytes),
    });
    expect(validate(`{"eventId":"e","name":"x","properties":${big}}`)).toEqual({
      ok: false,
      error: "properties_too_large",
    });
  });

  it("validates purchase and refund contracts on the original amount token", () => {
    const purchase = (props: string, allowed = true) =>
      validate(
        `{"eventId":"p","name":"@purchase","properties":${props}}`,
        allowed,
      );
    expect(
      purchase('{"orderId":"o1","amountMinor":19900,"currency":"CNY"}'),
    ).toMatchObject({
      ok: true,
      envelope: { systemId: -1, name: "@purchase" },
    });
    expect(
      purchase('{"orderId":"o1","amountMinor":0,"currency":"JPY"}'),
    ).toMatchObject({ ok: true });
    expect(
      purchase('{"orderId":"o1","amountMinor":1,"currency":"USD"}', false),
    ).toEqual({ ok: false, error: "system_event_forbidden" });
    for (const props of [
      '{"orderId":"o1","amountMinor":1e2,"currency":"USD"}',
      '{"orderId":"o1","amountMinor":100.0,"currency":"USD"}',
      '{"orderId":"o1","amountMinor":9007199254740993,"currency":"USD"}',
      '{"orderId":"o1","amountMinor":-1,"currency":"USD"}',
      '{"orderId":"o1","amountMinor":"100","currency":"USD"}',
      '{"orderId":"o1","amountMinor":1,"currency":"usd"}',
      '{"orderId":"o1","amountMinor":1,"currency":"RMB"}',
      '{"orderId":"","amountMinor":1,"currency":"USD"}',
      '{"amountMinor":1,"currency":"USD"}',
    ])
      expect(purchase(props)).toEqual({
        ok: false,
        error: "invalid_system_properties",
      });
    const withKind = (kind: string) =>
      purchase(
        `{"orderId":"o1","amountMinor":1,"currency":"USD","kind":${kind}}`,
      );
    for (const kind of ['"one_time"', '"initial"', '"renewal"'])
      expect(withKind(kind)).toMatchObject({ ok: true });
    for (const kind of ['"Renewal"', '"subscription"', '""', "null", "1"])
      expect(withKind(kind)).toEqual({
        ok: false,
        error: "invalid_system_properties",
      });
    const refund = (props: string) =>
      validate(`{"eventId":"r","name":"@refund","properties":${props}}`);
    expect(
      refund(
        '{"refundId":"r1","orderId":"o1","amountMinor":500,"currency":"KWD"}',
      ),
    ).toMatchObject({ ok: true, envelope: { systemId: -2 } });
    expect(
      refund(
        '{"refundId":"r1","orderId":"o1","amountMinor":0,"currency":"USD"}',
      ),
    ).toEqual({ ok: false, error: "invalid_system_properties" });
    expect(refund('{"orderId":"o1","amountMinor":5,"currency":"USD"}')).toEqual(
      { ok: false, error: "invalid_system_properties" },
    );
  });

  it("derives business identity and immutable fingerprints", () => {
    const purchase = { orderId: "o", amountMinor: 1, currency: "USD", x: 1 };
    const refund = { ...purchase, refundId: "r" };
    expect(businessKey(-1, purchase)).toBe("o");
    expect(businessKey(-2, refund)).toBe("r");
    expect(businessKey(null, purchase)).toBeNull();
    expect(businessKey(-1, { orderId: 1 })).toBeNull();
    expect(businessKey(-2, { refundId: 1 })).toBeNull();
    expect(businessFingerprint(-1, purchase)).toBe(
      businessFingerprint(-1, { ...purchase, x: 2 }),
    );
    expect(businessFingerprint(-1, purchase)).not.toBe(
      businessFingerprint(-1, { ...purchase, amountMinor: 2 }),
    );
    expect(businessFingerprint(-2, refund)).toBe('["r","o",1,"USD"]');
    expect(businessFingerprint(null, purchase)).toBeNull();
  });

  it("names, nodes, canonical payloads and currencies", () => {
    expect(systemEventId("@purchase")).toBe(-1);
    expect(systemEventId("@refund")).toBe(-2);
    expect(systemEventId("@toString")).toBeNull();
    expect(isReservedEventName("@x")).toBe(true);
    expect(isReservedEventName("x@")).toBe(false);
    expect(jsonNodeCount({ a: [1, { b: null }], c: "x" })).toBe(6);
    expect(canonicalEventPayload('{ "é" : [1, 2] }')).toEqual({
      json: '{"é":[1,2]}',
      nodeCount: 4,
      payloadBytes: 12,
    });
    expect(() => canonicalEventPayload("[]")).toThrow(
      "event_payload_not_object",
    );
    expect(isRevenueCurrency("EUR")).toBe(true);
    expect(isRevenueCurrency("XAU")).toBe(false);
    expect(isRevenueCurrency(1)).toBe(false);
    expect(currencyExponent("JPY")).toBe(0);
    expect(currencyExponent("USD")).toBe(2);
    expect(currencyExponent("BHD")).toBe(3);
    expect(currencyExponent("CLF")).toBe(4);
    expect(currencyExponent("XXX")).toBeNull();
  });

  it("checks envelopes crossing the Worker to LogDO boundary", () => {
    const ok = validate(
      '{"eventId":"p","name":"@purchase","properties":{"orderId":"o","amountMinor":1,"currency":"USD"}}',
    );
    if (!ok.ok) throw new Error(ok.error);
    const envelope: EventEnvelopeV1 = ok.envelope;
    expect(isEventEnvelopeV1(envelope)).toBe(true);
    expect(isEventEnvelopeV1({ ...envelope, source: "browser" })).toBe(false);
    expect(isEventEnvelopeV1({ ...envelope, systemId: -2 })).toBe(false);
    expect(isEventEnvelopeV1({ ...envelope, systemId: null })).toBe(false);
    expect(
      isEventEnvelopeV1({ ...envelope, name: "click", systemId: null }),
    ).toBe(true);
    for (const patch of [
      { v: 2 },
      { eventId: "" },
      { nodeCount: 0 },
      { occurredAt: 1.5 },
      { sequence: "1" },
      { source: "internal" },
      { visitId: "v", userId: "u" },
      { userId: "" },
    ])
      expect(isEventEnvelopeV1({ ...envelope, ...patch })).toBe(false);
    expect(isEventEnvelopeV1(null)).toBe(false);
    expect(isEventEnvelopeV1("x")).toBe(false);
  });
});
