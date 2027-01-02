import { afterEach, describe, expect, it, vi } from "vitest";

import type * as DemoAdminDurableObjectsModule from "@/lib/demo/admin/durable-objects";
import type * as DemoAdminInvocationMetricsModule from "@/lib/demo/admin/invocation-metrics-v2";
import type * as DemoAdminNotificationsModule from "@/lib/demo/admin/notifications";
import type * as DemoAdminScheduledTasksModule from "@/lib/demo/admin/scheduled-tasks";
import type * as DemoAdminUsersModule from "@/lib/demo/admin/users";
import type { DemoSiteProfile } from "@/lib/demo/data/site-profiles";
import type * as DemoUtilsModule from "@/lib/demo/generators/utils";
type AdminModule = typeof DemoAdminUsersModule &
  typeof DemoAdminNotificationsModule &
  typeof DemoAdminScheduledTasksModule &
  typeof DemoAdminInvocationMetricsModule &
  typeof DemoAdminDurableObjectsModule;
import type {
  DoDiagnosticPayload,
  DoDiagnosticSiteEntry,
} from "@/lib/system-performance";
const TEAM = {
  id: "team-admin-branches",
  name: "Admin Branches",
  slug: "admin-branches",
  ownerUserId: "demo-user-001",
} as const;
const BASE_TIME = Date.UTC(2026, 0, 5, 12, 0, 30);
function makeSiteProfile(id: string): DemoSiteProfile {
  return {
    id,
    teamId: TEAM.id,
    name: `Site ${id}`,
    domain: `${id}.example.test`,
    iconPath: "/icons/test.svg",
    dailyPvRange: [100, 100],
    bounceRateRange: [0.4, 0.4],
    avgDurationMsRange: [60_000, 60_000],
    topCountries: [{ code: "US", weight: 1 }],
    topReferrers: [{ name: "Direct", weight: 1 }],
    paths: ["/"],
    titles: ["Home"],
    deviceWeights: { Desktop: 1, Mobile: 0, Tablet: 0 },
    weekendFactor: 1,
    eventNames: ["signup"],
    hourProfile: {
      riseHour: 0,
      activeWidth: 24,
      baseLevel: 1,
    },
  };
}
function repeatingRng(values: number[]): () => number {
  let index = 0;
  return () => values[Math.min(index++, values.length - 1)] ?? 0;
}
async function withMockedAdmin<T>({
  siteProfiles = [makeSiteProfile("site-a")],
  siteProfilesExport = siteProfiles,
  integrateViews = () => 0,
  rngValues = [0],
  run,
}: {
  siteProfiles?: DemoSiteProfile[];
  siteProfilesExport?: unknown;
  integrateViews?: (siteId: string, from: number, to: number) => number;
  rngValues?: number[];
  run: (admin: AdminModule) => T | Promise<T>;
}): Promise<T> {
  vi.resetModules();
  vi.doMock("@/lib/demo/data/site-profiles", () => ({
    DEMO_TEAMS: [TEAM],
    DEMO_SITE_PROFILES: siteProfilesExport,
  }));
  vi.doMock("@/lib/demo/realtime/site-curves", () => ({
    integrateViews,
  }));
  vi.doMock("@/lib/demo/generators/utils", async () => {
    const actual = await vi.importActual<typeof DemoUtilsModule>(
      "@/lib/demo/generators/utils",
    );
    return {
      ...actual,
      mulberry32: vi.fn(() => repeatingRng(rngValues)),
    };
  });

  try {
    const admin = {
      ...(await import("@/lib/demo/admin/users")),
      ...(await import("@/lib/demo/admin/notifications")),
      ...(await import("@/lib/demo/admin/scheduled-tasks")),
      ...(await import("@/lib/demo/admin/invocation-metrics-v2")),
      ...(await import("@/lib/demo/admin/durable-objects")),
    };
    return await run(admin);
  } finally {
    vi.doUnmock("@/lib/demo/data/site-profiles");
    vi.doUnmock("@/lib/demo/realtime/site-curves");
    vi.doUnmock("@/lib/demo/generators/utils");
    vi.resetModules();
  }
}
function makeDiagnosticPayload(
  overrides: Partial<DoDiagnosticPayload["visits"]["open"]> & {
    openTotal?: number;
  },
): DoDiagnosticPayload {
  const openTotal = overrides.openTotal ?? overrides.total ?? 0;
  return {
    ok: true,
    snapshotAt: BASE_TIME,
    thresholds: {
      staleMs: 1,
      timeoutMs: 2,
      hardAgedMs: 3,
      stuckFlushAttempts: 4,
    },
    visits: {
      total: openTotal,
      byStatus: { open: openTotal },
      open: {
        total: openTotal,
        stale: 0,
        timedOut: 0,
        hardAged: 0,
        futureSkewed: 0,
        oldestStartedAt: null,
        newestActivityAt: null,
        futureMaxActivityAt: null,
        ...overrides,
      },
      dirty: {
        total: 0,
        stuck: 0,
        maxFlushAttempts: 0,
      },
    },
    customEvents: {
      total: 0,
      dirty: 0,
      stuck: 0,
      maxFlushAttempts: 0,
      oldestOccurredAt: null,
    },
    alarm: {
      scheduledAt: null,
      nextDueAt: null,
      nextDueKind: null,
      nextDueEntity: null,
    },
  };
}
function makeDiagnosticSite(
  siteId: string,
  diagnostic: DoDiagnosticPayload,
): DoDiagnosticSiteEntry {
  return {
    siteId,
    siteName: `Site ${siteId}`,
    siteDomain: `${siteId}.example.test`,
    ok: true,
    durationMs: 1,
    diagnostic,
  };
}
describe("mock/admin branch coverage", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("paginates scheduled task runs and resolves selected run details", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(BASE_TIME);

    await withMockedAdmin({
      run: (admin) => {
        const firstPage = admin.generateDemoScheduledTasks({
          limit: 3,
        });
        const secondPage = admin.generateDemoScheduledTasks({
          limit: 3,
          cursor: firstPage.runs.pagination.nextCursor ?? "",
          runId: firstPage.runs.items[0]?.id ?? "",
        });

        expect(firstPage.tasks.map((task) => task.key)).toEqual([
          "background_upgrade",
          "visit_hourly_rollup",
          "event_hourly_rollup",
          "notification_tick",
          "site_insights",
          "ai_requests_sync",
          "database_maintenance",
          "performance_report",
        ]);
        expect(
          firstPage.tasks.find((task) => task.key === "background_upgrade"),
        ).toMatchObject({
          enabled: true,
          internalSchedule: { kind: "interval", everyMinutes: 30 },
          lastRun: { status: "skipped", summary: { status: "absent" } },
        });
        expect(
          firstPage.tasks.find((task) => task.key === "event_hourly_rollup"),
        ).toMatchObject({
          enabled: true,
          internalSchedule: { kind: "interval", everyMinutes: 30 },
          lastRun: { summary: { loopback: 1 } },
        });
        admin.updateDemoScheduledTasks({
          taskKey: "background_upgrade",
          enabled: false,
        });
        try {
          expect(
            admin
              .generateDemoScheduledTasks({ limit: 1 })
              .tasks.find((task) => task.key === "background_upgrade"),
          ).toMatchObject({ enabled: false, nextRunAt: null });
        } finally {
          admin.updateDemoScheduledTasks({
            taskKey: "background_upgrade",
            enabled: true,
          });
        }
        expect(firstPage.runs.items).toHaveLength(3);
        expect(firstPage.runs.pagination).toEqual({
          limit: 3,
          returned: 3,
          hasMore: true,
          nextCursor: expect.any(String),
        });
        expect(secondPage.runs.items.map((run) => run.id)).not.toContain(
          firstPage.runs.items[0]?.id,
        );
        expect(secondPage.selectedRun?.id).toBe(firstPage.runs.items[0]?.id);
        expect(secondPage.logs.items.length).toBeGreaterThan(0);
      },
    });
  });

  it("represents missing AE samples as no_data rather than zero execution latency", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(BASE_TIME);
    await withMockedAdmin({
      run: (admin) => {
        const result = admin.generateDemoInvocationMetrics({
          view: "overview",
          scenario: "no_data",
        });
        expect(result).toMatchObject({
          dataset: "insightflare_invocation_metrics",
          schemaVersion: 2,
          status: "no_data",
          data: null,
        });
      },
    });
  });

  it("distinguishes real zero, partial coverage, and Batch-unrankable hot queries", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(BASE_TIME);
    await withMockedAdmin({
      run: (admin) => {
        const zero = admin.generateDemoInvocationMetrics({
          view: "overview",
          scenario: "zero",
          source: "worker",
        });
        expect(zero.status).toBe("ready");
        expect(zero).toMatchObject({
          data: {
            summary: {
              p50: 0,
              p95: 0,
              p99: 0,
              weighted: { d1RowsRead: { value: 0, coverage: "complete" } },
            },
          },
        });
        const partial = admin.generateDemoInvocationMetrics({
          view: "overview",
          scenario: "partial",
          source: "worker",
        });
        expect(partial.status).toBe("insufficient_coverage");
        expect(partial).toMatchObject({
          data: {
            summary: {
              weighted: {
                d1RowsRead: { coverage: "partial", lowerBound: true },
              },
            },
          },
        });
        const batch = admin.generateDemoInvocationMetrics({
          view: "hotspots",
          scenario: "batch",
        });
        expect(batch).toMatchObject({
          data: {
            hotspots: { "api-hot": [], "sql-engine-fallback": [] },
          },
        });
      },
    });
  });

  it("ignores missing DO diagnostics and compares oldest and future activity bounds", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(BASE_TIME);

    const lowFutureAt = BASE_TIME + 1_000;
    const maxFutureAt = BASE_TIME + 5_000;
    const lowerFutureAt = BASE_TIME + 3_000;
    const oldestStartedAt = BASE_TIME - 9_000;
    const newerStartedAt = BASE_TIME - 4_000;
    const generatedSite = makeSiteProfile("generated");
    const profileSlice = {
      map: (
        callback: (
          site: DemoSiteProfile,
          index: number,
        ) => DoDiagnosticSiteEntry,
      ) => [
        callback(generatedSite, 0),
        {
          siteId: "without-diagnostic",
          siteName: "No diagnostic",
          siteDomain: "without-diagnostic.example.test",
          ok: false,
          durationMs: 0,
        },
        makeDiagnosticSite(
          "low-future",
          makeDiagnosticPayload({
            openTotal: 1,
            futureMaxActivityAt: lowFutureAt,
          }),
        ),
        makeDiagnosticSite(
          "max-future",
          makeDiagnosticPayload({
            openTotal: 1,
            oldestStartedAt: newerStartedAt,
            futureMaxActivityAt: maxFutureAt,
          }),
        ),
        makeDiagnosticSite(
          "older-lower-future",
          makeDiagnosticPayload({
            openTotal: 1,
            oldestStartedAt,
            futureMaxActivityAt: lowerFutureAt,
          }),
        ),
      ],
    };
    const siteProfilesExport = {
      slice: () => profileSlice,
    };

    await withMockedAdmin({
      rngValues: [0],
      siteProfilesExport,
      run: (admin) => {
        const diagnostic = admin.generateDemoDoDiagnostic();

        expect(diagnostic.sites).toHaveLength(5);
        expect(
          diagnostic.sites.some((site) => site.diagnostic === undefined),
        ).toBe(true);
        expect(
          diagnostic.sites[0]?.diagnostic?.visits.open.oldestStartedAt,
        ).toBeNull();
        expect(diagnostic.totals.openVisits).toBe(
          diagnostic.sites.reduce(
            (sum, site) => sum + (site.diagnostic?.visits.open.total ?? 0),
            0,
          ),
        );
        expect(diagnostic.oldestOpenStartedAt).toBe(oldestStartedAt);
        expect(diagnostic.futureMaxActivityAt).toBe(maxFutureAt);
      },
    });
  });
});
