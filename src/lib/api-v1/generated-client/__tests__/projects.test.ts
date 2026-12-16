import { describe, expect, it, vi } from "vitest";

import { createApiV1GeneratedClient } from "@/lib/api-v1/generated-client";

describe("generated project client", () => {
  it("retains Web type, request filters, and the conditional update version", async () => {
    const project = {
      id: "project-id",
      teamId: "team-id",
      type: "web",
      name: "Documentation",
      domain: "docs.example.net",
      slug: "documentation",
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
      sharing: { publicEnabled: false, publicSlug: null },
      links: {},
    };
    const fetcher = vi
      .fn<typeof fetch>()
      .mockImplementation(async (input, init) => {
        if (init?.method === "DELETE")
          return new Response(null, { status: 204 });
        const data =
          new URL(String(input)).pathname.endsWith("/projects") &&
          init?.method === "GET"
            ? {
                items: [project],
                pagination: {
                  limit: 10,
                  returned: 1,
                  hasMore: false,
                  nextCursor: null,
                },
              }
            : project;
        return Response.json(
          { data, meta: { requestId: "test" } },
          {
            status: init?.method === "POST" ? 201 : 200,
            headers: { etag: '"version-1"' },
          },
        );
      });
    const client = createApiV1GeneratedClient({
      baseUrl: "https://api.test",
      fetch: fetcher,
    });
    const list = await client.listProjects({
      page: { limit: 10, search: "doc", cursor: "page-2" },
    });
    expect(list).toMatchObject({
      ok: true,
      data: { items: [{ type: "web" }] },
    });
    expect(String(fetcher.mock.calls[0][0])).toBe(
      "https://api.test/api/v1/projects?limit=10&cursor=page-2&search=doc",
    );
    expect(
      await client.createProject({
        name: "Documentation",
        domain: "docs.example.net",
        type: "web",
      }),
    ).toMatchObject({ ok: true });
    expect(await client.getProject(project.id)).toMatchObject({
      ok: true,
      data: project,
    });
    expect(
      await client.updateProject(
        project.id,
        { slug: "new-docs" },
        { ifMatch: '"version-1"' },
      ),
    ).toMatchObject({ ok: true });
    expect(new Headers(fetcher.mock.calls[3][1]?.headers).get("If-Match")).toBe(
      '"version-1"',
    );
    expect(JSON.parse(String(fetcher.mock.calls[3][1]?.body))).toEqual({
      slug: "new-docs",
    });
    expect(await client.deleteProject(project.id)).toMatchObject({ ok: true });
  });
});
