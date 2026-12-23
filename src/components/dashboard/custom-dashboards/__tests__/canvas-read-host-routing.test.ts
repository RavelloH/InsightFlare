import { afterEach, describe, expect, it, vi } from "vitest";

import {
  dashboardCanvasReadHost,
  privateScopedCanvasSourcePreviewHost,
  privateScopedCanvasVisitProjectHost,
  privateScopedDashboardCanvasReadHost,
} from "@/components/dashboard/custom-dashboards/canvas-read-host";
import {
  createCardReadScheduler,
  siteGoalsQueryOptions,
} from "@/components/dashboard/custom-dashboards/card-data";
import type * as canvasApi from "@/lib/custom-dashboards/client/api";
import {
  readCanvasCard,
  readCanvasCardBatch,
  readPrivateScopedCanvasCardBatch,
} from "@/lib/custom-dashboards/client/api";
import { dashboardConfigV2Schema } from "@/lib/custom-dashboards/contract/config-v2";
import type { CanvasCardRead } from "@/lib/custom-dashboards/server/card-data";
import type { PrivateReadTransport } from "@/lib/dashboard/client/data/types";

vi.mock("@/lib/custom-dashboards/client/api", async (importOriginal) => {
  const actual = await importOriginal<typeof canvasApi>();
  return {
    ...actual,
    readCanvasCard: vi.fn(),
    readCanvasCardBatch: vi.fn(async () => undefined),
    readPrivateScopedCanvasCardBatch: vi.fn(),
  };
});

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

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
  it("reads saved cards together and lets a transport own its delivery", async () => {
    const host = dashboardCanvasReadHost("viewer", "board", 1);
    const signal = new AbortController().signal;
    const failure = new Error("offline");
    vi.mocked(readCanvasCardBatch).mockRejectedValueOnce(failure);
    const reads = await Promise.allSettled([
      host.read("a", {}, { signal }),
      host.read("b", {}, { signal }),
    ]);
    // One request carried both cards, so both report its failure.
    expect(readCanvasCardBatch).toHaveBeenCalledOnce();
    expect(vi.mocked(readCanvasCardBatch).mock.calls[0]!.slice(0, 2)).toEqual([
      "board",
      ["a", "b"],
    ]);
    expect(reads).toEqual([
      { status: "rejected", reason: failure },
      { status: "rejected", reason: failure },
    ]);
    const transport = vi.fn() as unknown as PrivateReadTransport;
    const answer = { id: "a" } as unknown as CanvasCardRead;
    vi.mocked(readCanvasCard).mockResolvedValueOnce(answer);
    await expect(host.read("a", {}, { signal, transport })).resolves.toBe(
      answer,
    );
    expect(vi.mocked(readCanvasCard).mock.calls[0]!.slice(0, 6)).toEqual([
      "board",
      "a",
      {},
      signal,
      undefined,
      transport,
    ]);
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

  it("keeps temporary source and Project reads apart from each other and saved-card caches", () => {
    const source = { type: "sites" as const, siteIds: ["first", "second"] };
    const project = {
      id: "named-views",
      as: "observed-views",
      label: "Observed views",
    };
    const sourceHost = privateScopedCanvasSourcePreviewHost(
      "owner",
      "team-a",
      "board",
      9,
      "card",
      source,
    );
    const bindProject = ({
      viewer = "owner",
      card = "card",
      revision = 9,
      draft = project,
    }: {
      viewer?: string;
      card?: string;
      revision?: number;
      draft?: typeof project | null;
    } = {}) =>
      privateScopedCanvasVisitProjectHost(
        viewer,
        "team-a",
        "board",
        revision,
        card,
        draft,
      );
    const projectHost = bindProject();
    expect(sourceHost.privateScoped).toBe(true);
    expect(projectHost.privateScoped).toBe(true);
    expect(sourceHost.cacheScope.slice(1)).toEqual(["owner", "board", 9]);
    expect(projectHost.cacheScope.slice(1)).toEqual(["owner", "board", 9]);

    const distinctScopes = [
      sourceHost.cacheScope,
      projectHost.cacheScope,
      privateScopedCanvasSourcePreviewHost(
        "owner",
        "team-a",
        "board",
        9,
        "card",
        { type: "team", teamId: "team-a" },
      ).cacheScope,
      privateScopedCanvasSourcePreviewHost(
        "owner",
        "team-b",
        "board",
        9,
        "card",
        source,
      ).cacheScope,
      bindProject({ draft: null }).cacheScope,
      bindProject({ card: "other-card" }).cacheScope,
      bindProject({ revision: 10 }).cacheScope,
      bindProject({ viewer: "other-owner" }).cacheScope,
      privateScopedDashboardCanvasReadHost("owner", "team-a", "board", 9)
        .cacheScope,
      dashboardCanvasReadHost("owner", "board", 9).cacheScope,
    ];
    expect(
      new Set(distinctScopes.map((scope) => JSON.stringify(scope))).size,
    ).toBe(distinctScopes.length);
  });

  it("sends only the selected private preview with its caller signal and rejects wrong cards or V2 drafts before transport", async () => {
    const cardId = "card/ +";
    const source = { type: "team" as const, teamId: "team-a" };
    const project = {
      id: "named-views",
      as: "observed-views",
      label: "Observed views",
    };
    const sourceHost = privateScopedCanvasSourcePreviewHost(
      "owner",
      "team-a",
      "board/a",
      9,
      cardId,
      source,
    );
    const projectHost = privateScopedCanvasVisitProjectHost(
      "owner",
      "team-a",
      "board/a",
      9,
      cardId,
      project,
    );
    const signal = new AbortController().signal;
    const transport = vi.fn(async () => {
      throw new Error("Unexpected deferred V2 transport");
    });
    const selection = { interval: "hour" as const, comparison: "off" as const };
    const data: CanvasCardRead = {
      cardId,
      status: "unavailable",
      queriesExecuted: 0,
      queryLimit: 8,
      queries: [],
      datasets: [],
      referenceDatasets: [],
      transformIssues: [],
    };
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => new Response(JSON.stringify({ data })));
    vi.stubGlobal("fetch", fetchMock);
    for (const host of [sourceHost, projectHost]) {
      await expect(
        host.read(cardId, selection, { signal, transport }),
      ).resolves.toEqual(data);
    }
    const init = {
      method: "POST",
      credentials: "include",
      cache: "no-store",
      headers: { "content-type": "application/json" },
      signal,
    };
    expect(fetchMock.mock.calls).toEqual([
      [
        "/api/private/dashboards/board%2Fa?configVersion=3&view=source-preview&cardId=card%2F+%2B",
        { ...init, body: JSON.stringify({ ...selection, source }) },
      ],
      [
        "/api/private/dashboards/board%2Fa?configVersion=3&view=visit-project-preview&cardId=card%2F+%2B",
        {
          ...init,
          body: JSON.stringify({ ...selection, expectedRevision: 9, project }),
        },
      ],
    ]);
    expect(fetchMock.mock.calls[0]?.[1]?.signal).toBe(signal);
    expect(fetchMock.mock.calls[1]?.[1]?.signal).toBe(signal);

    const draft = dashboardConfigV2Schema.parse({
      version: 2,
      defaults: {},
      cards: [],
      layout: { baseColumns: 6, items: [] },
    });
    for (const host of [sourceHost, projectHost]) {
      await expect(
        host.read("other-card", selection, { signal, transport }),
      ).rejects.toMatchObject({ status: 422, code: "invalid_dashboard" });
      await expect(
        host.read(cardId, selection, { signal, transport, draft }),
      ).rejects.toMatchObject({ status: 422, code: "invalid_dashboard" });
    }
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(transport).not.toHaveBeenCalled();
    expect(readCanvasCard).not.toHaveBeenCalled();
    expect(readPrivateScopedCanvasCardBatch).not.toHaveBeenCalled();
  });
});

describe("queued card reads", () => {
  it("runs a bounded number at once and drops aborted waiters", async () => {
    const schedule = createCardReadScheduler(1);
    let release!: (value: string) => void;
    const signal = new AbortController().signal;
    const first = schedule(
      signal,
      () => new Promise<string>((resolve) => (release = resolve)),
    );
    const waiting = new AbortController();
    let started = false;
    const second = schedule(waiting.signal, async () => {
      started = true;
      return "second";
    });
    const third = schedule(signal, async () => "third");
    waiting.abort(new Error("left"));
    await expect(second).rejects.toThrow("left");
    await expect(schedule(waiting.signal, async () => "never")).rejects.toThrow(
      "left",
    );
    await Promise.resolve();
    release("first");
    await expect(first).resolves.toBe("first");
    await expect(third).resolves.toBe("third");
    expect(started).toBe(false);
  });

  it("reads a site's goals only when a site is picked", () => {
    expect(siteGoalsQueryOptions("", true).enabled).toBe(false);
    expect(siteGoalsQueryOptions("s", false).enabled).toBe(false);
    expect(siteGoalsQueryOptions("s", true)).toMatchObject({
      enabled: true,
      queryKey: ["custom-dashboard", "site-goals", "s"],
    });
  });
});

describe("Canvas saved card reads through the host", () => {
  it("batches saved cards and hands an adapter the batched read", async () => {
    const host = dashboardCanvasReadHost("viewer", "board", 1);
    const signal = new AbortController().signal;
    vi.mocked(readCanvasCardBatch).mockImplementation(
      async (_board, ids, _selection, _signal, onItem) => {
        for (const cardId of ids)
          onItem?.({ cardId, status: "ok", data: { cardId } } as never);
        return [];
      },
    );
    await host.read("one", {}, { signal }).catch(() => undefined);
    expect(readCanvasCardBatch).toHaveBeenCalledWith(
      "board",
      ["one"],
      {},
      expect.anything(),
      expect.any(Function),
    );

    const transport: PrivateReadTransport = async () => {
      throw new Error("unused");
    };
    vi.mocked(readCanvasCard).mockImplementationOnce(
      async (...args: unknown[]) => {
        const fallback = args[6] as () => Promise<unknown>;
        return (await fallback().catch(() => "fell back")) as never;
      },
    );
    await host.read("two", {}, { signal, transport });
    expect(readCanvasCardBatch).toHaveBeenCalledTimes(2);
  });
});
