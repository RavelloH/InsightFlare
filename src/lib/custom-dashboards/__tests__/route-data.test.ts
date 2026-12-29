import { QueryClient } from "@tanstack/react-query";
import { getRequest } from "@tanstack/react-start/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  canvasDashboardDetailQueryOptions,
  dashboardKeys,
} from "@/lib/custom-dashboards/client/api";
import { migrateDashboardConfigV1 } from "@/lib/custom-dashboards/contract/config-v2";
import { demoOverviewConfig } from "@/lib/custom-dashboards/presets/__tests__/answers";
import { startCanvasDashboardReads } from "@/lib/custom-dashboards/server/canvas-initial-reads";
import { handleDashboards } from "@/lib/custom-dashboards/server/dashboards";
import {
  getDashboardProfile,
  getDashboardRuntime,
} from "@/lib/dashboard/server";
import { resolveDashboardSession } from "@/lib/edge/analytics/providers/d1/operations/team-dashboard";
import { enableRequestReadCache } from "@/lib/edge/runtime/request-read-cache";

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
vi.mock("@tanstack/react-start/server", () => ({ getRequest: vi.fn() }));
vi.mock("@/lib/dashboard/server", () => ({
  getDashboardProfile: vi.fn(),
  getDashboardRuntime: vi.fn(),
}));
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
  data: { dashboardId: unknown; search: unknown; columns?: unknown };
}) => Promise<{
  detail: string | null;
  window: unknown;
  reads: Record<string, unknown>;
}>;

const id = "00000000-0000-4000-8000-00000000d001";
const session = { userId: "u1" };
const body = JSON.stringify({
  dashboard: { id, config: migrateDashboardConfigV1(demoOverviewConfig()) },
});
const window = { from: 1, to: 2, preset: "7d" };
const reads = { "/api/private/dashboards/d1?view=data": Promise.resolve(null) };

function visit(url: string, headers: Record<string, string> = {}) {
  // Not a Request: it would drop the hints that only a browser may send.
  const request = { url, headers: new Headers(headers) } as Request;
  vi.mocked(getRequest).mockReturnValue(request as never);
  vi.mocked(getDashboardRuntime).mockResolvedValue({
    request,
    env: { DB: {} },
    url: "https://app.test/zh/app",
  } as never);
}
const actor = () => vi.mocked(startCanvasDashboardReads).mock.calls.at(-1)![2];

describe("SSR dashboard page", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    visit("https://app.test/zh/app");
    vi.mocked(getDashboardProfile).mockResolvedValue({
      user: { timeZone: "Asia/Shanghai" },
    } as never);
    vi.mocked(resolveDashboardSession).mockResolvedValue(session as never);
    vi.mocked(handleDashboards).mockImplementation(
      async () => new Response(body),
    );
    vi.mocked(startCanvasDashboardReads).mockReturnValue({
      window,
      reads,
    } as never);
  });

  it("reads the config through the private handler and starts card reads", async () => {
    await expect(
      load({ data: { dashboardId: id, search: "" } }),
    ).resolves.toEqual({ detail: body, window, reads });
    const [request, , input] = vi.mocked(handleDashboards).mock.calls[0]!;
    expect(request.url).toBe(
      `https://app.test/api/private/dashboards/${id}?configVersion=2`,
    );
    expect(request.method).toBe("GET");
    expect(input).toEqual({ session, dashboardId: id });
    const [config] = vi.mocked(startCanvasDashboardReads).mock.calls[0]!;
    expect(config.cards).toHaveLength(6);
    expect(config.version).toBe(2);
    expect(actor()).toEqual({
      dashboardId: id,
      dashboardTeamId: null,
      session,
      timeZone: "Asia/Shanghai",
    });
  });

  it("reads the page once when the shell and the route ask for it", async () => {
    enableRequestReadCache((await getDashboardRuntime()).request);
    const input = { data: { dashboardId: id, search: "" } };
    const [first, second] = await Promise.all([load(input), load(input)]);
    expect(second.reads).toBe(first.reads);
    expect(handleDashboards).toHaveBeenCalledTimes(1);
    expect(startCanvasDashboardReads).toHaveBeenCalledTimes(1);
  });

  it("takes the zone and the columns from a browser that navigates", async () => {
    visit("https://app.test/_serverFn/abc");
    await load({ data: { dashboardId: id, search: "", columns: 4 } });
    expect(getDashboardProfile).not.toHaveBeenCalled();
    expect(actor()).toMatchObject({ timeZone: undefined, columns: 4 });
  });

  it("expects two columns on a phone and still reads without the account", async () => {
    vi.mocked(getDashboardProfile).mockRejectedValue(new Error("down"));
    visit("https://app.test/zh/app", { "sec-ch-ua-mobile": "?1" });
    await load({ data: { dashboardId: id, search: "" } });
    expect(actor()).toMatchObject({ timeZone: undefined, columns: 2 });
    visit("https://app.test/zh/app", {
      "user-agent": "Mozilla/5.0 (iPhone) Version/19.0 Mobile/15E148 Safari",
    });
    await load({ data: { dashboardId: id, search: "" } });
    expect(actor().columns).toBe(2);
  });

  it("streams no card reads when the URL changes the first requests", async () => {
    await expect(
      load({ data: { dashboardId: id, search: "?edit=1" } }),
    ).resolves.toEqual({ detail: body, window, reads });
    await expect(
      load({ data: { dashboardId: id, search: "?filter[geo.country]=CN" } }),
    ).resolves.toEqual({ detail: body, window: null, reads: {} });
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
    const none = { detail: null, window: null, reads: {} };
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
    expect(() =>
      load({ data: { dashboardId: id, search: "", columns: 5 } }),
    ).toThrow("invalid_dashboard_page");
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

  it("replaces older data with what a navigation has just read", async () => {
    const client = new QueryClient();
    const key = dashboardKeys.canvasDetail("u1", "d1");
    const config = migrateDashboardConfigV1(demoOverviewConfig());
    const read = (updatedAt: number, startedAt: number) => {
      client.setQueryData(
        key,
        { dashboard: { id: "cached", config } },
        { updatedAt },
      );
      return client.fetchQuery({
        ...canvasDashboardDetailQueryOptions(
          "u1",
          "d1",
          Promise.resolve({ dashboard: { id: "opened", config } } as never),
          startedAt,
        ),
        staleTime: 0,
        retry: false,
      });
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ dashboard: { id: "fresh", config } })),
    );
    const now = Date.now();
    await expect(read(now - 60_000, now - 1_000)).resolves.toMatchObject({
      dashboard: { id: "opened" },
    });
    // A save during the navigation is newer than what it read.
    await expect(read(now - 500, now - 1_000)).resolves.toMatchObject({
      dashboard: { id: "fresh" },
    });
    vi.unstubAllGlobals();
  });
});
