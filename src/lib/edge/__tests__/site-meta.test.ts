import { afterEach, describe, expect, it, vi } from "vitest";

import { registerHotspotCollector } from "@/lib/edge/analytics-engine/hotspot-collector";
import {
  createInvocationLogger,
  runWithInvocationLogger,
} from "@/lib/edge/observability/logger";
import {
  handleSiteMetaRequest,
  normalizeTarget,
  rewriteMetadata,
  SITE_META_USER_AGENT,
  siteMetadataRuntimeEnabled,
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

/** The answer a caller gets, and the reason that is only recorded. */
async function observe(...args: Parameters<typeof handleSiteMetaRequest>) {
  const logger = createInvocationLogger({
    source: "worker",
    trigger: "request",
  });
  const collector = registerHotspotCollector(logger);
  const response = await runWithInvocationLogger(logger, () =>
    handleSiteMetaRequest(...args),
  );
  return {
    status: response.status,
    body: await response.json(),
    recorded: collector.snapshot().siteMeta,
  };
}
const noMetadata = (outcome: string, cached = false) => ({
  status: 200,
  body: { ok: true, data: { title: null } },
  recorded: { outcome, cached },
});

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
  it("invokes native fetch with the global receiver and bypasses legacy cached failures", async () => {
    const fetcher = vi.fn(function (this: unknown) {
      if (this !== globalThis) throw new TypeError("Illegal invocation");
      return Promise.resolve(
        new Response("<title>Example</title>", {
          headers: { "content-type": "text/html" },
        }),
      );
    });
    vi.stubGlobal("fetch", fetcher);
    try {
      const cache = {
        match: vi.fn(async (key: RequestInfo | URL) =>
          new URL(
            key instanceof Request ? key.url : String(key),
          ).pathname.endsWith("/v3")
            ? Response.json({ error: "Unable to fetch metadata" })
            : undefined,
        ),
        put: vi.fn(async () => {}),
      };
      const result = await handleSiteMetaRequest(
        request("https://public.com"),
        {
          allowedRuntime: true,
          cache,
          rewrite: async () => metadata,
        },
      );
      expect(result.status).toBe(200);
      expect(await result.json()).toEqual({
        ok: true,
        data: { title: "Example" },
      });
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(cache.match).toHaveBeenCalledWith(
        expect.objectContaining({
          url: expect.stringContaining(
            "/__insightflare_internal/site-meta/v4?",
          ),
        }),
      );
      expect(cache.put).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it("checks every redirect and never forwards client credentials", async () => {
    const fetcher = vi.fn(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        expect(headers.has("cookie")).toBe(false);
        expect(headers.get("user-agent")).toBe(SITE_META_USER_AGENT);
        return new Response(null, {
          status: 302,
          headers: { location: "https://127.0.0.1/" },
        });
      },
    );
    expect(
      await observe(request("https://public.com"), {
        allowedRuntime: true,
        fetch: fetcher,
        rewrite: async () => metadata,
      }),
    ).toEqual(noMetadata("badRedirect"));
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

// Drive the raw HTMLRewriter callbacks independently of the Worker runtime.
// The companion scripts/site-metadata-runtime-smoke.mjs exercises actual
// HTMLRewriter semantics with the same relative-path and entity cases.
type RawHandler = {
  element?: (element: {
    getAttribute: (name: string) => string | null;
    onEndTag: (callback: () => void) => void;
  }) => void;
  text?: (chunk: { text: string }) => void;
};
type Event = {
  selector: string;
  attrs?: Record<string, string>;
  chunks?: string[];
};
function installRewriter(events: Event[]) {
  class CallbackRewriter {
    private handlers = new Map<string, RawHandler>();
    on(selector: string, handler: RawHandler) {
      this.handlers.set(selector, handler);
      return this;
    }
    transform(response: Response) {
      for (const event of events) {
        const handler = this.handlers.get(event.selector);
        if (!handler) throw new Error("Unexpected selector: " + event.selector);
        let end: (() => void) | undefined;
        handler.element?.({
          getAttribute: (name) => event.attrs?.[name] ?? null,
          onEndTag: (callback) => {
            end = callback;
          },
        });
        for (const text of event.chunks ?? []) handler.text?.({ text });
        end?.();
      }
      return response;
    }
  }
  vi.stubGlobal("HTMLRewriter", CallbackRewriter);
}
const metaEvent = (name: string, content: string, property = false): Event => ({
  selector: "meta[content]",
  attrs: { [property ? "property" : "name"]: name, content },
});
const linkEvent = (rel: string, href: string): Event => ({
  selector: "link[rel][href]",
  attrs: { rel, href },
});

describe("HTMLRewriter metadata callbacks", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("uses the first base, normal favicon before touch icons, and decodes text and URLs", async () => {
    installRewriter([
      { selector: "html", attrs: { lang: "en" } },
      { selector: "base[href]", attrs: { href: "/assets/" } },
      { selector: "base[href]", attrs: { href: "/ignored/" } },
      { selector: "title", chunks: ["Actual &amp;", " title"] },
      { selector: "title", chunks: ["Ignored"] },
      { selector: "h1", chunks: ["Heading &#x4e2d; &#65;"] },
      { selector: "h1", chunks: ["Ignored"] },
      metaEvent("og:site_name", " Site  name ", true),
      metaEvent("og:description", "Example &copy; &unknown; &#0;", true),
      metaEvent("og:description", "ignored", true),
      metaEvent("og:image", "image.png?x=1&amp;y=2", true),
      metaEvent("theme-color", "#abcdef"),
      metaEvent("author", "Jane"),
      metaEvent("keywords", "one, two"),
      metaEvent("article:published_time", "2026-01-01", true),
      metaEvent("article:modified_time", "2026-02-01", true),
      linkEvent("apple-touch-icon", "/touch.png"),
      linkEvent("icon", "javascript:alert(1)"),
      linkEvent("icon", "https://127.0.0.1/a.png"),
      linkEvent("SHORTCUT ICON", "favicon.svg?x=1&amp;y=2"),
      linkEvent("canonical", "../home"),
    ]);
    vi.stubGlobal("Cloudflare", {
      compatibilityFlags: { global_fetch_strictly_public: true },
    });
    expect(siteMetadataRuntimeEnabled()).toBe(true);
    const result = await rewriteMetadata(
      "<html></html>",
      "https://public.com/redirected/path",
    );
    expect(result).toEqual({
      title: "Actual & title",
      h1: "Heading 中 A",
      siteName: "Site name",
      description: "Example © &unknown; �",
      image: "https://public.com/assets/image.png?x=1&y=2",
      icon: "https://public.com/assets/favicon.svg?x=1&y=2",
      canonicalUrl: "https://public.com/home",
      finalUrl: "https://public.com/redirected/path",
      language: "en",
      themeColor: "#abcdef",
      author: "Jane",
      keywords: "one, two",
      publishedTime: "2026-01-01",
      modifiedTime: "2026-02-01",
    });
  });
  it("uses fallback metadata and bounds malformed or oversized values", async () => {
    installRewriter([
      { selector: "html" },
      { selector: "base[href]", attrs: { href: "https://[" } },
      { selector: "title", chunks: ["x".repeat(3000), "ignored"] },
      { selector: "h1", chunks: ["y".repeat(3000), "ignored"] },
      metaEvent("twitter:title", "Twitter title"),
      metaEvent("description", "Plain description"),
      metaEvent("twitter:image", "https://user:password@public.com/image"),
      metaEvent("article:author", "Article author", true),
      metaEvent("og:url", "/canonical", true),
      linkEvent("icon", "x".repeat(3000)),
      linkEvent("icon", "https://["),
      linkEvent("apple-touch-icon-precomposed", "/touch.png"),
    ]);
    const result = await rewriteMetadata("", "https://public.com/path");
    expect(result).toMatchObject({
      title: "Twitter title",
      h1: "y".repeat(1024),
      description: "Plain description",
      image: null,
      icon: "https://public.com/touch.png",
      author: "Article author",
      canonicalUrl: "https://public.com/canonical",
      language: null,
    });
  });
  it("represents absent fields without guessing an icon", async () => {
    installRewriter([]);
    expect(await rewriteMetadata("", "https://public.com/")).toEqual({
      ...metadata,
      title: null,
    });
  });
});

describe("metadata fetch boundaries", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });
  const html = (body: string) =>
    new Response(body, { headers: { "content-type": "text/html" } });
  it("limits body size and resolves relative redirects before parsing", async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(null, { status: 302, headers: { location: "/next" } }),
      )
      .mockResolvedValueOnce(html("x".repeat(256 * 1024)));
    const rewrite = vi.fn(async () => metadata);
    const response = await handleSiteMetaRequest(
      request("https://public.com"),
      {
        allowedRuntime: true,
        fetch: fetcher,
        rewrite,
      },
    );
    expect(response.status).toBe(200);
    expect(rewrite).toHaveBeenCalledWith(
      "x".repeat(128 * 1024),
      "https://public.com/next",
    );
    expect(fetcher).toHaveBeenLastCalledWith(
      "https://public.com/next",
      expect.objectContaining({ redirect: "manual", credentials: "omit" }),
    );
  });
  it("rejects non-HTML responses and negatively caches upstream failures", async () => {
    let saved: Response | undefined;
    const cache = {
      match: vi.fn(async () => saved?.clone()),
      put: vi.fn(async (_key: RequestInfo | URL, response: Response) => {
        saved = response.clone();
      }),
    } as unknown as Cache;
    const fetcher = vi.fn(
      async () =>
        new Response("binary", { headers: { "content-type": "image/png" } }),
    );
    const deps = {
      allowedRuntime: true,
      fetch: fetcher,
      cache,
      rewrite: vi.fn(async () => metadata),
    };
    expect(await observe(request("https://public.com"), deps)).toEqual(
      noMetadata("notHtml"),
    );
    expect(saved?.headers.get("cache-control")).toContain("max-age=3600");
    expect(await observe(request("https://public.com"), deps)).toEqual(
      noMetadata("notHtml", true),
    );
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(deps.rewrite).not.toHaveBeenCalled();
  });
  it.each([
    [401, "blocked"],
    [403, "blocked"],
    [451, "blocked"],
    [404, "notFound"],
    [410, "notFound"],
    [429, "rateLimited"],
    [400, "badStatus"],
    [503, "serverError"],
  ])("answers a %i page without metadata as %s", async (status, outcome) => {
    const fetcher = vi.fn(
      async () =>
        new Response("<title>Denied</title>", {
          status,
          headers: { "content-type": "text/html" },
        }),
    );
    expect(
      await observe(request("https://public.com"), {
        allowedRuntime: true,
        fetch: fetcher,
      }),
    ).toEqual(noMetadata(outcome));
  });
  it("still reports a failure of its own parser and does not cache it", async () => {
    const put = vi.fn(async () => {});
    const result = await observe(request("https://public.com"), {
      allowedRuntime: true,
      fetch: async () => html("<title>Example</title>"),
      cache: { match: async () => undefined, put },
      rewrite: async () => {
        throw new Error("parser failed");
      },
    });
    expect(result.status).toBe(502);
    expect(result.recorded).toBeUndefined();
    expect(put).not.toHaveBeenCalled();
  });
  it("treats a page that breaks off while it is read as unreachable", async () => {
    const body = new ReadableStream({
      pull(controller) {
        controller.error(new Error("connection reset"));
      },
    });
    expect(
      await observe(request("https://public.com"), {
        allowedRuntime: true,
        fetch: async () =>
          new Response(body, { headers: { "content-type": "text/html" } }),
      }),
    ).toEqual(noMetadata("unreachable"));
  });
  it("handles cache unavailability without preventing a successful request", async () => {
    const cache = {
      match: vi.fn(async () => {
        throw new Error("cache unavailable");
      }),
      put: vi.fn(async () => {
        throw new Error("cache unavailable");
      }),
    } as unknown as Cache;
    const fetcher = vi.fn(async () => html("<title>Example</title>"));
    expect(
      (
        await handleSiteMetaRequest(request("https://public.com"), {
          allowedRuntime: true,
          fetch: fetcher,
          cache,
          rewrite: async () => metadata,
        })
      ).status,
    ).toBe(200);
    fetcher.mockRejectedValueOnce(new Error("upstream unavailable"));
    expect(
      await observe(request("https://public.com"), {
        allowedRuntime: true,
        fetch: fetcher,
        cache,
      }),
    ).toEqual(noMetadata("unreachable"));
  });
  it("aborts a slow fetch at the request deadline", async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | null | undefined;
    const fetcher = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      signal = init?.signal;
      return new Promise<Response>((_, reject) =>
        signal?.addEventListener("abort", () => reject(new Error("aborted")), {
          once: true,
        }),
      );
    });
    const result = observe(request("https://public.com"), {
      allowedRuntime: true,
      fetch: fetcher,
    });
    await vi.advanceTimersByTimeAsync(5001);
    expect(await result).toEqual(noMetadata("timeout"));
    expect(signal?.aborted).toBe(true);
  });
  it("rejects self requests, missing redirects, redirect loops and empty bodies", async () => {
    const fetcher = vi.fn(
      async () =>
        new Response(null, { status: 302, headers: { location: "/loop" } }),
    );
    const deps = {
      allowedRuntime: true,
      fetch: fetcher,
      rewrite: async () => metadata,
    };
    const sameHost = new Request(
      "https://public.com/api/private/resources/site-meta?url=https%3A%2F%2Fpublic.com&fields=icon",
    );
    expect((await handleSiteMetaRequest(sameHost, deps)).status).toBe(400);
    expect(fetcher).not.toHaveBeenCalled();
    expect(await observe(request("https://public.com"), deps)).toEqual(
      noMetadata("badRedirect"),
    );
    expect(fetcher).toHaveBeenCalledTimes(4);
    fetcher.mockResolvedValueOnce(new Response(null, { status: 302 }));
    expect(await observe(request("https://public.com"), deps)).toEqual(
      noMetadata("badRedirect"),
    );
    fetcher.mockResolvedValueOnce(
      new Response(null, { headers: { "content-type": "text/html" } }),
    );
    expect(await observe(request("https://public.com"), deps)).toEqual(
      noMetadata("emptyBody"),
    );
  });
  it("does not follow a redirect back to the application host", async () => {
    const fetcher = vi.fn(
      async () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://app.test/private" },
        }),
    );
    expect(
      await observe(request("https://public.com"), {
        allowedRuntime: true,
        fetch: fetcher,
      }),
    ).toEqual(noMetadata("badRedirect"));
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it("rejects missing parameters and never makes real requests in Demo", async () => {
    const fetcher = vi.fn();
    const deps = { allowedRuntime: true, fetch: fetcher };
    expect(
      (await handleSiteMetaRequest(request("not a url"), deps)).status,
    ).toBe(400);
    expect(
      (await handleSiteMetaRequest(request("https://public.com", ""), deps))
        .status,
    ).toBe(400);
    vi.stubEnv("VITE_DEMO_MODE", "1");
    const response = await handleSiteMetaRequest(
      request("https://public.com", "icon,title,icon"),
      deps,
    );
    expect(await response.json()).toEqual({
      ok: true,
      data: { icon: null, title: null },
    });
    expect(fetcher).not.toHaveBeenCalled();
  });
});
