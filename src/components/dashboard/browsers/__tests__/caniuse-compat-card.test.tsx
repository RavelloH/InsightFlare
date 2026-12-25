import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { LayerManagerProvider } from "@insightflare/ui/layer-manager";
import { TooltipProvider } from "@insightflare/ui/tooltip";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { CanIUseCompatCard } from "@/components/dashboard/browsers/caniuse-compat-card";
import { getMessages } from "@/lib/i18n/messages";

// happy-dom cannot cancel native animations; motion falls back to JS animations without WAAPI.
vi.hoisted(() => {
  Reflect.deleteProperty(Element.prototype, "animate");
});

vi.mock("@/components/dashboard/shell/dashboard-query-provider", () => ({
  useDashboardQueryReady: () => true,
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const usage = { fully_supported: 90, partially_supported: 5 };
const support = (browser: string, stats: Record<string, string>) => ({
  id: browser,
  name: browser,
  browser,
  type: "desktop",
  current_version: "1",
  current_status: "y",
  first_full_version: null,
  first_partial_version: null,
  stats,
});
const feature = {
  id: "sample",
  title: "Sample feature",
  description: "",
  spec: "",
  status: "ls",
  categories: [],
  links: [],
  notes: "",
  notes_by_num: {},
  usage,
  support: {
    browsers: [
      support("Chrome", { "119": "n", "120": "y" }),
      support("Safari", { "17.3": "n", "17.4": "y" }),
      support("Safari on iOS", { "17.4": "n", "18.5-18.7": "y" }),
    ],
  },
};
const browser = (name: string, versions: Record<string, number>) => {
  const counts = (visitors: number) => ({
    views: visitors,
    visitors,
    sessions: visitors,
  });
  return {
    browser: name,
    ...counts(Object.values(versions).reduce((sum, count) => sum + count, 0)),
    versions: Object.entries(versions).map(([label, visitors]) => ({
      key: label,
      label,
      ...counts(visitors),
    })),
  };
};

let container: HTMLDivElement;
let root: Root;
let client: QueryClient;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  client = new QueryClient();
});

afterEach(async () => {
  await act(async () => root.unmount());
  client.clear();
  container.remove();
  vi.unstubAllGlobals();
});

it("counts Safari by minor version, on iOS too", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string) =>
      Response.json(
        input.includes("/feature/")
          ? feature
          : input.endsWith("/hot/")
            ? [{ rank: 1, id: "sample", title: feature.title, score: 1, usage }]
            : [],
      ),
    ),
  );
  const transport = vi.fn(async () => ({
    ok: true,
    data: [
      browser("Chrome", { "120": 40 }),
      browser("Safari", { "17.3": 10, "17.4": 10 }),
      browser("Mobile Safari", { "17.4": 10, "18.6": 30 }),
    ],
  }));
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <LayerManagerProvider>
          <TooltipProvider>
            <CanIUseCompatCard
              locale="en"
              messages={getMessages("en")}
              siteId="site-1"
              window={{
                from: 0,
                to: 1,
                interval: "day",
                timeZone: "UTC",
                preset: "custom",
              }}
              filters={{ version: 1, root: null }}
              transport={transport as never}
            />
          </TooltipProvider>
        </LayerManagerProvider>
      </QueryClientProvider>,
    );
  });

  // Chrome 40, Safari 10 and iOS 30 of 100 visitors support the feature.
  await vi.waitFor(() => expect(container.textContent).toContain("80%"));
  expect(transport).toHaveBeenCalledWith(
    "/api/private/browser-version-breakdown",
    expect.objectContaining({ versionLimit: 0, minorVersions: 1 }),
    expect.anything(),
  );
});
