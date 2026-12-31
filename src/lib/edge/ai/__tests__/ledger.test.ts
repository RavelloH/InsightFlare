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

function createLedger(storage = new DurableSqlHarness()) {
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
    expect(await ledger.history("neurons", 1)).toMatchObject({
      used: 0,
      reserved: 100,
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
    expect(await ledger.history("neurons", 1)).toEqual({
      days: 1,
      lastDay: "2026-12-24",
      points: [
        {
          day: "2026-12-24",
          feature: "chart_explanation",
          amount: 19.5,
          requests: 2,
        },
      ],
      used: 19.5,
      reserved: 0,
      providerExhausted: false,
      entries: [
        {
          userId: "alice",
          feature: "chart_explanation",
          model: "model-a",
          amount: 19.5,
          inputTokens: 700,
          cachedTokens: 0,
          outputTokens: 200,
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
    expect(await ledger.history("neurons", 1)).toMatchObject({
      used: 55,
      reserved: 0,
    });
    // A late report cannot lower an expired reservation.
    await ledger.settle({ id: "b", amount: 1 });
    expect((await ledger.history("neurons", 1)).used).toBe(55);
  });

  it("stops for the day when the provider refuses, then starts again", async () => {
    const ledger = createLedger();
    await ledger.reserve(input("a", 10));
    await ledger.settle({ id: "a", amount: 0, providerExhausted: true });
    expect(await ledger.reserve(input("b", 10))).toEqual({
      ok: false,
      reason: "provider_exhausted",
    });
    expect((await ledger.history("neurons", 1)).providerExhausted).toBe(true);
    vi.setSystemTime(START + DAY);
    expect(await ledger.reserve(input("c", 10))).toEqual({ ok: true });
    expect((await ledger.history("neurons", 1)).used).toBe(0);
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
    expect(await ledger.history("neurons", 1)).toMatchObject({
      lastDay: "2026-12-24",
      points: [
        {
          day: "2026-12-24",
          feature: "chart_explanation",
          amount: 9,
          requests: 2,
        },
      ],
      entries: [{ amount: 9, requests: 2 }],
    });
    // Days are added up for each user, feature and model.
    expect((await ledger.history("neurons", 30)).entries).toMatchObject([
      { amount: 12, requests: 3 },
    ]);
    expect(await days(30)).toEqual(["2026-11-25", "2026-12-24"]);
    expect(await days(400)).toHaveLength(4);

    expect(await ledger.prune(30)).toBe(2);
    expect(await days(400)).toEqual(["2026-11-25", "2026-12-24"]);
    expect(await ledger.prune(1)).toBe(1);
    expect((await ledger.history("neurons", 1)).used).toBe(9);
  });

  it("keeps tokens apart from neurons and counts cached input", async () => {
    const ledger = createLedger();
    await ledger.reserve(input("a", 60));
    expect(await ledger.reserve(input("b", 60, { unit: "tokens" }))).toEqual({
      ok: true,
    });
    await ledger.settle({
      id: "b",
      amount: 50,
      inputTokens: 40,
      cachedTokens: 30,
      outputTokens: 10,
    });
    expect(await ledger.history("tokens", 1)).toMatchObject({
      used: 50,
      reserved: 0,
      entries: [
        { amount: 50, inputTokens: 40, cachedTokens: 30, outputTokens: 10 },
      ],
    });
    expect(await ledger.history("neurons", 1)).toMatchObject({
      used: 0,
      reserved: 60,
    });
    vi.setSystemTime(START + DAY);
    await ledger.reserve(input("c", 60, { unit: "tokens", userId: "other" }));
    await ledger.settle({ id: "c", amount: 55, inputTokens: 45 });
    await ledger.reserve(input("d", 20, { unit: "tokens" }));
    await ledger.settle({
      id: "d",
      amount: 20,
      inputTokens: 15,
      cachedTokens: 5,
      outputTokens: 5,
    });
    expect((await ledger.history("tokens", 2)).entries).toMatchObject([
      { amount: 70, inputTokens: 55, cachedTokens: 35, requests: 2 },
      { userId: "other", amount: 55, cachedTokens: 0, requests: 1 },
    ]);
  });

  it("adds up cached input and deletes it with the usage", async () => {
    const storage = new DurableSqlHarness();
    const ledger = createLedger(storage);
    for (const id of ["a", "b"]) {
      await ledger.reserve(input(id, 10));
      await ledger.settle({ id, amount: 1, inputTokens: 9, cachedTokens: 4 });
    }
    expect((await ledger.history("neurons", 1)).entries).toMatchObject([
      { inputTokens: 18, cachedTokens: 8, requests: 2 },
    ]);
    vi.setSystemTime(START + 2 * DAY);
    expect(await ledger.prune(1)).toBe(1);
    expect(
      storage.sql.exec("SELECT * FROM cached_input").toArray(),
    ).toHaveLength(0);
  });

  it("leaves the usage table as the version before it wrote it", async () => {
    const storage = new DurableSqlHarness();
    createLedger(storage);
    storage.sql.exec(
      "INSERT INTO usage VALUES ('2026-12-24', 'neurons', 'alice', 'chart_explanation', 'model-a', 5, 7, 2, 1)",
    );
    expect((await createLedger(storage).history("neurons", 1)).entries).toEqual(
      [
        {
          userId: "alice",
          feature: "chart_explanation",
          model: "model-a",
          amount: 5,
          inputTokens: 7,
          cachedTokens: 0,
          outputTokens: 2,
          requests: 1,
        },
      ],
    );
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
