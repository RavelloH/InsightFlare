import { afterEach, describe, expect, it, vi } from "vitest";

import { SAFE_OPERATIONS } from "@/lib/edge/analytics-engine/invocation-writer";
import { collectAePerformance } from "@/lib/edge/performance-report/ae";
import { emptyDoReport } from "@/lib/edge/performance-report/do";
import { performanceReportSchema } from "@/lib/edge/performance-report/protocol";
import type { Env } from "@/lib/edge/types";

vi.mock("@/lib/hono/app", () => ({
  apiApp: { routes: [{ path: "/api/private/sites/:siteId" }] },
}));
const now = Date.UTC(2026, 11, 3, 14, 30);
const dims = {
  source: "worker",
  trigger: "request",
  routeKey: "api:/api/private/sites/:siteId",
  appVersion: "0.8.0+0123456789ab",
};
const metric = {
  retainedSamples: 20,
  estimatedInvocations: 40,
  maxSampleInterval: 2,
  handlerWeight: 40,
  p50: 12,
  p95: 40,
  p99: 50,
  invocationWallMs: 600,
  workerD1Statements: 80,
  doFetchCalls: 40,
  writeApplicable: 40,
  writeComplete: 40,
  writePartial: 0,
  writeObserved: 40,
  d1Failures: 0,
  d1Retries: 0,
  failureWeight: 2,
  ...Object.fromEntries(
    [
      "d1RowsRead",
      "d1SqlEngineMs",
      "d1ApiWallMs",
      "doFetchWallMs",
      "doSqlRowsRead",
    ].flatMap((key) => [
      [key + "Applicable", 40],
      [key + "Complete", 40],
      [key + "Partial", 0],
      [key + "Observed", 100],
    ]),
  ),
};
const diagId = "00000000-0000-4000-8000-000000000000";
const rawError = {
  category: "database",
  code: "d1_operation_failed",
  operation: "d1.all",
  name: "Error",
  message: "Missing database column",
  messageRedacted: true,
  stack: [
    { file: "worker.js", line: 12, column: 3 },
    { file: "/private/secret-path.ts", line: 1, column: 1 },
  ],
  causes: ["private.example"],
  context: { queryId: "private@example.com" },
  fingerprint: "badbeef0",
  count: 1,
  siteDomain: "private.example",
};
const sample = {
  ...dims,
  timestampSeconds: Math.floor(now / 1000) - 86400,
  flags: 3,
  resultClass: "failure",
  category: "database",
  code: "d1_operation_failed",
  operation: "d1.all",
  dominantPhase: "d1.all",
  sampleInterval: 2,
  invocationWallMs: 400,
  handlerWallMs: 350,
  httpStatus: 500,
  details: JSON.stringify({
    v: 2,
    errorDiagnostics: {
      version: 1,
      diagnosticId: diagId,
      errors: [rawError],
      dropped: 0,
    },
    phases: [
      { id: "d1.all", count: 1, wallMs: 300 },
      { id: "private.example", count: 1, wallMs: 1 },
    ],
    queries: [],
    unknown: "private@example.com",
  }),
};
afterEach(() => vi.unstubAllEnvs());
describe("AE reporting collector", () => {
  it("returns unavailable without an AE binding or reader configuration", async () => {
    const fakeFetch = vi.fn<typeof fetch>();
    expect(await collectAePerformance({} as Env, now, fakeFetch)).toMatchObject(
      { status: "unavailable" },
    );
    expect(
      await collectAePerformance(
        {
          INVOCATION_METRICS: {},
          DB: {
            prepare: () => ({ bind: () => ({ first: async () => null }) }),
          },
        } as unknown as Env,
        now,
        fakeFetch,
      ),
    ).toMatchObject({ status: "unavailable" });
    expect(
      await collectAePerformance(
        { INVOCATION_METRICS: {} } as Env,
        now,
        fakeFetch,
      ),
    ).toMatchObject({ status: "failed" });
    expect(
      await collectAePerformance(
        {
          INVOCATION_METRICS: {},
          INSIGHTFLARE_AE_ACCOUNT_ID: "a".repeat(32),
          DB: {
            prepare: () => ({ bind: () => ({ first: async () => null }) }),
          },
        } as unknown as Env,
        now,
        fakeFetch,
      ),
    ).toMatchObject({ status: "unavailable" });
    expect(fakeFetch).not.toHaveBeenCalled();
  });
  it("preserves healthy modules when a provider query fails and reports all-failed or no-data correctly", async () => {
    const env = {
      INVOCATION_METRICS: {},
      INSIGHTFLARE_AE_ACCOUNT_ID: "a".repeat(32),
      INSIGHTFLARE_AE_API_TOKEN: "synthetic-token",
    } as unknown as Env;
    const empty = await collectAePerformance(
      env,
      now,
      async () => new Response(""),
    );
    expect(empty).toMatchObject({ status: "no_data", limited: [] });
    const failed = await collectAePerformance(
      env,
      now,
      async () => new Response("", { status: 422 }),
    );
    expect(failed.status).toBe("failed");
    expect(failed.limited).toHaveLength(10);
    const partial = await collectAePerformance(env, now, async (_url, init) => {
      const sql = String(init?.body);
      if (sql.includes("GROUP BY blob10"))
        return new Response(
          JSON.stringify({ ...metric, appVersion: dims.appVersion }),
        );
      if (sql.includes("AS weightedValue"))
        return new Response(
          JSON.stringify({
            ...dims,
            queryId: "analytics.overview",
            variant: null,
            retainedSamples: 20,
            estimatedInvocations: 40,
            maxSampleInterval: 2,
            weightedValue: 42,
          }),
        );
      if (sql.includes("AS timestampSeconds"))
        return new Response(
          [
            sample,
            sample,
            { ...sample, routeKey: "api:/api/private/sites/private.example" },
          ]
            .map((r) => JSON.stringify(r))
            .join("\n"),
        );
      return new Response("", { status: 422 });
    });
    expect(partial.status).toBe("partial");
    expect(partial.overview).toHaveLength(1);
    expect(partial.hotspots.length).toBeGreaterThan(0);
    expect(partial.errorSamples).toHaveLength(1);
    expect(partial.slowSamples).toHaveLength(1);
    expect(partial.limited.length).toBeGreaterThan(0);
  });

  it("isolates malformed provider rows and marks limited queries without exporting unknown dimensions", async () => {
    const env = {
      INVOCATION_METRICS: {},
      INSIGHTFLARE_AE_ACCOUNT_ID: "a".repeat(32),
      INSIGHTFLARE_AE_API_TOKEN: "synthetic-token",
    } as unknown as Env;
    const invalid = { ...dims, source: "not-a-source", ...metric };
    const unknownRoute = {
      ...dims,
      routeKey: "api:/private/unregistered",
      ...metric,
    };
    const ae = await collectAePerformance(env, now, async (_url, init) => {
      const sql = String(init?.body);
      let rows: Record<string, unknown>[] = [];
      if (sql.includes("GROUP BY blob10"))
        rows = [
          { ...metric, appVersion: dims.appVersion },
          { ...metric, appVersion: "private.example", retainedSamples: 0 },
        ];
      else if (sql.includes("AS workerD1Statements"))
        rows = [
          invalid,
          unknownRoute,
          ...Array.from({ length: 98 }, () => ({ ...dims, ...metric })),
        ];
      else if (sql.includes("AS weightedValue"))
        rows = [
          {
            ...dims,
            queryId: "private.example",
            variant: null,
            weightedValue: 10,
            ...metric,
          },
          {
            ...unknownRoute,
            queryId: "analytics.overview",
            variant: null,
            weightedValue: 10,
          },
        ];
      else if (sql.includes("AS timestampSeconds"))
        rows = [
          { ...sample, routeKey: "api:/private/unregistered" },
          { ...sample, source: "invalid" },
          sample,
        ];
      else if (sql.includes("AS resultClass"))
        rows = [
          {
            ...unknownRoute,
            resultClass: "failure",
            category: "database",
            code: "d1_operation_failed",
            operation: "d1.all",
          },
          {
            ...dims,
            resultClass: "failure",
            category: "database",
            code: "private.example",
            operation: "private.example",
            ...metric,
          },
        ];
      return new Response(rows.map((r) => JSON.stringify(r)).join("\n"));
    });
    expect(ae.status).toBe("partial");
    expect(ae.overview).toHaveLength(1);
    expect(ae.routes).toHaveLength(1);
    expect(ae.limited).toContain("routes");
    expect(ae.hotspots).toHaveLength(0);
    expect(ae.errorSamples).toHaveLength(1);
    expect(ae.slowSamples).toHaveLength(1);
    expect(JSON.stringify(ae)).not.toContain("private.example");
  });
  it("uses the real SQL transport, preserves build attribution and removes malicious provider fields", async () => {
    const sqls: string[] = [];
    const fakeFetch = vi.fn(
      async (_url: RequestInfo | URL, init?: RequestInit) => {
        const sql = String(init?.body);
        sqls.push(sql);
        let rows: Record<string, unknown>[] = [];
        if (
          sql.includes("AS invocationWallMs") &&
          sql.includes("GROUP BY blob10")
        )
          rows = [{ ...metric, appVersion: dims.appVersion }];
        else if (sql.includes("AS workerD1Statements"))
          rows = [
            { ...dims, ...metric, domain: "private.example" },
            {
              ...dims,
              ...metric,
              routeKey: "api:/api/private/sites/private.example",
            },
          ];
        else if (sql.includes("AS timestampSeconds")) rows = [sample];
        else if (
          sql.includes("AS resultClass") &&
          sql.includes("AS estimatedInvocations")
        )
          rows = [
            {
              ...dims,
              resultClass: "failure",
              category: "database",
              code: "d1_operation_failed",
              operation: "d1.all",
              retainedSamples: 1,
              estimatedInvocations: 2,
              maxSampleInterval: 2,
            },
          ];
        return new Response(rows.map((row) => JSON.stringify(row)).join("\n"));
      },
    );
    const env = {
      INVOCATION_METRICS: {},
      INSIGHTFLARE_AE_ACCOUNT_ID: "a".repeat(32),
      INSIGHTFLARE_AE_API_TOKEN: "private-token",
    } as unknown as Env;
    const ae = await collectAePerformance(env, now, fakeFetch);
    expect(sqls).toHaveLength(10);
    const aggregates = sqls.filter((sql) => sql.includes("AS writeObserved"));
    expect(aggregates).toHaveLength(4);
    for (const sql of aggregates) {
      for (const column of [7, 5, 10])
        expect(sql).toContain("double" + column + "*_sample_interval,0.0)");
    }
    expect(
      sqls.every(
        (sql) =>
          sql.includes("timestamp >= toDateTime(1796169600)") &&
          sql.includes("timestamp < toDateTime(1796256000)"),
      ),
    ).toBe(true);
    expect(ae.overview).toMatchObject([
      { build: dims.appVersion, d1RowsWritten: { observed: 40 } },
    ]);
    expect(ae.routes).toHaveLength(1);
    expect(ae.errorSamples).toMatchObject([
      {
        diagnostic: {
          message: "Missing database column",
          stack: [{ file: "worker.js", line: 12, column: 3 }],
        },
      },
    ]);
    expect(ae.slowSamples).toHaveLength(1);
    const report = {
      schemaVersion: 1,
      reportDate: "2026-12-02",
      identity: {
        instanceId: "00000000-0000-8000-8000-000000000000",
        version: "0.8.0",
        gitSha: null,
      },
      overview: { status: ae.status, builds: ae.overview },
      routes: { status: ae.status, items: ae.routes },
      diagnostics: {
        status: ae.status,
        hotspots: ae.hotspots,
        errors: ae.errors,
        errorSamples: ae.errorSamples,
        slowSamples: ae.slowSamples,
        limited: ae.limited,
      },
      durableObjects: emptyDoReport(),
      scheduledTasks: { status: "no_data", items: [] },
      truncated: false,
    };
    expect(
      performanceReportSchema(new Set([dims.routeKey])).safeParse(report)
        .success,
    ).toBe(true);
    for (const forbidden of [
      "private.example",
      "private@example.com",
      "private-token",
      "secret-path",
      diagId,
      "timestampSeconds",
    ])
      expect(JSON.stringify(report)).not.toContain(forbidden);
  });

  it("keeps samples dominated by any phase the writer can store", async () => {
    const env = {
      INVOCATION_METRICS: {},
      INSIGHTFLARE_AE_ACCOUNT_ID: "a".repeat(32),
      INSIGHTFLARE_AE_API_TOKEN: "synthetic-token",
    } as unknown as Env;
    const base = {
      schemaVersion: 1,
      reportDate: "2026-12-02",
      identity: {
        instanceId: "00000000-0000-8000-8000-000000000000",
        version: "0.8.0",
        gitSha: null,
      },
      overview: { status: "no_data", builds: [] },
      routes: { status: "no_data", items: [] },
      durableObjects: emptyDoReport(),
      scheduledTasks: { status: "no_data", items: [] },
      truncated: false,
    };
    const schema = performanceReportSchema(new Set([dims.routeKey]));
    for (const phase of SAFE_OPERATIONS) {
      const ae = await collectAePerformance(env, now, async (_url, init) =>
        String(init?.body).includes("AS timestampSeconds")
          ? new Response(
              JSON.stringify({
                ...sample,
                dominantPhase: phase,
                details: JSON.stringify({
                  v: 2,
                  phases: [{ id: phase, count: 1, wallMs: 300 }],
                  queries: [],
                }),
              }),
            )
          : new Response(""),
      );
      expect(ae.slowSamples, phase).toMatchObject([
        { dominantPhase: phase, phases: [{ id: phase }] },
      ]);
      const report = {
        ...base,
        diagnostics: {
          status: ae.status,
          hotspots: [],
          errors: [],
          errorSamples: [],
          slowSamples: ae.slowSamples,
          limited: ae.limited,
        },
      };
      expect(schema.safeParse(report).success, phase).toBe(true);
    }
  });
});
