import { describe, expect, it, vi } from "vitest";

import {
  dashboardCanvasReadHost,
  privateScopedDashboardCanvasReadHost,
} from "@/components/dashboard/custom-dashboards/canvas-read-host";
import {
  readCanvasCard,
  readPrivateScopedCanvasCardBatch,
} from "@/lib/custom-dashboards/client/api";
import { dashboardConfigV2Schema } from "@/lib/custom-dashboards/contract/config-v2";
import type { PrivateReadTransport } from "@/lib/dashboard/client/data/types";

vi.mock("@/lib/custom-dashboards/client/api", () => ({
  readCanvasCard: vi.fn(),
  readPrivateScopedCanvasCardBatch: vi.fn(),
  DashboardRequestError: class extends Error {
    constructor(
      readonly status: number,
      readonly code: string,
    ) {
      super(code);
    }
  },
}));

describe("Canvas read host ownership and cancellation", () => {
  it("batches scoped saved reads separately and never sends a scoped draft to V2", async () => {
    vi.mocked(readCanvasCard).mockClear();
    const host = privateScopedDashboardCanvasReadHost(
      "owner",
      "team-a",
      "board",
      1,
    );
    expect(host.cacheScope).not.toEqual(
      dashboardCanvasReadHost("owner", "board", 1).cacheScope,
    );
    expect(host.cacheScope).not.toEqual(
      privateScopedDashboardCanvasReadHost("owner", "team-b", "board", 1)
        .cacheScope,
    );
    const signal = new AbortController().signal;
    const transport = vi.fn();
    const denied = new Error("dashboard_not_found");
    vi.mocked(readPrivateScopedCanvasCardBatch).mockRejectedValueOnce(denied);
    await expect(host.read("card", {}, { signal, transport })).rejects.toBe(
      denied,
    );
    expect(readPrivateScopedCanvasCardBatch).toHaveBeenCalledWith(
      "board",
      ["card"],
      {},
      expect.any(AbortSignal),
    );
    expect(transport).not.toHaveBeenCalled();
    const draft = dashboardConfigV2Schema.parse({
      version: 2,
      defaults: {},
      cards: [],
      layout: { baseColumns: 6, items: [] },
    });
    await expect(
      host.read("card", {}, { signal, draft, transport }),
    ).rejects.toMatchObject({ status: 422, code: "invalid_dashboard" });
    expect(readCanvasCard).not.toHaveBeenCalled();
    expect(readPrivateScopedCanvasCardBatch).toHaveBeenCalledOnce();
  });
  it("separates viewer, dashboard and revision and forwards the exact caller's scoped read", async () => {
    const host = dashboardCanvasReadHost("viewer-one", "board-one", 3);
    expect(host.cacheScope).toEqual([
      "dashboard",
      "viewer-one",
      "board-one",
      3,
    ]);
    expect(host.cacheScope).not.toEqual(
      dashboardCanvasReadHost("viewer-two", "board-one", 3).cacheScope,
    );
    expect(host.cacheScope).not.toEqual(
      dashboardCanvasReadHost("viewer-one", "board-two", 3).cacheScope,
    );
    expect(host.cacheScope).not.toEqual(
      dashboardCanvasReadHost("viewer-one", "board-one", 4).cacheScope,
    );
    const signal = new AbortController().signal;
    const draft = dashboardConfigV2Schema.parse({
      version: 2,
      defaults: {},
      cards: [],
      layout: { baseColumns: 6, items: [] },
    });
    const transport: PrivateReadTransport = async () => {
      throw new Error(
        "The authorized adapter is not contacted by this host unit test",
      );
    };
    const failure = new DOMException("Aborted", "AbortError");
    vi.mocked(readCanvasCard).mockRejectedValueOnce(failure);
    await expect(
      host.read("chosen-card", {}, { signal, draft, transport }),
    ).rejects.toBe(failure);
    expect(readCanvasCard).toHaveBeenCalledWith(
      "board-one",
      "chosen-card",
      {},
      signal,
      draft,
      transport,
    );
  });
});
