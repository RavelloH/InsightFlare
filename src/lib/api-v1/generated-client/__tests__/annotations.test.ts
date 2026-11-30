import { describe, expect, it, vi } from "vitest";

import { createApiV1GeneratedClient } from "@/lib/api-v1/generated-client";

describe("generated annotation client", () => {
  it("serializes range and cursor, encodes paths, and handles CRUD envelopes", async () => {
    const row = {
      id: "anno/1",
      siteId: "site/1",
      occurredAt: 1000,
      title: "Release",
      description: "",
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
    };
    const requests: { url: string; init?: RequestInit }[] = [];
    const fetcher = vi
      .fn<typeof fetch>()
      .mockImplementation(async (url, init) => {
        requests.push({ url: String(url), init });
        if (init?.method === "DELETE")
          return new Response(null, { status: 204 });
        const data =
          requests.length === 1
            ? {
                items: [row],
                pagination: {
                  limit: 10,
                  returned: 1,
                  hasMore: false,
                  nextCursor: null,
                },
              }
            : row;
        return new Response(
          JSON.stringify({
            data,
            meta: { requestId: "test" },
          }),
          {
            status: init?.method === "POST" ? 201 : 200,
            headers: { "content-type": "application/json" },
          },
        );
      });
    const client = createApiV1GeneratedClient({
      baseUrl: "https://api.test",
      fetch: fetcher,
    });
    expect(
      (
        await client.listAnnotations("site/1", {
          from: 0,
          to: 2000,
          page: { limit: 10, cursor: "signed" },
        })
      ).ok,
    ).toBe(true);
    expect(
      (
        await client.createAnnotation("site/1", {
          title: " Release ",
          occurredAt: 1000,
        })
      ).ok,
    ).toBe(true);
    expect((await client.getAnnotation("site/1", "anno/1")).ok).toBe(true);
    expect(
      (await client.updateAnnotation("site/1", "anno/1", { title: "Updated" }))
        .ok,
    ).toBe(true);
    expect((await client.deleteAnnotation("site/1", "anno/1")).ok).toBe(true);
    expect(requests.map((r) => r.init?.method)).toEqual([
      "GET",
      "POST",
      "GET",
      "PATCH",
      "DELETE",
    ]);
    expect(requests[0].url).toBe(
      "https://api.test/api/v1/sites/site%2F1/annotations?from=0&to=2000&limit=10&cursor=signed",
    );
    expect(requests[2].url).toBe(
      "https://api.test/api/v1/sites/site%2F1/annotations/anno%2F1",
    );
    expect(JSON.parse(String(requests[1].init?.body))).toEqual({
      title: "Release",
      occurredAt: 1000,
    });
    expect(JSON.parse(String(requests[3].init?.body))).toEqual({
      title: "Updated",
    });
  });
});
