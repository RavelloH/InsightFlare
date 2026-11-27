import { QueryClient } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  dashboardDetailQueryOptions,
  dashboardKeys,
} from "@/lib/custom-dashboards/client/api";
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

const { loadCustomDashboardDetail } =
  await import("@/lib/custom-dashboards/route-data");
const load = loadCustomDashboardDetail as unknown as (input: {
  data: { dashboardId: unknown };
}) => Promise<string | null>;

const id = "00000000-0000-4000-8000-00000000d001";
const session = { userId: "u1" };

describe("SSR dashboard config", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getDashboardRuntime).mockResolvedValue({
      request: new Request("https://app.test/zh/app", {
        headers: { cookie: "s=1" },
      }),
      env: { DB: {} },
      url: "https://app.test/zh/app",
    } as never);
    vi.mocked(resolveDashboardSession).mockResolvedValue(session as never);
  });

  it("reads through the private handler with the request session", async () => {
    vi.mocked(handleDashboards).mockResolvedValue(
      new Response('{"dashboard":{"id":"d"}}'),
    );
    await expect(load({ data: { dashboardId: id } })).resolves.toBe(
      '{"dashboard":{"id":"d"}}',
    );
    const [request, , input] = vi.mocked(handleDashboards).mock.calls[0]!;
    expect(request.url).toBe(`https://app.test/api/private/dashboards/${id}`);
    expect(request.method).toBe("GET");
    expect(input).toEqual({ session, dashboardId: id });
  });

  it("falls back to the client fetch when unauthorized or failing", async () => {
    vi.mocked(handleDashboards).mockResolvedValue(
      new Response("{}", { status: 404 }),
    );
    await expect(load({ data: { dashboardId: id } })).resolves.toBeNull();
    vi.mocked(resolveDashboardSession).mockResolvedValue(null);
    await expect(load({ data: { dashboardId: id } })).resolves.toBeNull();
    expect(() => load({ data: { dashboardId: 3 } })).toThrow(
      "invalid_dashboard_id",
    );
  });
});

describe("detail query with an SSR snapshot", () => {
  it("uses the snapshot once, then fetches", async () => {
    const client = new QueryClient();
    const snapshot = { dashboard: { id: "from-ssr" } };
    const options = dashboardDetailQueryOptions(
      "u1",
      "d1",
      Promise.resolve(snapshot as never),
    );
    expect(options.queryKey).toEqual(dashboardKeys.detail("u1", "d1"));
    await expect(client.fetchQuery(options)).resolves.toBe(snapshot);
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        new Response('{"dashboard":{"id":"fresh"}}', { status: 200 }),
      );
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      client.fetchQuery({ ...options, staleTime: 0 }),
    ).resolves.toEqual({ dashboard: { id: "fresh" } });
    vi.unstubAllGlobals();
  });
});
