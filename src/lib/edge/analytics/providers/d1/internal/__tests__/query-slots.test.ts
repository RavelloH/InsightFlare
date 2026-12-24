import { describe, expect, it } from "vitest";

import { queryD1All } from "@/lib/edge/analytics/providers/d1/internal/core-sources";
import {
  createInvocationLogger,
  runWithInvocationLogger,
} from "@/lib/edge/observability/logger";
import type { Env } from "@/lib/edge/types";

function heldDatabase() {
  const release: (() => void)[] = [];
  const all = () =>
    new Promise((resolve) => release.push(() => resolve({ results: [] })));
  const env = {
    DB: { prepare: () => ({ bind: () => ({ all }) }) },
  } as unknown as Env;
  return { env, release };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

describe("queries of one invocation", () => {
  it("starts two at once and leaves other invocations alone", async () => {
    const { env, release } = heldDatabase();
    const run = (count: number) =>
      runWithInvocationLogger(
        createInvocationLogger({ source: "worker", trigger: "request" }),
        () =>
          Promise.all(
            Array.from({ length: count }, () =>
              queryD1All(env, "SELECT 1", []),
            ),
          ),
      );
    const page = run(4);
    await settle();
    expect(release).toHaveLength(2);
    const other = run(1);
    await settle();
    expect(release).toHaveLength(3);
    release[0]!();
    await settle();
    expect(release).toHaveLength(4);
    release[1]!();
    await settle();
    expect(release).toHaveLength(5);
    for (const done of release) done();
    await expect(page).resolves.toHaveLength(4);
    await expect(other).resolves.toHaveLength(1);
  });

  it("does not limit work outside an invocation", async () => {
    const { env, release } = heldDatabase();
    const reads = Promise.all(
      Array.from({ length: 3 }, () => queryD1All(env, "SELECT 1", [])),
    );
    await settle();
    expect(release).toHaveLength(3);
    for (const done of release) done();
    await expect(reads).resolves.toHaveLength(3);
  });
});
