import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  SiteAnnotationsProvider,
  useSiteChartAnnotations,
} from "./site-annotations-context";

const day = 86400000;
const range = { from: day, to: 2 * day };
const item = {
  id: "a",
  siteId: "site-a",
  title: "Release",
  description: "",
  occurredAt: day + 100,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
};
function Consumer({
  siteId,
  enabled = true,
}: {
  siteId: string;
  enabled?: boolean;
}) {
  const { annotations, annotationStatus } = useSiteChartAnnotations(
    siteId,
    range,
    { enabled },
  );
  return (
    <span data-site={siteId} data-status={annotationStatus}>
      {annotations.map((row) => row.title).join(",")}
    </span>
  );
}
let root: Root, host: HTMLDivElement, client: QueryClient;
beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
});
afterEach(async () => {
  await act(async () => root.unmount());
  client.clear();
  host.remove();
  vi.unstubAllGlobals();
});
describe("private site annotation consumers", () => {
  it("does not fetch without private scope or for a mismatched site", async () => {
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <Consumer siteId="site-a" />
        </QueryClientProvider>,
      ),
    );
    expect(fetcher).not.toHaveBeenCalled();
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <SiteAnnotationsProvider siteId="site-a" userId="user">
            <Consumer siteId="site-b" />
            <Consumer siteId="site-a" enabled={false} />
          </SiteAnnotationsProvider>
        </QueryClientProvider>,
      ),
    );
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("deduplicates two active charts within the same site", async () => {
    const fetcher = vi.fn().mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            data: {
              items: [item],
              pagination: {
                limit: 200,
                returned: 1,
                hasMore: false,
                nextCursor: null,
              },
            },
          }),
          { headers: { "content-type": "application/json" } },
        ),
    );
    vi.stubGlobal("fetch", fetcher);
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <SiteAnnotationsProvider siteId="site-a" userId="user">
            <Consumer siteId="site-a" />
            <Consumer siteId="site-a" />
            <Consumer siteId="site-b" />
          </SiteAnnotationsProvider>
        </QueryClientProvider>,
      ),
    );
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(host.querySelectorAll('[data-site="site-a"]')[0].textContent).toBe(
        "Release",
      );
    });
    expect(host.querySelectorAll('[data-site="site-a"]')[1].textContent).toBe(
      "Release",
    );
    expect(host.querySelector('[data-site="site-b"]')?.textContent).toBe("");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("reports failed annotation reads without exposing them to another site", async () => {
    const fetcher = vi.fn().mockImplementation(
      async () =>
        new Response(JSON.stringify({ error: { code: "missing_scope" } }), {
          status: 403,
          headers: { "content-type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetcher);
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <SiteAnnotationsProvider siteId="site-a" userId="user">
            <Consumer siteId="site-a" />
            <Consumer siteId="site-b" />
          </SiteAnnotationsProvider>
        </QueryClientProvider>,
      ),
    );
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(
        host.querySelector('[data-site="site-a"]')?.getAttribute("data-status"),
      ).toBe("error");
    });
    expect(
      host.querySelector('[data-site="site-b"]')?.getAttribute("data-status"),
    ).toBe("ok");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("reports truncated coverage from the shared cache without an extra request", async () => {
    client.setQueryData(
      ["site-annotations", "user", "site-a", "coverage", range.from, range.to],
      { ...range, items: [item], truncated: true },
    );
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <SiteAnnotationsProvider siteId="site-a" userId="user">
            <Consumer siteId="site-a" />
          </SiteAnnotationsProvider>
        </QueryClientProvider>,
      ),
    );
    expect(
      host.querySelector('[data-site="site-a"]')?.getAttribute("data-status"),
    ).toBe("truncated");
    expect(host.querySelector('[data-site="site-a"]')?.textContent).toBe(
      "Release",
    );
    expect(fetcher).not.toHaveBeenCalled();
  });
});
