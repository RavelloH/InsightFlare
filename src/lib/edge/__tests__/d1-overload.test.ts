import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createSessionToken,
  requireSession,
} from "@/lib/edge/auth/session-auth";
import {
  createInvocationLogger,
  runWithInvocationLogger,
} from "@/lib/edge/observability/logger";
import {
  createAccessDatabaseClient,
  isD1Overload,
  retryD1Overload,
  writeLastUsed,
} from "@/lib/edge/runtime/d1-overload";
import type { Env } from "@/lib/edge/types";

const overload = () =>
  new Error(
    "D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.",
  );

describe("D1 overload retry", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  /** Runs the action to its end and returns how long it waited. */
  async function timed<T>(action: () => Promise<T>) {
    const start = Date.now();
    const result = action().then(
      (value) => ({ value, error: undefined, ms: Date.now() - start }),
      (error: unknown) => ({ value: undefined, error, ms: Date.now() - start }),
    );
    await vi.runAllTimersAsync();
    return result;
  }

  it("recognizes only refusals because of overload", () => {
    expect(isD1Overload(overload())).toBe(true);
    expect(isD1Overload(new Error("query failed", { cause: overload() }))).toBe(
      true,
    );
    expect(
      isD1Overload(
        new Error("D1 DB is overloaded. Requests queued for too long."),
      ),
    ).toBe(true);
    expect(isD1Overload(new Error("D1_ERROR: no such table: users"))).toBe(
      false,
    );
    expect(isD1Overload("D1 DB is overloaded")).toBe(false);
  });

  it("repeats a refused read after a short wait", async () => {
    const read = vi
      .fn()
      .mockRejectedValueOnce(overload())
      .mockRejectedValueOnce(overload())
      .mockResolvedValue("row");
    const { value, ms } = await timed(() => retryD1Overload(read));
    expect(value).toBe("row");
    expect(read).toHaveBeenCalledTimes(3);
    expect(ms).toBeGreaterThanOrEqual(1_500);
    expect(ms).toBeLessThanOrEqual(2_500);
  });

  it.each([0, 0.5, 0.999])(
    "gives up after three repetitions and six seconds (random %s)",
    async (random) => {
      vi.spyOn(Math, "random").mockReturnValue(random);
      const error = overload();
      const read = vi.fn().mockRejectedValue(error);
      const result = await timed(() => retryD1Overload(read));
      expect(result.error).toBe(error);
      expect(read).toHaveBeenCalledTimes(4);
      expect(result.ms).toBeLessThanOrEqual(6_000);
    },
  );

  it("throws every other error at once", async () => {
    const error = new Error("D1_ERROR: no such table: users");
    const read = vi.fn().mockRejectedValue(error);
    const result = await timed(() => retryD1Overload(read));
    expect(result).toMatchObject({ error, ms: 0 });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("shares the waiting time among the reads of an invocation", async () => {
    const read = vi.fn().mockRejectedValue(overload());
    const run = () => {
      const logger = createInvocationLogger({
        source: "worker",
        trigger: "request",
      });
      return timed(() =>
        runWithInvocationLogger(logger, async () => {
          for (let index = 0; index < 5; index += 1)
            await retryD1Overload(read).catch(() => undefined);
        }),
      );
    };
    expect((await run()).ms).toBeLessThanOrEqual(6_000);
    // The next invocation has its own time.
    read.mockReset().mockRejectedValueOnce(overload()).mockResolvedValue(1);
    expect((await run()).ms).toBeGreaterThan(0);
  });

  it("keeps the first deadline when parallel reads are refused later", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.999);
    const logger = createInvocationLogger({
      source: "worker",
      trigger: "request",
    });
    const early = vi.fn().mockRejectedValue(overload());
    const late = vi.fn(
      () =>
        new Promise((_resolve, reject) =>
          setTimeout(() => reject(overload()), 2_000),
        ),
    );
    const { ms } = await timed(() =>
      runWithInvocationLogger(logger, () =>
        Promise.allSettled([retryD1Overload(early), retryD1Overload(late)]),
      ),
    );
    // No wait goes past 6 s, and the last try itself takes 2 s.
    expect(ms).toBeLessThanOrEqual(8_000);
  });

  it("sends writes only once", async () => {
    const run = vi.fn().mockRejectedValue(overload());
    const batch = vi.fn().mockRejectedValue(overload());
    const all = vi
      .fn()
      .mockRejectedValueOnce(overload())
      .mockResolvedValue({ results: [] });
    const statement = { run, all, bind: () => statement };
    const client = createAccessDatabaseClient({
      prepare: () => statement,
      batch,
    } as unknown as D1Database);
    const query = { sql: "SELECT 1", bindings: [] } as never;
    expect((await timed(() => client.run(query))).error).toBeDefined();
    expect((await timed(() => client.batch([query]))).error).toBeDefined();
    expect(run).toHaveBeenCalledTimes(1);
    expect(batch).toHaveBeenCalledTimes(1);
    expect((await timed(() => client.all(query))).value).toEqual({
      results: [],
    });
    expect(all).toHaveBeenCalledTimes(2);
  });

  it("keeps the session of a user while D1 is overloaded", async () => {
    // Signing the token needs real time.
    vi.useRealTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    const user = {
      id: "user-1",
      username: "ada",
      name: "Ada",
      systemRole: "admin" as const,
      passwordHash: "hash",
    };
    const first = vi
      .fn()
      .mockRejectedValueOnce(overload())
      .mockResolvedValue(user);
    const statement = { first, bind: () => statement };
    const env = {
      MAIN_SECRET: "test-secret-test-secret-test-secret",
      DB: { prepare: () => statement },
    } as unknown as Env;
    const token = await createSessionToken(env, user);
    const session = await requireSession(
      new Request("https://app.test/", {
        headers: { authorization: `Bearer ${token}` },
      }),
      env,
    );
    expect(session).toMatchObject({ userId: "user-1", systemRole: "admin" });
    expect(first).toHaveBeenCalledTimes(2);
  });

  it("ignores overload refusals in writeLastUsed but rethrows other errors", async () => {
    const sqlError = new Error("D1_ERROR: no such table: api_keys");
    await expect(
      writeLastUsed(() => Promise.reject(overload())),
    ).resolves.toBeUndefined();
    await expect(writeLastUsed(() => Promise.reject(sqlError))).rejects.toBe(
      sqlError,
    );
  });
});
