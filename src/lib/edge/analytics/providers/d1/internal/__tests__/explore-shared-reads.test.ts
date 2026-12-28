import { describe, expect, it, vi } from "vitest";

import {
  countExploreVisits,
  readExplorePages,
} from "@/lib/edge/analytics/providers/d1/internal/explore-shared-reads";
import {
  createInvocationLogger,
  runWithInvocationLogger,
} from "@/lib/edge/observability/logger";
import type { Env } from "@/lib/edge/types";

const range = { startMs: 1, endExclusiveMs: 2 };

function database(answers: (number | Error)[]) {
  const all = vi.fn(async () => {
    const answer = answers.shift();
    if (answer instanceof Error) throw answer;
    return { results: [{ n: answer }] };
  });
  const env = {
    DB: { prepare: () => ({ bind: () => ({ all }) }) },
  } as unknown as Env;
  return { env, all };
}
const request = <T>(action: () => Promise<T>) =>
  runWithInvocationLogger(
    createInvocationLogger({ source: "worker", trigger: "request" }),
    action,
  );

describe("reads that the Explore cards of a request share", () => {
  it("counts the same visits once", async () => {
    const { env, all } = database([5, 7, 9]);
    await request(async () => {
      expect(
        await Promise.all([
          countExploreVisits(env, ["a"], range, 10),
          countExploreVisits(env, ["a"], range, 10),
          countExploreVisits(env, ["b"], range, 10),
        ]),
      ).toEqual([5, 5, 7]);
      expect(await countExploreVisits(env, ["a"], range, 10)).toBe(5);
    });
    // Another request counts for itself.
    expect(await request(() => countExploreVisits(env, ["a"], range, 10))).toBe(
      9,
    );
    expect(all).toHaveBeenCalledTimes(3);
  });

  it("does not fail every card over one count, unless D1 is overloaded", async () => {
    const both = (env: Env) =>
      request(() =>
        Promise.allSettled([
          countExploreVisits(env, ["a"], range, 10),
          countExploreVisits(env, ["a"], range, 10),
        ]),
      );
    const lost = database([new Error("connection lost"), 5]);
    expect(await both(lost.env)).toMatchObject([
      { status: "rejected" },
      { status: "fulfilled", value: 5 },
    ]);
    const full = database([new Error("D1 DB is overloaded"), 5]);
    expect(await both(full.env)).toMatchObject([
      { status: "rejected" },
      { status: "rejected" },
    ]);
    expect(full.all).toHaveBeenCalledTimes(1);
  });

  it("cuts the next pages from the groups of the first", async () => {
    const { env } = database([]);
    const read = vi.fn(async () => ({ rows: [1, 2, 3] }));
    const page = (identity: string, limit: number, continued: boolean) =>
      readExplorePages(env, [identity], { limit, continued }, read);
    await request(async () => {
      expect((await page("a", 2, false)).rows).toEqual([1, 2, 3]);
      await page("a", 2, true);
      expect(read).toHaveBeenCalledTimes(1);
      // A first page is always read, and so is one of another query.
      await page("a", 2, false);
      await page("b", 2, true);
      expect(read).toHaveBeenCalledTimes(3);
      // Nothing follows a full first page.
      await page("c", 3, false);
      await page("c", 3, true);
      expect(read).toHaveBeenCalledTimes(5);
    });
    await request(() => page("a", 2, true));
    await page("a", 2, true);
    expect(read).toHaveBeenCalledTimes(7);
  });
});
