import type { Env } from "@/lib/edge/types";

/**
 * Exposes the same-Worker loopback entrypoint to scheduled work. Without
 * `ctx.exports` (older runtimes, tests) the aggregation falls back in-process.
 */
export function withLoopbackBindings(env: Env, ctx: object): Env {
  const exports = (ctx as { exports?: Record<string, unknown> }).exports;
  const binding = exports?.EventAggregationStep;
  if (!binding) return env;
  return new Proxy(env, {
    get(target, property) {
      if (property === "EVENT_AGGREGATION_STEPS") return binding;
      return Reflect.get(target, property);
    },
  });
}
