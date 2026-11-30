import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createDeferredPrivateReadTransport,
  type DeferredPrivateReads,
} from "@/lib/dashboard/client/request";
import type { Env } from "@/lib/edge/types";
import { fetchAnnotationCoverage } from "@/lib/site-annotations/client/query";

import { startAnnotationInitialRead } from "./initial-read";

const { session, execute } = vi.hoisted(() => ({
  session: vi.fn(),
  execute: vi.fn(),
}));
vi.mock("@/lib/edge/analytics/composition/ssr-query-runtime", () => ({
  resolveDashboardSession: session,
}));
vi.mock("@/lib/api-v1/resources/annotations-service", () => ({
  executePrivateAnnotationOperation: execute,
}));
vi.mock("@/lib/edge/observability/logger", () => ({
  currentInvocationLogger: () => null,
}));

const day = 86400000;
const row = {
  id: "a",
  siteId: "s",
  title: "Release",
  description: "",
  occurredAt: day + 1,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
};
const page = {
  items: [row],
  pagination: { limit: 200, returned: 1, hasMore: false, nextCursor: null },
};
const base = {
  request: new Request("https://test.invalid"),
  env: {} as Env,
  siteId: "s",
  window: { from: day + 1, to: day + 100 },
};
afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});
describe("annotation streamed first page", () => {
  it("starts one independent read and reuses it without a browser request", async () => {
    session.mockResolvedValue({ userId: "u" });
    let finish: (value: unknown) => void = () => {};
    execute.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const reads: DeferredPrivateReads = {};
    startAnnotationInitialRead({ ...base, reads });
    startAnnotationInitialRead({ ...base, reads });
    expect(Object.keys(reads)).toHaveLength(1);
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
    expect(execute.mock.calls[0].slice(1)).toEqual([
      "s",
      "u",
      "annotations.list",
      { siteId: "s", from: day, to: day * 2, page: { limit: 200 } },
    ]);
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    const transport = createDeferredPrivateReadTransport(reads);
    const pending = fetchAnnotationCoverage(
      "s",
      { from: day, to: day * 2 },
      undefined,
      transport,
    );
    finish({ ok: true, value: page });
    expect(await pending).toMatchObject({ items: [row], truncated: false });
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("does not stream public sites or unauthenticated data", async () => {
    session.mockResolvedValue(null);
    const reads: DeferredPrivateReads = {};
    startAnnotationInitialRead({ ...base, siteId: "public:s", reads });
    expect(Object.keys(reads)).toHaveLength(0);
    startAnnotationInitialRead({ ...base, reads });
    expect(await Object.values(reads)[0]).toBeNull();
    expect(execute).not.toHaveBeenCalled();
  });

  it("falls back to the browser when the streamed annotation request fails", async () => {
    session.mockResolvedValue({ userId: "u" });
    execute.mockRejectedValueOnce(new Error("D1 unavailable"));
    const reads: DeferredPrivateReads = {};
    startAnnotationInitialRead({ ...base, reads });
    expect(await Object.values(reads)[0]).toBeNull();
    expect(execute).toHaveBeenCalledTimes(1);
  });
});
