import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { LayerManagerProvider } from "@insightflare/ui/layer-manager";
import { TooltipProvider } from "@insightflare/ui/tooltip";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  AI_BACKGROUND_USER_ID,
  AI_MODELS,
  type AiUsageReport,
  defaultAiConfig,
} from "@/lib/ai/config";
import { requestAdminService } from "@/lib/dashboard-api/client/admin-service";
import { getMessages } from "@/lib/i18n/messages";

import { AiManagementClient } from "./ai-management-client";

vi.mock("@/lib/dashboard-api/client/admin-service", () => ({
  requestAdminService: vi.fn(),
}));
// Exit animations never finish without a real layout.
vi.mock("@insightflare/ui/auto-transition", () => ({
  AutoTransition: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock("@insightflare/product-ui/charts", () => ({
  createEventTrendChartSeries: (series: unknown) => series,
  createEventTrendChartData: (data: unknown) => data,
  EventTrendBarChart: ({ data }: { data: { totalEvents: number }[] }) => (
    <output>{data.map(({ totalEvents }) => totalEvents).join(" ")}</output>
  ),
}));
let search = "";
vi.mock("@/lib/dashboard/client/history", async (original) => ({
  ...(await original<object>()),
  useLiveSearchParams: () => new URLSearchParams(search),
}));

const messages = getMessages("en");
const t = messages.aiUsage;
const entry = {
  feature: "conversation",
  model: "model-a",
  inputTokens: 0,
  cachedTokens: 0,
  outputTokens: 0,
};
const tokens: AiUsageReport = {
  days: 3,
  lastDay: "2026-12-30",
  used: 840,
  reserved: 60,
  providerExhausted: true,
  points: [
    { day: "2026-12-28", feature: "conversation", amount: 100, requests: 1 },
    { day: "2026-12-30", feature: "connection_test", amount: 40, requests: 1 },
    { day: "2026-12-30", feature: "conversation", amount: 800, requests: 3 },
  ],
  entries: [
    {
      ...entry,
      userId: "u1",
      amount: 705,
      inputTokens: 500,
      cachedTokens: 400,
      requests: 3,
    },
    { ...entry, userId: "gone", amount: 235, inputTokens: 300, requests: 2 },
  ],
};
const neurons: AiUsageReport = {
  ...tokens,
  used: 12,
  reserved: 0,
  providerExhausted: false,
  points: [
    { day: "2026-12-30", feature: "conversation", amount: 12, requests: 2 },
  ],
  entries: [
    {
      ...entry,
      userId: "u1",
      feature: "chart_explanation",
      model: AI_MODELS[0].id,
      amount: 9,
      requests: 1,
    },
    {
      ...entry,
      userId: AI_BACKGROUND_USER_ID,
      feature: "report_summary",
      model: AI_MODELS[0].id,
      amount: 3,
      requests: 1,
    },
  ],
};

let root: Root, host: HTMLDivElement, client: QueryClient;
let connected: boolean;
let usage: (unit: string) => AiUsageReport | null;

const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
const render = async () => {
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <LayerManagerProvider>
          <TooltipProvider>
            <AiManagementClient
              locale="en"
              messages={messages}
              userId="admin"
            />
          </TooltipProvider>
        </LayerManagerProvider>
      </QueryClientProvider>,
    ),
  );
  await settle();
  await settle();
};
const text = () => document.body.textContent!;
const settings = () =>
  ["ai-chat-provider-settings", "ai-settings"].filter((id) =>
    document.getElementById(id),
  );
const press = async (label: string) => {
  const tab = Array.from(
    document.querySelectorAll<HTMLElement>('[role="tab"]'),
  ).find((item) => item.textContent === label)!;
  await act(async () => {
    tab.dispatchEvent(
      new MouseEvent("mousedown", { bubbles: true, button: 0 }),
    );
  });
  await settle();
};
const asked = () =>
  vi
    .mocked(requestAdminService)
    .mock.calls.filter(([route]) => route === "ai-usage")
    .map(([, options]) => options?.params);

beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  connected = true;
  search = "";
  usage = (unit) => (unit === "tokens" ? tokens : neurons);
  vi.mocked(requestAdminService).mockReset();
  vi.mocked(requestAdminService).mockImplementation((async (
    route: string,
    options?: { params?: { unit: string } },
  ) => {
    if (route === "users") return [{ id: "u1", name: "Alice" }];
    if (route === "ai-usage") return usage(options!.params!.unit);
    if (route === "ai-config")
      return {
        ...defaultAiConfig(),
        bindingAvailable: true,
        models: AI_MODELS.map(({ id, label }) => ({ id, label })),
      };
    return {
      state: {
        bindingAvailable: true,
        provider: connected
          ? {
              enabled: true,
              baseUrl: "https://api.provider.com/v1",
              model: "model-a",
              apiKeyHint: "••••1234",
              reportsUsage: true,
              dailyLimit: 1000,
              userDailyLimit: null,
              testedAt: 1,
            }
          : null,
      },
      failure: null,
    };
  }) as never);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  client.clear();
});

describe("AI services page", () => {
  it("shows what the connected service used, by whom and for what", async () => {
    await render();
    expect(asked()).toEqual([{ unit: "tokens", days: 30 }]);
    // Requests that still run count towards the limit.
    expect(text()).toContain("900");
    expect(text()).toContain("90% of 1,000 tokens");
    expect(text()).toContain("940");
    expect(text()).toContain("188 tokens each");
    expect(text()).toContain("50%");
    expect(text()).toContain(t.providerExhausted);
    // Days without a request are part of the chart.
    expect(document.querySelector("output")!.textContent).toBe("100 0 840");
    expect(text()).toContain("Alice");
    expect(text()).toContain("75%");
    // A deleted user keeps the usage, without a name.
    expect(text()).toContain("gone");
    expect(text()).toContain(t.features.conversation);
    expect(settings()).toEqual(["ai-chat-provider-settings"]);
    await press(t.requests);
    expect(document.querySelector("output")!.textContent).toBe("1 0 4");
  });

  it("puts the settings first until a service is connected", async () => {
    const usageFirst = () =>
      Boolean(
        document
          .querySelector("output")!
          .compareDocumentPosition(
            document.querySelector("#ai-chat-provider-settings")!,
          ) & Node.DOCUMENT_POSITION_FOLLOWING,
      );
    await render();
    expect(usageFirst()).toBe(true);
    connected = false;
    client.clear();
    await act(async () => root.render(null));
    await render();
    expect(usageFirst()).toBe(false);
  });

  it("shows Workers AI on its own tab, whose unit is not mixed", async () => {
    search = "service=workers-ai";
    await render();
    expect(asked()).toEqual([{ unit: "neurons", days: 30 }]);
    expect(text()).toContain("0.2% of 8,000 neurons");
    expect(text()).toContain("6 neurons each");
    expect(text()).toContain(t.background);
    expect(text()).toContain(t.features.report_summary);
    expect(text()).not.toContain(t.cached);
    expect(settings()).toEqual(["ai-settings"]);
    await press(t.model);
    expect(text()).toContain(AI_MODELS[0].label);
    expect(text()).toContain("100%");
  });

  it("keeps the settings when usage is missing or cannot be read", async () => {
    usage = () => null;
    await render();
    expect(text()).not.toContain(t.today);
    expect(settings()).toEqual(["ai-chat-provider-settings"]);

    usage = () => {
      throw new Error("offline");
    };
    client.clear();
    await act(async () => root.render(null));
    await render();
    expect(text()).toContain(t.loadFailed);
    expect(settings()).toEqual(["ai-chat-provider-settings"]);
  });

  it("says so when nothing was used", async () => {
    usage = () => ({
      ...tokens,
      used: 0,
      reserved: 0,
      points: [],
      entries: [],
    });
    await render();
    expect(text()).toContain(t.empty);
    expect(text()).toContain("— tokens each");
  });
});
