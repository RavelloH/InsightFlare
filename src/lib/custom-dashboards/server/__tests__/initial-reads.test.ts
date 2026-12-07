import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { dashboardConfigSchema } from "@/lib/custom-dashboards/contract/config";
import { startDashboardReads } from "@/lib/custom-dashboards/server/initial-reads";
import { getDashboardProfile } from "@/lib/dashboard/server";
import {
  createSsrPrivateReadTransport,
  resolveSsrPrivateSite,
} from "@/lib/dashboard/server/query";

vi.mock("@/lib/dashboard/server", () => ({ getDashboardProfile: vi.fn() }));
vi.mock("@/lib/dashboard/server/query", () => ({
  createSsrPrivateReadTransport: vi.fn(),
  resolveSsrPrivateSite: vi.fn(),
}));

const ctx = { filterMode: "inherit", filterDsl: "", scopePreference: "auto" };
const metric = (id: string, siteId: string) => ({
  id,
  title: "",
  description: "",
  visualization: { type: "metric", options: {} },
  slots: {
    value: {
      type: {
        definitionId: "traffic.views",
        shape: "scalar",
        semanticParams: {},
      },
      bindings: [
        {
          id: `${id}b`,
          source: { type: "site", siteId },
          sourceParams: {},
          context: ctx,
        },
      ],
    },
  },
});
const config = dashboardConfigSchema.parse({
  defaults: { range: { preset: "7d" } },
  cards: [metric("a", "readable"), metric("b", "hidden")],
  layout: {
    baseColumns: 6,
    items: [
      { cardId: "a", size: "cube" },
      { cardId: "b", size: "cube" },
    ],
  },
});

describe("SSR dashboard card reads", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getDashboardProfile).mockResolvedValue({
      user: { timeZone: "UTC" },
    } as never);
    vi.mocked(resolveSsrPrivateSite).mockImplementation(async (_r, _e, id) =>
      id === "readable" ? { id } : null,
    );
  });

  afterEach(() => vi.unstubAllEnvs());

  it("skips Demo SSR calculations while preserving site checks", async () => {
    vi.stubEnv("VITE_DEMO_MODE", "1");
    const reads = await startDashboardReads(config, {
      request: new Request("https://app.test/zh/app"),
      env: {} as never,
    });
    expect(reads).toEqual({});
    expect(resolveSsrPrivateSite).toHaveBeenCalledTimes(2);
    expect(createSsrPrivateReadTransport).not.toHaveBeenCalled();
  });

  it("streams reads only for sites the viewer can read", async () => {
    const served: string[] = [];
    vi.mocked(createSsrPrivateReadTransport).mockImplementation(
      (input) =>
        (async (path: string) => {
          served.push(`${input.siteId} ${path}`);
          input.reads[path] = Promise.resolve(null);
          return {};
        }) as never,
    );
    const reads = await startDashboardReads(config, {
      request: new Request("https://app.test/zh/app", {
        headers: { cookie: "" },
      }),
      env: {} as never,
    });
    await vi.waitFor(() =>
      expect(served).toEqual(["readable /api/private/overview"]),
    );
    expect(Object.keys(reads)).toEqual(["/api/private/overview"]);
    const input = vi.mocked(createSsrPrivateReadTransport).mock.calls[0]![0];
    expect(input.siteId).toBe("readable");
    expect(input.allowedPaths.has("overview")).toBe(true);
    expect(input.allowedPaths.has("visitors")).toBe(false);
  });
});
