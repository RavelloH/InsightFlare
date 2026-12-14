import { describe, expect, it, vi } from "vitest";

import {
  handleSiteMetaRequest,
  normalizeTarget,
} from "@/lib/edge/resources/site-meta";

const metadata = {
  icon: null,
  title: "Example",
  siteName: null,
  description: null,
  image: null,
  canonicalUrl: null,
  finalUrl: "https://public.com/",
  language: null,
  themeColor: null,
  author: null,
  keywords: null,
  h1: null,
  publishedTime: null,
  modifiedTime: null,
};
const request = (url: string, fields = "title") =>
  new Request(
    `https://app.test/api/private/resources/site-meta?url=${encodeURIComponent(url)}&fields=${fields}`,
  );

describe("site metadata", () => {
  it("rejects unsafe URL forms", () => {
    for (const url of [
      "http://public.com",
      "https://127.1",
      "https://[::1]",
      "https://x.local",
      "https://user:pass@public.com",
      "https://public.com:444",
    ])
      expect(() => normalizeTarget(url)).toThrow();
    expect(normalizeTarget("https://PUBLIC.com/a#fragment").href).toBe(
      "https://public.com/a",
    );
  });
  it("checks every redirect and never forwards client credentials", async () => {
    const fetcher = vi.fn(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        expect(new Headers(init?.headers).has("cookie")).toBe(false);
        return new Response(null, {
          status: 302,
          headers: { location: "https://127.0.0.1/" },
        });
      },
    );
    const response = await handleSiteMetaRequest(
      request("https://public.com"),
      { allowedRuntime: true, fetch: fetcher, rewrite: async () => metadata },
    );
    expect(response.status).toBe(502);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it("caches full metadata and projects each request", async () => {
    let saved: Response | undefined;
    const cache = {
      match: vi.fn(async () => saved?.clone()),
      put: vi.fn(async (_key: RequestInfo | URL, value: Response) => {
        saved = value.clone();
      }),
    } as unknown as Cache;
    const fetcher = vi.fn(async () => {
      return new Response("<title>Example</title>", {
        headers: { "content-type": "text/html" },
      });
    });
    const deps = {
      allowedRuntime: true,
      fetch: fetcher,
      cache,
      rewrite: async () => metadata,
    };
    expect(
      await (
        await handleSiteMetaRequest(
          request("https://public.com", "title"),
          deps,
        )
      ).json(),
    ).toEqual({ ok: true, data: { title: "Example" } });
    expect(
      await (
        await handleSiteMetaRequest(
          request("https://public.com", "finalUrl"),
          deps,
        )
      ).json(),
    ).toEqual({ ok: true, data: { finalUrl: "https://public.com/" } });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it("fails closed outside Workers and rejects unknown fields", async () => {
    expect(
      (
        await handleSiteMetaRequest(request("https://public.com"), {
          allowedRuntime: false,
        })
      ).status,
    ).toBe(503);
    expect(
      (
        await handleSiteMetaRequest(
          request("https://public.com", "firstParagraph"),
        )
      ).status,
    ).toBe(400);
  });
});
