import { QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createDemoAnnotationsStore } from "@/lib/site-annotations/demo/store";

import {
  annotationCoverageQueryOptions,
  annotationCoverageRange,
  annotationKeys,
  annotationManagementQueryOptions,
  annotationsInRange,
  fetchAnnotationCoverage,
  invalidateSiteAnnotations,
} from "./query";

const day = 86400000;
const row = {
  id: "a",
  siteId: "s",
  occurredAt: day + 100,
  title: "Release",
  description: "",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};
function page(items: unknown[], nextCursor: string | null = null) {
  return new Response(
    JSON.stringify({
      data: {
        items,
        pagination: {
          limit: 200,
          returned: items.length,
          hasMore: nextCursor !== null,
          nextCursor,
        },
      },
    }),
    { headers: { "content-type": "application/json" } },
  );
}
afterEach(() => vi.unstubAllGlobals());
describe("annotation shared cache", () => {
  it("aligns UTC days, deduplicates concurrent charts and scopes invalidation", async () => {
    const fetcher = vi.fn().mockImplementation(async () => page([row]));
    vi.stubGlobal("fetch", fetcher);
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const range = { from: day + 1, to: 2 * day - 1 };
    const shifted = { from: day + 50, to: 2 * day - 50 };
    expect(annotationCoverageRange(range)).toEqual({ from: day, to: 2 * day });
    const one = annotationCoverageQueryOptions("u", "s", range);
    const two = annotationCoverageQueryOptions("u", "s", shifted);
    expect(one.queryKey).toEqual(two.queryKey);
    const [a, b] = await Promise.all([
      client.fetchQuery(one),
      client.fetchQuery(two),
    ]);
    expect(a).toEqual(b);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(annotationsInRange(a, { from: day + 100, to: day + 101 })).toEqual([
      row,
    ]);
    expect(annotationsInRange(a, { from: day, to: day + 100 })).toEqual([]);
    const other = annotationKeys.coverage(
      "u",
      "other",
      annotationCoverageRange(range),
    );
    const otherUser = annotationKeys.coverage(
      "v",
      "s",
      annotationCoverageRange(range),
    );
    const management = annotationManagementQueryOptions("u", "s").queryKey;
    client.setQueryData(other, {});
    client.setQueryData(otherUser, {});
    client.setQueryData(management, {
      items: [],
      pagination: { limit: 100, returned: 0, hasMore: false, nextCursor: null },
    });
    await invalidateSiteAnnotations(client, "u", "s");
    expect(client.getQueryState(one.queryKey)?.isInvalidated).toBe(true);
    expect(client.getQueryState(management)?.isInvalidated).toBe(true);
    expect(client.getQueryState(other)?.isInvalidated).toBe(false);
    expect(client.getQueryState(otherUser)?.isInvalidated).toBe(false);
    expect(
      annotationCoverageQueryOptions("u", "public:abc", range).enabled,
    ).toBe(false);
    client.clear();
  });
  it("caps pagination and reports incomplete coverage", async () => {
    let calls = 0;
    const fetcher = vi
      .fn()
      .mockImplementation(async () =>
        page([{ ...row, id: String(calls++) }], String(calls)),
      );
    vi.stubGlobal("fetch", fetcher);
    const result = await fetchAnnotationCoverage("s", {
      from: day,
      to: 2 * day,
    });
    expect(fetcher).toHaveBeenCalledTimes(10);
    expect(result.truncated).toBe(true);
    expect(result.items).toHaveLength(10);
  });
  it("uses a matching deferred snapshot without a network request", async () => {
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    const client = new QueryClient();
    const coverage = { from: day, to: 2 * day, items: [row], truncated: false };
    expect(
      await client.fetchQuery(
        annotationCoverageQueryOptions(
          "u",
          "s",
          coverage,
          Promise.resolve(coverage),
        ),
      ),
    ).toEqual(coverage);
    expect(fetcher).not.toHaveBeenCalled();
    client.clear();
  });
  it("keeps demo mutations isolated by site", async () => {
    const store = createDemoAnnotationsStore();
    const created = await store.create(
      "demo-a",
      { title: "New", occurredAt: day },
      null,
    );
    expect(await store.get("demo-b", created.id)).toBeNull();
    expect(
      await store.patch("demo-a", created.id, { title: "Updated" }),
    ).toMatchObject({ title: "Updated" });
    expect(
      (await store.list("demo-a", { from: day, to: day + 1, limit: 1 })).items,
    ).toHaveLength(1);
    expect(await store.remove("demo-b", created.id)).toBe(false);
    expect(await store.remove("demo-a", created.id)).toBe(true);
  });
});
