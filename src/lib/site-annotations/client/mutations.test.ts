import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  AnnotationRequestError,
  createAnnotation,
  updateAnnotation,
} from "@/lib/site-annotations/client/api";
import {
  annotationKeys,
  annotationManagementQueryOptions,
} from "@/lib/site-annotations/client/query";

import { useSiteAnnotationMutations } from "./mutations";

const row = {
  id: "a/1",
  siteId: "s",
  occurredAt: 1000,
  title: "Release",
  description: "",
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
};
const json = (data: unknown, status = 200) => Response.json(data, { status });
afterEach(() => vi.unstubAllGlobals());
describe("private annotation mutations", () => {
  it("creates, updates and removes through the private API, invalidating only the authorized site", async () => {
    const requests: { url: string; init?: RequestInit }[] = [];
    const fetcher = vi
      .fn<typeof fetch>()
      .mockImplementation(async (url, init) => {
        requests.push({ url: String(url), init });
        return init?.method === "DELETE"
          ? new Response(null, { status: 204 })
          : json(
              {
                data:
                  init?.method === "PATCH" ? { ...row, title: "Updated" } : row,
              },
              init?.method === "POST" ? 201 : 200,
            );
      });
    vi.stubGlobal("fetch", fetcher);
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    const client = new QueryClient({
      defaultOptions: { mutations: { retry: false } },
    });
    const own = annotationKeys.coverage("u", "s", { from: 0, to: 2000 });
    const other = annotationKeys.coverage("u", "other", { from: 0, to: 2000 });
    const anotherUser = annotationKeys.coverage("v", "s", {
      from: 0,
      to: 2000,
    });
    let mutations!: ReturnType<typeof useSiteAnnotationMutations>;
    function Consumer({ siteId }: { siteId: string }) {
      mutations = useSiteAnnotationMutations("u", siteId);
      return null;
    }
    try {
      await act(async () =>
        root.render(
          createElement(
            QueryClientProvider,
            { client },
            createElement(Consumer, { siteId: "s" }),
          ),
        ),
      );
      for (const operation of [
        async () =>
          expect(
            await mutations.create.mutateAsync({
              title: "Release",
              occurredAt: 1000,
            }),
          ).toEqual(row),
        async () =>
          expect(
            await mutations.update.mutateAsync({
              id: row.id,
              input: { title: "Updated" },
            }),
          ).toMatchObject({ title: "Updated" }),
        async () =>
          expect(await mutations.remove.mutateAsync(row.id)).toBeUndefined(),
      ]) {
        for (const key of [own, other, anotherUser])
          client.setQueryData(key, []);
        await act(operation);
        expect(client.getQueryState(own)?.isInvalidated).toBe(true);
        expect(client.getQueryState(other)?.isInvalidated).toBe(false);
        expect(client.getQueryState(anotherUser)?.isInvalidated).toBe(false);
      }
      expect(requests.map((r) => [r.url, r.init?.method])).toEqual([
        ["/api/private/annotations?siteId=s", "POST"],
        ["/api/private/annotations/a%2F1?siteId=s", "PATCH"],
        ["/api/private/annotations/a%2F1?siteId=s", "DELETE"],
      ]);
      expect(JSON.parse(String(requests[0].init?.body))).toEqual({
        title: "Release",
        occurredAt: 1000,
      });
      expect(JSON.parse(String(requests[1].init?.body))).toEqual({
        title: "Updated",
      });
      await act(async () =>
        root.render(
          createElement(
            QueryClientProvider,
            { client },
            createElement(Consumer, { siteId: "public:s" }),
          ),
        ),
      );
      await act(async () => {
        await expect(
          mutations.create.mutateAsync({
            title: "Forbidden",
            occurredAt: 1000,
          }),
        ).rejects.toThrow("Private site required");
      });
      expect(fetcher).toHaveBeenCalledTimes(3);
    } finally {
      await act(async () => root.unmount());
      client.clear();
      host.remove();
    }
  });
  it("preserves structured errors and handles non-JSON responses", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(json({ error: { code: "missing_scope" } }, 403))
      .mockResolvedValueOnce(new Response("bad gateway", { status: 502 }));
    vi.stubGlobal("fetch", fetcher);
    await expect(
      createAnnotation("s", { title: "Release", occurredAt: 1000 }),
    ).rejects.toMatchObject({
      name: "AnnotationRequestError",
      status: 403,
      code: "missing_scope",
    });
    await expect(
      updateAnnotation("s", "a", { title: "Updated" }),
    ).rejects.toMatchObject({ status: 502, code: "request_failed" });
    await expect(
      createAnnotation("public:s", { title: "Release", occurredAt: 1000 }),
    ).rejects.toThrow("Private site required");
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it("uses bounded management pagination and distinguishes retryable failures", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      json({
        data: {
          items: [row],
          pagination: {
            limit: 20,
            returned: 1,
            hasMore: false,
            nextCursor: null,
          },
        },
      }),
    );
    vi.stubGlobal("fetch", fetcher);
    const client = new QueryClient();
    const options = annotationManagementQueryOptions("u", "s", {
      from: 0,
      to: 2000,
      page: { limit: 20, cursor: "next" },
    });
    try {
      expect(await client.fetchQuery(options)).toMatchObject({ items: [row] });
      expect(fetcher.mock.calls[0][0]).toBe(
        "/api/private/annotations?limit=20&from=0&to=2000&cursor=next&siteId=s",
      );
      const retry = options.retry;
      if (typeof retry !== "function") throw new Error("Expected retry policy");
      expect(retry(0, new AnnotationRequestError(403, "missing_scope"))).toBe(
        false,
      );
      expect(retry(0, new AnnotationRequestError(502, "request_failed"))).toBe(
        true,
      );
      expect(retry(1, new Error("offline"))).toBe(false);
      const forbidden = annotationManagementQueryOptions("u", "public:s");
      expect(forbidden.enabled).toBe(false);
      await expect(
        client.fetchQuery({ ...forbidden, retry: false }),
      ).rejects.toThrow("Private site required");
    } finally {
      client.clear();
    }
  });
});
