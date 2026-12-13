import { describe, expect, it, vi } from "vitest";

import {
  countJsonScalars,
  readCustomEventDetail,
  readCustomEventsForVisit,
  readCustomEventVisitId,
} from "@/lib/edge/analytics/providers/d1/internal/custom-event-read";
import type { Env } from "@/lib/edge/types";
interface MockStatement {
  bind: ReturnType<typeof vi.fn>;
  all?: ReturnType<typeof vi.fn>;
  first?: ReturnType<typeof vi.fn>;
}
function statement(input: { all?: unknown[]; first?: unknown }): MockStatement {
  const stmt: MockStatement = {
    bind: vi.fn(function (this: MockStatement) {
      return this;
    }),
  };
  if ("all" in input) {
    stmt.all = vi.fn().mockResolvedValue({ results: input.all });
  }
  if ("first" in input) {
    stmt.first = vi.fn().mockResolvedValue(input.first);
  }
  return stmt;
}
function envWithStatements(statements: MockStatement[]): {
  env: Env;
  prepare: ReturnType<typeof vi.fn>;
} {
  let index = 0;
  const prepare = vi.fn(() => statements[index++]);
  return {
    env: {
      DB: { prepare } as unknown as D1Database,
    } as Env,
    prepare,
  };
}
describe("custom event read helpers", () => {
  it("reads M3 event list items, counts scalar values and clamps limits", async () => {
    const listStatement = statement({
      all: [
        {
          eventId: "event-1",
          visitId: "visit-1",
          eventName: "signup",
          system: 0,
          occurredAt: "100",
          receivedAt: 110,
          sequence: "2",
          nodeCount: "5",
          propertiesJson: '{"a":1,"b":[true,null],"c":{"d":"x"},"e":{}}',
        },
        {
          eventId: "event-2",
          visitId: null,
          eventName: "@purchase",
          system: 1,
          occurredAt: 120,
          receivedAt: 121,
          sequence: null,
          nodeCount: 4,
          propertiesJson:
            '{"orderId":"o-1","amountMinor":100,"currency":"USD"}',
        },
      ],
    });
    const { env, prepare } = envWithStatements([listStatement]);

    await expect(
      readCustomEventsForVisit(env, "site-1", "visit-1", 999),
    ).resolves.toEqual([
      {
        eventId: "event-1",
        visitId: "visit-1",
        eventName: "signup",
        system: false,
        occurredAt: 100,
        receivedAt: 110,
        sequence: 2,
        nodeCount: 5,
        valueCount: 4,
      },
      {
        eventId: "event-2",
        visitId: null,
        eventName: "@purchase",
        system: true,
        occurredAt: 120,
        receivedAt: 121,
        sequence: null,
        nodeCount: 4,
        valueCount: 3,
      },
    ]);
    expect(String(prepare.mock.calls[0]?.[0])).toContain("FROM events ce");
    expect(listStatement.bind).toHaveBeenCalledWith("site-1", "visit-1", 500);
  });

  it("clamps fractional and non-positive list limits to one", async () => {
    const fractionalStatement = statement({ all: [] });
    const zeroStatement = statement({ all: [] });
    const { env } = envWithStatements([fractionalStatement, zeroStatement]);

    await readCustomEventsForVisit(env, "site-1", "visit-1", 1.9);
    await readCustomEventsForVisit(env, "site-1", "visit-1", 0);

    expect(fractionalStatement.bind).toHaveBeenCalledWith(
      "site-1",
      "visit-1",
      1,
    );
    expect(zeroStatement.bind).toHaveBeenCalledWith("site-1", "visit-1", 1);
  });

  it("uses empty and zero fallbacks for missing columns and invalid payloads", async () => {
    const listStatement = statement({
      all: [
        {
          eventId: null,
          visitId: undefined,
          eventName: null,
          system: null,
          occurredAt: null,
          receivedAt: undefined,
          sequence: null,
          nodeCount: undefined,
          propertiesJson: "not json",
        },
        {
          eventId: "array",
          visitId: "v",
          eventName: "x",
          system: 0,
          occurredAt: 1,
          receivedAt: 1,
          sequence: 0,
          nodeCount: 1,
          propertiesJson: "[1,2]",
        },
      ],
    });
    const { env } = envWithStatements([listStatement]);

    const rows = await readCustomEventsForVisit(env, "site-1", "visit-1");
    expect(rows[0]).toEqual({
      eventId: "",
      visitId: null,
      eventName: "",
      system: false,
      occurredAt: 0,
      receivedAt: 0,
      sequence: null,
      nodeCount: 0,
      valueCount: 0,
    });
    expect(rows[1]).toMatchObject({ sequence: 0, valueCount: 0 });
    expect(listStatement.bind).toHaveBeenCalledWith("site-1", "visit-1", 100);
  });

  it("reads the visit id for an event, including standalone events", async () => {
    const hit = statement({ first: { visitId: "visit-1" } });
    const standalone = statement({ first: { visitId: null } });
    const miss = statement({ first: null });
    const { env } = envWithStatements([hit, standalone, miss]);

    await expect(
      readCustomEventVisitId(env, "site-1", "event-1"),
    ).resolves.toBe("visit-1");
    await expect(
      readCustomEventVisitId(env, "site-1", "server-event"),
    ).resolves.toBe(null);
    await expect(
      readCustomEventVisitId(env, "site-1", "missing"),
    ).resolves.toBe(null);
    expect(hit.bind).toHaveBeenCalledWith("site-1", "event-1");
    expect(miss.bind).toHaveBeenCalledWith("site-1", "missing");
  });

  it("returns null when an event detail row is absent", async () => {
    const detailStatement = statement({ first: null });
    const { env, prepare } = envWithStatements([detailStatement]);

    await expect(readCustomEventDetail(env, "site-1", "missing")).resolves.toBe(
      null,
    );
    expect(prepare).toHaveBeenCalledTimes(1);
  });

  it("parses properties_json directly, keeping special keys as own data", async () => {
    const detailStatement = statement({
      first: {
        eventId: "event-1",
        siteId: "site-1",
        visitId: "visit-1",
        eventName: "signup",
        system: 0,
        occurredAt: 100,
        receivedAt: 110,
        sequence: 2,
        nodeCount: 7,
        propertiesJson:
          '{"__proto__":{"x":1},"constructor":"c","items":[{"sku":"A"},null]}',
      },
    });
    const { env, prepare } = envWithStatements([detailStatement]);

    const detail = await readCustomEventDetail(env, "site-1", "event-1");
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(detail).toMatchObject({
      eventId: "event-1",
      siteId: "site-1",
      visitId: "visit-1",
      system: false,
      nodeCount: 7,
      valueCount: 4,
    });
    const data = detail?.eventData as Record<string, unknown>;
    expect(Object.prototype.hasOwnProperty.call(data, "__proto__")).toBe(true);
    expect(Object.getPrototypeOf(data)).toBe(Object.prototype);
    expect(JSON.stringify(data)).toBe(
      '{"__proto__":{"x":1},"constructor":"c","items":[{"sku":"A"},null]}',
    );
    expect(detailStatement.bind).toHaveBeenCalledWith("site-1", "event-1");
  });

  it("counts JSON scalar nodes the way legacy value_count did", () => {
    expect(countJsonScalars({})).toBe(0);
    expect(countJsonScalars({ a: [], b: {} })).toBe(0);
    expect(countJsonScalars({ a: [1, [2, { c: null }]], d: false })).toBe(4);
  });
});
