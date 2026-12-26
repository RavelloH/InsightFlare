import { QueryClient } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  canvasDashboardDetailQueryOptions,
  dashboardKeys,
} from "@/lib/custom-dashboards/client/api";
import { migrateDashboardConfigV1 } from "@/lib/custom-dashboards/contract/config-v2";
import { demoOverviewConfig } from "@/lib/custom-dashboards/presets/__tests__/answers";
import { startCanvasDashboardReads } from "@/lib/custom-dashboards/server/canvas-initial-reads";
import { handleDashboards } from "@/lib/custom-dashboards/server/dashboards";
import { getDashboardRuntime } from "@/lib/dashboard/server";
import { resolveDashboardSession } from "@/lib/edge/analytics/providers/d1/operations/team-dashboard";

vi.mock("@tanstack/react-start", () => ({
  createServerFn: () => {
    let validate: (data: unknown) => unknown = (data) => data;
    const builder = {
      validator(fn: (data: unknown) => unknown) {
        validate = fn;
        return builder;
      },
      handler(fn: (input: { data: unknown }) => unknown) {
        return (input: { data: unknown }) => fn({ data: validate(input.data) });
      },
    };
    return builder;
  },
}));
vi.mock("@/lib/dashboard/server", () => ({ getDashboardRuntime: vi.fn() }));
vi.mock("@/lib/edge/analytics/providers/d1/operations/team-dashboard", () => ({
  resolveDashboardSession: vi.fn(),
}));
vi.mock("@/lib/custom-dashboards/server/dashboards", () => ({
  handleDashboards: vi.fn(),
}));
vi.mock("@/lib/custom-dashboards/server/canvas-initial-reads", () => ({
  startCanvasDashboardReads: vi.fn(),
}));

const { loadCustomDashboardPage } =
  await import("@/lib/custom-dashboards/route-data");
const load = loadCustomDashboardPage as unknown as (input: {
  data: { dashboardId: unknown; search: unknown };
}) => Promise<{ detail: string | null; reads: Record<string, unknown> }>;

const id = "00000000-0000-4000-8000-00000000d001";
const session = { userId: "u1" };
const body = JSON.stringify({
  dashboard: { id, config: migrateDashboardConfigV1(demoOverviewConfig()) },
});
const reads = { "/api/private/dashboards/d1?view=data": Promise.resolve(null) };

describe("SSR dashboard page", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getDashboardRuntime).mockResolvedValue({
      request: new Request("https://app.test/zh/app"),
      env: { DB: {} },
      url: "https://app.test/zh/app",
    } as never);
    vi.mocked(resolveDashboardSession).mockResolvedValue(session as never);
    vi.mocked(handleDashboards).mockImplementation(
      async () => new Response(body),
    );
    vi.mocked(startCanvasDashboardReads).mockResolvedValue(reads as never);
  });

  it("reads the config through the private handler and starts card reads", async () => {
    await expect(
      load({ data: { dashboardId: id, search: "" } }),
    ).resolves.toEqual({ detail: body, reads });
    const [request, , input] = vi.mocked(handleDashboards).mock.calls[0]!;
    expect(request.url).toBe(
      `https://app.test/api/private/dashboards/${id}?configVersion=2`,
    );
    expect(request.method).toBe("GET");
    expect(input).toEqual({ session, dashboardId: id });
    const [config, , actor] = vi.mocked(startCanvasDashboardReads).mock
      .calls[0]!;
    expect(config.cards).toHaveLength(6);
    expect(config.version).toBe(2);
    expect(actor).toEqual({ dashboardId: id, dashboardTeamId: null, session });
  });

  it("streams no card reads when the URL changes the first requests", async () => {
    await expect(
      load({ data: { dashboardId: id, search: "?edit=1" } }),
    ).resolves.toEqual({ detail: body, reads });
    await expect(
      load({ data: { dashboardId: id, search: "?filter[geo.country]=CN" } }),
    ).resolves.toEqual({ detail: body, reads: {} });
    vi.mocked(handleDashboards).mockImplementation(
      async () =>
        new Response(
          JSON.stringify({ dashboard: { id, config: { cards: 1 } } }),
        ),
    );
    await expect(
      load({ data: { dashboardId: id, search: "" } }),
    ).resolves.toMatchObject({ reads: {} });
    expect(startCanvasDashboardReads).toHaveBeenCalledTimes(1);
  });

  it("falls back to the browser when unauthorized or failing", async () => {
    vi.mocked(handleDashboards).mockImplementation(
      async () => new Response("{}", { status: 404 }),
    );
    const none = { detail: null, reads: {} };
    await expect(
      load({ data: { dashboardId: id, search: "" } }),
    ).resolves.toEqual(none);
    vi.mocked(resolveDashboardSession).mockResolvedValue(null);
    await expect(
      load({ data: { dashboardId: id, search: "" } }),
    ).resolves.toEqual(none);
    expect(() => load({ data: { dashboardId: 3, search: "" } })).toThrow(
      "invalid_dashboard_page",
    );
  });
});

describe("detail query with an SSR snapshot", () => {
  it("uses the snapshot once, then fetches", async () => {
    const client = new QueryClient();
    const snapshot = {
      dashboard: { id: "from-ssr", config: demoOverviewConfig() },
    };
    const options = canvasDashboardDetailQueryOptions(
      "u1",
      "d1",
      Promise.resolve(snapshot as never),
    );
    expect(options.queryKey).toEqual(dashboardKeys.canvasDetail("u1", "d1"));
    await expect(client.fetchQuery(options)).resolves.toMatchObject({
      dashboard: { id: "from-ssr", configVersion: 2, storedConfigVersion: 1 },
    });
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          dashboard: {
            id: "fresh",
            config: migrateDashboardConfigV1(demoOverviewConfig()),
          },
        }),
        { status: 200 },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      client.fetchQuery({ ...options, staleTime: 0 }),
    ).resolves.toMatchObject({
      dashboard: { id: "fresh", configVersion: 2, storedConfigVersion: 2 },
    });
    vi.unstubAllGlobals();
  });
});
