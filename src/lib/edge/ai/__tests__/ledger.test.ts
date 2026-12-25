import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  type AiReservationInput,
  AiUsageLedger,
  RESERVATION_TTL_MS,
} from "@/lib/edge/ai/ledger";
import { DurableSqlHarness } from "@/lib/edge/ingest/__tests__/v2-harness";
import type { Env } from "@/lib/edge/types";

const START = Date.UTC(2026, 11, 24, 12);
const DAY = 86_400_000;

function createLedger() {
  const storage = new DurableSqlHarness();
  return new AiUsageLedger(
    { storage } as unknown as DurableObjectState,
    {} as Env,
  );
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

  it("lists daily totals and deletes only the days past the retention", async () => {
    const ledger = createLedger();
    const spend = async (daysAgo: number, id: string, amount: number) => {
      vi.setSystemTime(START - daysAgo * DAY);
      await ledger.reserve(input(id, 10));
      await ledger.settle({ id, amount });
    };
    await spend(200, "old", 1);
    await spend(30, "month", 2);
    await spend(29, "recent", 3);
    await spend(0, "today", 4);
    await spend(0, "again", 5);
    const days = async (range: number) =>
      (await ledger.history("neurons", range)).points.map((point) => point.day);
    expect(await ledger.history("neurons", 1)).toEqual({
      today: "2026-12-24",
      points: [{ day: "2026-12-24", neurons: 9, requests: 2 }],
    });
    expect(await days(30)).toEqual(["2026-11-25", "2026-12-24"]);
    expect(await days(400)).toHaveLength(4);

    expect(await ledger.prune(30)).toBe(2);
    expect(await days(400)).toEqual(["2026-11-25", "2026-12-24"]);
    expect(await ledger.prune(1)).toBe(1);
    expect((await ledger.today("neurons")).usedNeurons).toBe(9);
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
