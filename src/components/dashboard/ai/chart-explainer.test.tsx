import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { LayerManagerProvider } from "@insightflare/ui/layer-manager";
import { TooltipProvider } from "@insightflare/ui/tooltip";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AiSettingsClient } from "@/components/dashboard/system-settings/ai-settings-client";
import type { ChartExplainInput } from "@/lib/ai/chart-explanation";
import {
  AI_MODELS,
  defaultAiConfig,
  type PublicAiConfig,
} from "@/lib/ai/config";
import { requestAdminService } from "@/lib/dashboard-api/client/admin-service";
import { getMessages } from "@/lib/i18n/messages";

import { ChartExplainerProvider, ExplainChartButton } from "./chart-explainer";

vi.mock("@/lib/dashboard-api/client/admin-service", () => ({
  requestAdminService: vi.fn(),
}));

// Exit animations never finish without a real layout.
vi.mock("@insightflare/ui/auto-transition", () => ({
  AutoTransition: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

const messages = getMessages("en");
const copy = messages.aiCharts;
const input: ChartExplainInput = {
  locale: "en",
  title: "Sources",
  dimension: "Source",
  timeZone: "UTC",
  period: { from: 0, to: 86_400_000 },
  filtered: false,
  metrics: [{ label: "Views", additive: true }],
  rows: [
    { label: "Google", values: [{ value: 1834, previous: 1702 }] },
    { label: "Bing", values: [{ value: 5 }] },
  ],
  truncated: false,
};

let root: Root, host: HTMLDivElement, client: QueryClient;
const fetcher = vi.fn();
const json = (data: unknown) => new Response(JSON.stringify({ data }));

beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  client = new QueryClient();
  fetcher.mockReset();
  vi.stubGlobal("fetch", fetcher);
});
afterEach(async () => {
  await act(async () => root.unmount());
  client.clear();
  host.remove();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
async function render(node: ReactNode) {
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <LayerManagerProvider>
          <TooltipProvider>{node}</TooltipProvider>
        </LayerManagerProvider>
      </QueryClientProvider>,
    ),
  );
  await settle();
}
const icon = () =>
  document.querySelector<HTMLElement>(`[aria-label="${copy.action}"]`);
const click = async (element: Element | null | undefined) => {
  await act(async () => (element as HTMLElement).click());
  await settle();
};
const button = (label: string) =>
  Array.from(document.querySelectorAll("button")).find((item) =>
    item.textContent?.includes(label),
  );
const explained = (
  getInput: () =>
    ChartExplainInput | null | Promise<ChartExplainInput | null> = () => input,
) => (
  <ChartExplainerProvider siteId="site-a" locale="en" messages={messages}>
    <ExplainChartButton getInput={getInput} />
  </ChartExplainerProvider>
);

describe("chart explanations", () => {
  it("shows no icon outside a signed-in site or when AI is unavailable", async () => {
    await render(<ExplainChartButton getInput={() => input} />);
    expect(icon()).toBeNull();
    expect(fetcher).not.toHaveBeenCalled();

    fetcher.mockResolvedValue(json({ available: false }));
    await render(explained());
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(icon()).toBeNull();
  });

  it("asks once, shows the findings and keeps the answer", async () => {
    fetcher.mockImplementation(async (_url: string, init?: RequestInit) =>
      init?.method === "POST"
        ? json({ status: "ok", findings: ["Google leads with 1,834 views."] })
        : json({ available: true }),
    );
    await render(explained());
    await click(icon());
    expect(document.body.textContent).toContain(
      "Google leads with 1,834 views.",
    );
    expect(document.body.textContent).toContain(copy.notice);
    const [url, init] = fetcher.mock.calls[1]!;
    expect(url).toBe("/api/private/ai/explain-chart?siteId=site-a");
    expect(JSON.parse(init.body)).toEqual(input);

    await click(button(copy.sourceData));
    expect(document.body.textContent).toContain("1,702");
    await click(document.querySelector('[data-slot="dialog-close"]'));
    await click(icon());
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("shows the trend points beside the rows", async () => {
    fetcher.mockImplementation(async (_url: string, init?: RequestInit) =>
      init?.method === "POST"
        ? json({ status: "ok", findings: ["Fine."] })
        : json({ available: true }),
    );
    await render(
      explained(() => ({
        ...input,
        trend: {
          interval: "day",
          series: [{ label: "Google", additive: false }],
          points: [{ at: 0, values: [777] }],
        },
      })),
    );
    await click(icon());
    await click(button(copy.sourceData));
    expect(document.body.textContent).toContain("1,702");
    expect(document.body.textContent).toContain("777");
  });

  it("explains a refusal and offers a retry only when it can help", async () => {
    let reason = "user_limit";
    fetcher.mockImplementation(async (_url: string, init?: RequestInit) =>
      init?.method === "POST"
        ? json({ status: "error", reason })
        : json({ available: true }),
    );
    await render(explained());
    await click(icon());
    expect(document.body.textContent).toContain(copy.errors.user_limit);
    expect(button(copy.retry)).toBeUndefined();

    reason = "unreliable";
    await click(document.querySelector('[data-slot="dialog-close"]'));
    await click(icon());
    expect(document.body.textContent).toContain(copy.errors.unreliable);
    await click(button(copy.retry));
    expect(fetcher).toHaveBeenCalledTimes(4);
  });

  it("opens for the latest click when names arrive out of order", async () => {
    fetcher.mockImplementation(async (_url: string, init?: RequestInit) =>
      init?.method === "POST"
        ? json({ status: "ok", findings: ["Fine."] })
        : json({ available: true }),
    );
    const finish: Array<(value: ChartExplainInput) => void> = [];
    await render(
      explained(() => new Promise((resolve) => finish.push(resolve))),
    );
    await click(icon());
    await click(icon());
    await act(async () => finish[1]!({ ...input, title: "Countries" }));
    await act(async () => finish[0]!({ ...input, title: "Regions" }));
    await settle();
    expect(document.body.textContent).toContain("Countries");
    expect(document.body.textContent).not.toContain("Regions");
  });

  it("does not open without data", async () => {
    fetcher.mockResolvedValue(json({ available: true }));
    await render(explained(() => null));
    await click(icon());
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});

describe("AI settings card", () => {
  const t = messages.systemSettings.ai;
  const config: PublicAiConfig = {
    ...defaultAiConfig(),
    bindingAvailable: true,
    models: AI_MODELS.map(({ id, label }) => ({ id, label, available: false })),
    usage: {
      day: "2026-12-24",
      used: 1200.44,
      reserved: 10,
      providerExhausted: true,
      entries: [
        {
          userId: "u1",
          feature: "chart_explanation",
          model: AI_MODELS[0].id,
          amount: 1200.44,
          inputTokens: 0,
          cachedTokens: 0,
          outputTokens: 0,
          requests: 9,
        },
      ],
    },
    trend: {
      days: 30,
      // Not the day of the browser: the server decides which days are shown.
      today: "2026-12-24",
      points: [
        { day: "2026-12-01", amount: 0, requests: 1 },
        {
          day: "2026-12-24",
          amount: 1200.44,
          requests: 9,
        },
      ],
    },
  };
  const settings = (
    <AiSettingsClient locale="en" messages={messages} userId="admin" />
  );
  const type = async (selector: string, value: string) => {
    const element = document.querySelector<HTMLInputElement>(selector)!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )!.set!.call(element, value);
      element.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };

  it("shows usage by user and saves a valid limit", async () => {
    vi.mocked(requestAdminService).mockImplementation((async (
      route: string,
      options?: { body?: object },
    ) =>
      route === "users"
        ? [{ id: "u1", name: "Alice", username: "alice", email: "" }]
        : { ...config, ...options?.body }) as never);
    await render(settings);
    await settle();
    const text = document.body.textContent!;
    expect(text).toContain("1,210.4 / 8,000");
    expect(text).toContain("Alice");
    expect(text).toContain(t.features.chart_explanation);
    expect(text).toContain(t.providerExhausted);
    expect(text).toContain(t.modelUnavailable);
    expect(text).toContain("1,200 neurons in the last 30 days");

    const save = () => button(messages.systemSettings.save)!;
    expect(save().disabled).toBe(true);
    await type("#ai-daily-limit", "1.5");
    expect(save().disabled).toBe(true);
    await type("#ai-daily-limit", "12000");
    expect(document.body.textContent).toContain(t.costHigh);
    await click(save());
    expect(requestAdminService).toHaveBeenCalledWith("ai-config", {
      method: "PATCH",
      body: { dailyLimit: 12_000 },
    });
    expect(document.body.textContent).toContain("/ 12,000");
  });

  it("keeps an edit but follows changes made elsewhere", async () => {
    let stored = config;
    vi.mocked(requestAdminService).mockImplementation((async (
      route: string,
      options?: { body?: object },
    ) => {
      if (route === "users") return [];
      stored = { ...stored, ...options?.body };
      return stored;
    }) as never);
    await render(settings);
    await type("#ai-daily-limit", "3000");
    stored = { ...stored, enabled: false, userDailyLimit: 50 };
    await act(async () => client.invalidateQueries());
    await settle();
    const field = (id: string) => document.querySelector<HTMLInputElement>(id)!;
    expect(field("#ai-daily-limit").value).toBe("3000");
    expect(field("#ai-user-limit").value).toBe("50");
    expect(field("#ai-enabled").getAttribute("aria-checked")).toBe("false");
    await click(button(messages.systemSettings.save));
    expect(stored).toMatchObject({
      enabled: false,
      dailyLimit: 3000,
      userDailyLimit: 50,
    });
  });

  it("explains a missing binding and a failed load", async () => {
    vi.mocked(requestAdminService).mockResolvedValue({
      ...config,
      bindingAvailable: false,
      usage: null,
      trend: null,
    });
    await render(settings);
    expect(document.body.textContent).toContain(t.bindingMissing);
    expect(document.body.textContent).not.toContain(t.usageTitle);
    expect(document.body.textContent).not.toContain(t.trendTitle);

    client.clear();
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    vi.mocked(requestAdminService).mockRejectedValue(new Error("offline"));
    await render(settings);
    expect(document.body.textContent).toContain(t.loadFailed);
  });
});
