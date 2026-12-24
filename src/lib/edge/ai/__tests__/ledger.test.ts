import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  type AiReservationInput,
  RESERVATION_TTL_MS,
} from "@/lib/edge/ai/ledger";
import { DurableSqlHarness } from "@/lib/edge/ingest/__tests__/v2-harness";
import { IngestDurableObject } from "@/lib/edge/ingest/durable-object";
import { readMigrationMarker } from "@/lib/edge/ingest/v2/migrate-v1";
import type { Env } from "@/lib/edge/types";

const START = Date.UTC(2026, 11, 24, 12);
const DAY = 86_400_000;

function createLedger() {
  const storage = new DurableSqlHarness();
  const idFromName = vi.fn();
  const object = new IngestDurableObject(
    {
      storage,
      id: { name: "ai-usage-ledger" },
    } as unknown as DurableObjectState,
    { INGEST_DO: { idFromName } } as unknown as Env,
  );
  return {
    storage,
    reserve: object.reserveAiUsage.bind(object),
    settle: object.settleAiUsage.bind(object),
    today: object.readAiUsage.bind(object),
  };
}
const input = (
  id: string,
  estimate: number,
  changes: Partial<AiReservationInput> = {},
): AiReservationInput => ({
  id,
  unit: "neurons",
  userId: "alice",
  feature: "chart_explanation",
  model: "model-a",
  estimate,
  dailyLimit: 100,
  userDailyLimit: 60,
  ...changes,
});

describe("AI usage ledger", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
  });
  afterEach(() => vi.useRealTimers());

  it("never starts the ingest engine of its instance", async () => {
    const ledger = createLedger();
    // The engine would read D1, which this environment does not have.
    await ledger.reserve(input("a", 5));
    await ledger.settle({ id: "a", amount: 5 });
    expect((await ledger.today("neurons")).usedNeurons).toBe(5);
    expect(readMigrationMarker(ledger.storage as never)).toBeNull();
    expect(await ledger.storage.getAlarm()).toBeNull();
  });

  it("counts running requests against both limits", async () => {
    const ledger = createLedger();
    expect(await ledger.reserve(input("a", 50))).toEqual({ ok: true });
    expect(await ledger.reserve(input("b", 11))).toEqual({
      ok: false,
      reason: "user_limit",
    });
    expect(await ledger.reserve(input("c", 50, { userId: "bob" }))).toEqual({
      ok: true,
    });
    expect(await ledger.reserve(input("d", 1, { userId: "carol" }))).toEqual({
      ok: false,
      reason: "daily_limit",
    });
    expect(await ledger.today("neurons")).toMatchObject({
      usedNeurons: 0,
      reservedNeurons: 100,
      entries: [],
    });
  });

  it("replaces a reservation with the real cost exactly once", async () => {
    const ledger = createLedger();
    await ledger.reserve(input("a", 50));
    await ledger.settle({
      id: "a",
      amount: 11.5,
      inputTokens: 700,
      outputTokens: 200,
    });
    await ledger.settle({ id: "a", amount: 40 });
    await ledger.settle({ id: "missing", amount: 40 });
    await ledger.reserve(input("b", 20));
    await ledger.settle({ id: "b", amount: 8 });
    expect(await ledger.today("neurons")).toEqual({
      day: "2026-12-24",
      usedNeurons: 19.5,
      reservedNeurons: 0,
      providerExhausted: false,
      entries: [
        {
          userId: "alice",
          feature: "chart_explanation",
          model: "model-a",
          neurons: 19.5,
          requests: 2,
        },
      ],
    });
  });

  it("charges the estimate when the cost is unknown or never reported", async () => {
    const ledger = createLedger();
    await ledger.reserve(input("a", 30));
    await ledger.settle({ id: "a", amount: null });
    await ledger.reserve(input("b", 25));
    vi.setSystemTime(START + RESERVATION_TTL_MS);
    expect(await ledger.today("neurons")).toMatchObject({
      usedNeurons: 55,
      reservedNeurons: 0,
    });
    // A late report cannot lower an expired reservation.
    await ledger.settle({ id: "b", amount: 1 });
    expect((await ledger.today("neurons")).usedNeurons).toBe(55);
  });

  it("stops for the day when the provider refuses, then starts again", async () => {
    const ledger = createLedger();
    await ledger.reserve(input("a", 10));
    await ledger.settle({ id: "a", amount: 0, providerExhausted: true });
    expect(await ledger.reserve(input("b", 10))).toEqual({
      ok: false,
      reason: "provider_exhausted",
    });
    expect((await ledger.today("neurons")).providerExhausted).toBe(true);
    vi.setSystemTime(START + DAY);
    expect(await ledger.reserve(input("c", 10))).toEqual({ ok: true });
    expect((await ledger.today("neurons")).usedNeurons).toBe(0);
  });

  it("rejects an estimate that would not count", async () => {
    const ledger = createLedger();
    await expect(ledger.reserve(input("a", 0))).rejects.toThrow(
      "invalid_ai_estimate",
    );
    await expect(ledger.reserve(input("a", Number.NaN))).rejects.toThrow(
      "invalid_ai_estimate",
    );
  });
});
