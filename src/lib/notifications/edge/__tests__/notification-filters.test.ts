import { describe, expect, it } from "vitest";

import type { Env } from "@/lib/edge/types";
import { takeConnectionTestTurn } from "@/lib/notifications/edge/test-limit";
import {
  filtersForWrite,
  passesFilters,
  readFilter,
} from "@/lib/notifications/filters";

describe("notification filters", () => {
  it("tells everything, nothing and unreadable apart", () => {
    expect(readFilter(undefined)).toBeNull();
    expect(readFilter(null)).toBeNull();
    expect(readFilter([])).toEqual([]);
    expect(readFilter("report")).toEqual([]);
    expect(readFilter([1])).toEqual([]);
    expect(filtersForWrite({})).toEqual({});
    expect(filtersForWrite({ types: null })).toEqual({ types: null });
    expect(() => filtersForWrite({ severities: {} })).toThrow("severities");
  });

  it("does not widen a list for what comes later", () => {
    const everything = { types: null, severities: null };
    const chosen = { types: ["report"], severities: ["warning"] };
    expect(passesFilters(everything, "from-later", "critical")).toBe(true);
    expect(passesFilters(chosen, "report", "warning")).toBe(true);
    expect(passesFilters(chosen, "report", "info")).toBe(false);
    expect(passesFilters(chosen, "from-later", "warning")).toBe(false);
    // Somebody asked for a test.
    expect(passesFilters(chosen, "test", "info")).toBe(true);
  });
});

describe("the limit on connection tests", () => {
  const kv = () => {
    const values = new Map<string, string>();
    return {
      SITE_SETTINGS_KV: {
        get: async (key: string) => values.get(key) ?? null,
        put: async (key: string, value: string) => void values.set(key, value),
      },
    } as unknown as Env;
  };
  const ask = (
    env: Env,
    userId: string,
    teamId: string | null,
    target: string,
  ) => takeConnectionTestTurn(env, { userId, teamId, target });

  it("counts the target, whoever asks", async () => {
    const env = kv();
    expect(await ask(env, "a", "t", "one")).toBe(true);
    expect(await ask(env, "b", "u", "one")).toBe(false);
  });

  it.each([
    ["a person", 5, () => "a", (index: number) => `t${index}`],
    ["a team", 10, (index: number) => `u${index}`, () => "t"],
    ["the instance", 30, (index: number) => `u${index}`, () => null],
  ])("counts %s across targets", async (_of, most, user, team) => {
    const env = kv();
    for (let index = 0; index < most; index += 1) {
      expect(await ask(env, user(index), team(index), `x${index}`)).toBe(true);
    }
    expect(await ask(env, user(most), team(most), "another")).toBe(false);
  });
});
