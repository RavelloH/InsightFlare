import { describe, expect, it, vi } from "vitest";

import {
  allowReplicaReads,
  catchUpReplicaReads,
  instrumentEnv,
  keepReadsOnPrimary,
  replicaDatabase,
} from "@/lib/edge/observability/bindings";
import { createInvocationLogger } from "@/lib/edge/observability/logger";
import type { Env } from "@/lib/edge/types";

function setup() {
  const statement = (from: string) => ({
    all: async () => ({ success: true, results: [{ from }], meta: {} }),
  });
  const DB = {
    prepare: () => statement("primary"),
    withSession: vi.fn((start: string) => ({
      prepare: () => statement(start),
    })),
  };
  return { env: { DB } as unknown as Env, withSession: DB.withSession };
}
const invocation = (
  source: "worker" | "do",
  trigger: "request" | "scheduled",
) => createInvocationLogger({ source, trigger });
const ask = async (env: Env) =>
  (await replicaDatabase(env).prepare("SELECT 1").all<{ from: string }>())
    .results[0]!.from;

describe("replica reads", () => {
  it("are only for invocations that allow them", async () => {
    const { env, withSession } = setup();
    expect(await ask(env)).toBe("primary");
    expect(
      await ask(instrumentEnv(env, invocation("worker", "scheduled"))),
    ).toBe("primary");
    catchUpReplicaReads(instrumentEnv(env, invocation("do", "scheduled")));
    expect(withSession).not.toHaveBeenCalled();
  });

  it("share one session in an invocation and none between two", async () => {
    const { env, withSession } = setup();
    const logger = invocation("worker", "request");
    allowReplicaReads(logger);
    // A server function wraps the bindings of its request once more.
    const [first, second] = [
      instrumentEnv(env, logger),
      instrumentEnv(env, logger),
    ];
    expect(await ask(first)).toBe("first-unconstrained");
    expect(replicaDatabase(second)).toBe(replicaDatabase(first));
    const direct = await first.DB.prepare("SELECT 1").all<{ from: string }>();
    expect(direct.results[0]!.from).toBe("primary");
    expect(withSession).toHaveBeenCalledTimes(1);

    const next = invocation("worker", "request");
    allowReplicaReads(next);
    expect(replicaDatabase(instrumentEnv(env, next))).not.toBe(
      replicaDatabase(first),
    );
    expect(withSession).toHaveBeenCalledTimes(2);
  });

  it("start over at the primary to catch up", async () => {
    const { env, withSession } = setup();
    const logger = invocation("worker", "request");
    allowReplicaReads(logger);
    const observed = instrumentEnv(env, logger);
    await ask(observed);
    catchUpReplicaReads(observed);
    expect(await ask(observed)).toBe("first-primary");
    expect(await ask(observed)).toBe("first-primary");
    expect(withSession).toHaveBeenCalledTimes(2);
  });

  it("end for a request that acts on what it counts", async () => {
    const { env } = setup();
    const logger = invocation("worker", "request");
    allowReplicaReads(logger);
    const observed = instrumentEnv(env, logger);
    expect(await ask(observed)).toBe("first-unconstrained");
    keepReadsOnPrimary(observed);
    expect(await ask(observed)).toBe("primary");
    // Neither bindings without observation nor a second call are an error.
    keepReadsOnPrimary(observed);
    keepReadsOnPrimary(env);
    expect(await ask(env)).toBe("primary");
  });
});
