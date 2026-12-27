import { describe, expect, it, vi } from "vitest";

import { queryAnalysisDefinition } from "@/lib/edge/analytics/providers/d1/internal/analysis-definitions";
import {
  createInvocationLogger,
  runWithInvocationLogger,
} from "@/lib/edge/observability/logger";
import type { Env } from "@/lib/edge/types";

type Stored = { id: string; site_id: string; kind: string };
const stored: Stored[] = [
  ...Array.from({ length: 60 }, (_, index) => ({
    id: `g${index}`,
    site_id: "site-a",
    kind: "goal",
  })),
  { id: "f1", site_id: "site-a", kind: "funnel" },
  { id: "other", site_id: "site-b", kind: "goal" },
];

function database() {
  const statements: { sql: string; bindings: unknown[] }[] = [];
  const all = vi.fn(async (sql: string, bindings: unknown[]) => {
    statements.push({ sql, bindings });
    const ids = bindings.slice(0, -2);
    const [siteId, kind] = bindings.slice(-2);
    return {
      results: stored.filter(
        (row) =>
          ids.includes(row.id) && row.site_id === siteId && row.kind === kind,
      ),
    };
  });
  const env = {
    DB: {
      prepare: (sql: string) => ({
        bind: (...bindings: unknown[]) => ({ all: () => all(sql, bindings) }),
      }),
    },
  } as unknown as Env;
  return { env, all, statements };
}
const invocation = <T>(run: () => Promise<T>) =>
  runWithInvocationLogger(
    createInvocationLogger({ source: "worker", trigger: "request" }),
    run,
  );

describe("goal and funnel definitions of one invocation", () => {
  it("answers concurrent reads of a site from one statement", async () => {
    const { env, statements } = database();
    const goal = (id: string) =>
      queryAnalysisDefinition(env, "site-a", "goal", id);
    const rows = await invocation(() =>
      // An id of another site stays unknown here.
      Promise.all(["g1", "g2", "g1", "other", "gone"].map(goal)),
    );
    expect(rows.map((row) => row?.id)).toEqual([
      "g1",
      "g2",
      "g1",
      undefined,
      undefined,
    ]);
    expect(statements).toHaveLength(1);
    expect(statements[0]!.bindings).toEqual([
      "g1",
      "g2",
      "other",
      "gone",
      "site-a",
      "goal",
    ]);
  });

  it("keeps sites and kinds apart and bounds a statement", async () => {
    const { env, statements } = database();
    const rows = await invocation(() =>
      Promise.all([
        ...stored
          .slice(0, 60)
          .map(({ id }) => queryAnalysisDefinition(env, "site-a", "goal", id)),
        queryAnalysisDefinition(env, "site-a", "funnel", "f1"),
        queryAnalysisDefinition(env, "site-b", "goal", "other"),
      ]),
    );
    expect(rows.map((row) => row?.id)).toEqual(stored.map(({ id }) => id));
    expect(statements.map(({ bindings }) => bindings.length)).toEqual([
      52, 12, 3, 3,
    ]);
  });

  it("reads again after a change and rejects every waiting read", async () => {
    const { env, all } = database();
    const goal = () => queryAnalysisDefinition(env, "site-a", "goal", "g1");
    await invocation(async () => {
      await goal();
      await goal();
      expect(all).toHaveBeenCalledTimes(2);
      all.mockRejectedValue(new Error("D1_ERROR: overloaded"));
      const results = await Promise.allSettled([goal(), goal()]);
      expect(results.map(({ status }) => status)).toEqual([
        "rejected",
        "rejected",
      ]);
    });
  });

  it("does not share reads outside an invocation", async () => {
    const { env, all } = database();
    const goal = () => queryAnalysisDefinition(env, "site-a", "goal", "g1");
    await expect(Promise.all([goal(), goal()])).resolves.toHaveLength(2);
    expect(all).toHaveBeenCalledTimes(2);
  });
});
