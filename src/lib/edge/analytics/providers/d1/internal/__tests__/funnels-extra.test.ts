import { describe, expect, it, vi } from "vitest";

import { handleFunnel } from "@/lib/edge/analytics/interfaces/dashboard/protocol/funnels";
import { createConversionBatch } from "@/lib/edge/analytics/providers/d1/internal/core-sources";
import { registerHotspotCollector } from "@/lib/edge/analytics-engine/hotspot-collector";
import {
  createInvocationLogger,
  currentD1Operation,
  runWithD1Operation,
  runWithInvocationLogger,
} from "@/lib/edge/observability/logger";
import type { Env } from "@/lib/edge/types";

function createEnv(
  selectResults: (sql: string) => Record<string, unknown>[] = () => [],
) {
  const calls: Array<{
    method: "all" | "run";
    sql: string;
    bindings: unknown[];
  }> = [];
  const env = {
    DB: {
      prepare: vi.fn((sql: string) => ({
        bind: vi.fn((...bindings: unknown[]) => ({
          all: vi.fn(async () => {
            calls.push({ method: "all", sql, bindings });
            return { results: selectResults(sql) };
          }),
          run: vi.fn(async () => {
            calls.push({ method: "run", sql, bindings });
            return { success: true };
          }),
        })),
      })),
    },
  } as unknown as Env;
  return { env, calls };
}

const config = {
  filterDslVersion: 1,
  progressionScope: "session" as const,
  conversionWindowMs: null,
  steps: [
    { id: "landing", filterDsl: 'page.path eq "/landing"' },
    { id: "signup", filterDsl: 'event.name eq "signup"' },
  ],
};

function makeRequest(path: string, init?: RequestInit) {
  const request = new Request(`https://app.test${path}`, init);
  return { request, url: new URL(request.url) };
}

describe("handleFunnel", () => {
  it("rejects malformed JSON and unsupported methods", async () => {
    const { env } = createEnv();
    const malformed = makeRequest("/api/private/funnels", {
      method: "POST",
      body: "not-json",
    });
    await expect(
      handleFunnel(env, "site-1", malformed.url, undefined, malformed.request),
    ).resolves.toHaveProperty("status", 400);

    const unsupported = makeRequest("/api/private/funnels", { method: "PUT" });
    await expect(
      handleFunnel(
        env,
        "site-1",
        unsupported.url,
        undefined,
        unsupported.request,
      ),
    ).resolves.toHaveProperty("status", 405);
  });

  it("writes config version 2 and supports a partial PATCH update", async () => {
    const { env, calls } = createEnv((sql) =>
      sql.includes("analysis_definitions")
        ? [
            {
              id: "funnel-1",
              site_id: "site-1",
              name: "Signup",
              config_json: JSON.stringify(config),
              config_version: 2,
              created_at: 1,
              updated_at: 1,
            },
          ]
        : [],
    );

    const create = makeRequest("/api/private/funnels", {
      method: "POST",
      body: JSON.stringify({ name: "Signup", ...config }),
    });
    await expect(
      handleFunnel(env, "site-1", create.url, undefined, create.request),
    ).resolves.toHaveProperty("status", 201);
    const insert = calls.find((call) => call.method === "run");
    expect(insert?.bindings).toContain(2);
    expect(insert?.bindings).toContain(JSON.stringify(config));

    const update = makeRequest("/api/private/funnels?id=funnel-1", {
      method: "PATCH",
      body: JSON.stringify({ name: "Renamed" }),
    });
    await expect(
      handleFunnel(env, "site-1", update.url, undefined, update.request),
    ).resolves.toHaveProperty("status", 200);
    expect(
      calls.some((call) =>
        call.sql.startsWith("UPDATE analysis_definitions SET name"),
      ),
    ).toBe(true);
  });

  it("requires a positive visitor conversion window", async () => {
    const { env } = createEnv();
    const request = makeRequest("/api/private/funnels", {
      method: "POST",
      body: JSON.stringify({
        name: "Visitors",
        ...config,
        progressionScope: "visitor",
        conversionWindowMs: null,
      }),
    });
    const response = await handleFunnel(
      env,
      "site-1",
      request.url,
      undefined,
      request.request,
    );
    expect(response.status).toBe(400);
  });

  it("keeps historical v1 rows readable with generated semantic metadata", async () => {
    const { env } = createEnv((sql) =>
      sql.includes("analysis_definitions")
        ? [
            {
              id: "legacy",
              site_id: "site-1",
              name: "Legacy",
              config_json: JSON.stringify({
                steps: [
                  { type: "pageview", value: "/landing" },
                  { type: "event", value: "signup" },
                ],
              }),
              config_version: 1,
              created_at: 1,
              updated_at: 2,
            },
          ]
        : [],
    );
    const request = makeRequest("/api/private/funnels");
    const response = await handleFunnel(
      env,
      "site-1",
      request.url,
      undefined,
      request.request,
    );
    const body = (await response.json()) as {
      data: { items: Array<Record<string, unknown>> };
    };
    expect(body.data.items[0]).toMatchObject({
      filterDslVersion: 1,
      progressionScope: "session",
      semanticFingerprint: expect.stringContaining("funnel-v2:"),
    });
    expect(
      (body.data.items[0]?.steps as Array<Record<string, unknown>>)[0]?.id,
    ).toBe("v1:0");
  });
});

describe("conversion batches", () => {
  const window = { startMs: 1, endExclusiveMs: 2, timeZone: "UTC" } as never;
  const logged = async <T>(action: () => Promise<T>) => {
    const logger = createInvocationLogger({
      source: "worker",
      trigger: "request",
    });
    const collector = registerHotspotCollector(logger);
    const settled = await Promise.allSettled([
      runWithInvocationLogger(logger, action),
    ]);
    return {
      result: settled[0],
      outcomes: collector.snapshot().conversionBatch,
    };
  };

  it("never runs two analyses of one request at the same time", async () => {
    const batch = createConversionBatch<number, string>(
      async () => "budgetFallback",
    );
    let active = 0;
    let most = 0;
    const single = (id: number) => async () => {
      most = Math.max(most, ++active);
      await new Promise((resolve) => setTimeout(resolve, 1));
      active--;
      if (id === 1) throw new Error("one failed");
      return "single-" + id;
    };
    const { result, outcomes } = await logged(() =>
      batch.run([0, 1, 2, 3], (id) =>
        batch
          .read(
            "site",
            window,
            id === 3 ? { skip: "stepLimit" } : { input: id },
            single(id),
          )
          .catch((error: Error) => error.message),
      ),
    );
    expect(result).toMatchObject({
      value: ["single-0", "one failed", "single-2", "single-3"],
    });
    expect(most).toBe(1);
    expect(outcomes).toEqual({
      stepLimit: { events: 1, items: 1 },
      budgetFallback: { events: 1, items: 2 },
      singleton: { events: 1, items: 1 },
    });
  });

  it("splits a group that does not fit into one statement", async () => {
    const statements: number[][] = [];
    const batch = createConversionBatch<number, string>(async (inputs) => {
      if (inputs.length > 3) return "budgetFallback";
      statements.push([...inputs]);
      return inputs.map((input) => "shared-" + input);
    });
    const { result } = await logged(() =>
      batch.run([0, 1, 2, 3, 4], (id) =>
        batch.read("site", window, { input: id }, async () => "single"),
      ),
    );
    expect(result).toMatchObject({
      value: [0, 1, 2, 3, 4].map((id) => "shared-" + id),
    });
    expect(statements).toEqual([
      [0, 1, 2],
      [3, 4],
    ]);
  });

  it("keeps the operation of its reads when another child settles last", async () => {
    const operations: unknown[] = [];
    const batch = createConversionBatch<number, string>(async () => {
      operations.push(currentD1Operation());
      return ["a", "b"];
    });
    const { result } = await logged(() =>
      batch.run([0, 1, 2], async (id) => {
        if (id < 2)
          return runWithD1Operation("goal-summary", () =>
            batch.read("site", window, { input: id }, async () => "single"),
          );
        await new Promise((resolve) => setTimeout(resolve, 1));
        return "cached";
      }),
    );
    expect(result).toMatchObject({ value: ["a", "b", "cached"] });
    expect(operations).toEqual(["goal-summary"]);
  });

  it("fails the group once when its statement fails", async () => {
    const execute = vi.fn(async () => {
      throw new Error("D1 failed");
    });
    const batch = createConversionBatch<number, string>(execute);
    const single = vi.fn(async () => "single");
    const { result, outcomes } = await logged(() =>
      batch.run([0, 1], (id) =>
        batch
          .read("site", window, { input: id }, single)
          .catch((error: Error) => error.message),
      ),
    );
    expect(result).toMatchObject({ value: ["D1 failed", "D1 failed"] });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(single).not.toHaveBeenCalled();
    expect(outcomes).toEqual({ queryFailure: { events: 1, items: 2 } });
  });

  it("starts nothing more for a cancelled request", async () => {
    const controller = new AbortController();
    const execute = vi.fn(async () => ["a", "b"]);
    const batch = createConversionBatch<number, string>(execute);
    const second = vi.fn(async () => "second");
    const { result, outcomes } = await logged(() =>
      batch.run(
        [0, 1, 2, 3],
        (id) =>
          batch
            .read(
              "site",
              window,
              id < 2 ? { skip: "stepLimit" } : { input: id },
              id === 0
                ? async () => {
                    controller.abort();
                    return "first";
                  }
                : second,
            )
            .catch((error: Error) => error.name),
        controller.signal,
      ),
    );
    expect(result).toMatchObject({
      value: ["first", "AbortError", "AbortError", "AbortError"],
    });
    expect(execute).not.toHaveBeenCalled();
    expect(second).not.toHaveBeenCalled();
    expect(outcomes).toEqual({
      stepLimit: { events: 2, items: 2 },
      cancelled: { events: 2, items: 3 },
    });
  });
});
