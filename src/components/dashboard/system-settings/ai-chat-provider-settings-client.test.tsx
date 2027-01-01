import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { LayerManagerProvider } from "@insightflare/ui/layer-manager";
import { TooltipProvider } from "@insightflare/ui/tooltip";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  ChatProviderResult,
  PublicChatProvider,
} from "@/lib/ai/chat-provider";
import { requestAdminService } from "@/lib/dashboard-api/client/admin-service";
import { getMessages } from "@/lib/i18n/messages";

import { AiChatProviderSettingsClient } from "./ai-chat-provider-settings-client";

vi.mock("@/lib/dashboard-api/client/admin-service", () => ({
  requestAdminService: vi.fn(),
}));
// Exit animations never finish without a real layout.
vi.mock("@insightflare/ui/auto-transition", () => ({
  AutoTransition: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

const messages = getMessages("en");
const t = messages.systemSettings.aiChat;
const provider: PublicChatProvider = {
  enabled: true,
  baseUrl: "https://api.provider.com/v1",
  model: "model-a",
  apiKeyHint: "••••1234",
  reportsUsage: false,
  dailyLimit: 1000,
  userDailyLimit: null,
  shareDetails: false,
  assist: false,
  backgroundDailyLimit: null,
  testedAt: 1,
};
const resultOf = (
  saved: PublicChatProvider | null,
  failure: ChatProviderResult["failure"] = null,
): ChatProviderResult => ({
  state: {
    bindingAvailable: true,
    provider: saved,
  },
  failure,
});

let root: Root, host: HTMLDivElement, client: QueryClient;
let reply: (method: string, body?: object) => ChatProviderResult;

const flush = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
const render = async () => {
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <LayerManagerProvider>
          <TooltipProvider>
            <AiChatProviderSettingsClient messages={messages} userId="admin" />
          </TooltipProvider>
        </LayerManagerProvider>
      </QueryClientProvider>,
    ),
  );
  await flush();
};
const field = (id: string) =>
  document.querySelector<HTMLInputElement>(`#ai-chat-${id}`)!;
const type = (id: string, value: string) =>
  act(async () => {
    field(id).focus();
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!.call(field(id), value);
    field(id).dispatchEvent(new Event("input", { bubbles: true }));
  });
const button = (label: string) =>
  Array.from(document.querySelectorAll("button"))
    .filter((item) => item.textContent?.trim() === label)
    .at(-1)!;
const click = async (label: string) => {
  await act(async () => button(label).click());
  await flush();
};
const sent = () =>
  vi
    .mocked(requestAdminService)
    .mock.calls.filter(([, options]) => options?.method)
    .map(([, options]) => [options!.method, options!.body]);

beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  vi.mocked(requestAdminService).mockReset();
  vi.mocked(requestAdminService).mockImplementation((async (
    _route: string,
    options?: { method?: string; body?: object },
  ) => reply(options?.method ?? "GET", options?.body)) as never);
});
afterEach(async () => {
  await act(async () => root.unmount());
  client.clear();
  host.remove();
});

describe("chat provider settings card", () => {
  it("requires every field, then explains a failed test and keeps the input", async () => {
    let failure: ChatProviderResult["failure"] = {
      reason: "no_tool_call",
      detail: "",
    };
    reply = (method) =>
      method === "GET" || failure
        ? resultOf(null, method === "GET" ? null : failure)
        : resultOf(provider);
    await render();
    expect(document.body.textContent).not.toContain("Alice");
    await type("base-url", "https://api.provider.com/v1");
    await type("model", "model-a");
    await type("daily-limit", "1000");
    expect(field("user-limit").placeholder).toBe("250");
    expect(button(t.testAndSave).disabled).toBe(true);
    await type("api-key", "sk-1234");
    await click(t.testAndSave);
    expect(document.querySelector('[role="alert"]')!.textContent).toBe(
      t.failures.no_tool_call,
    );
    expect(field("api-key").value).toBe("sk-1234");

    failure = { reason: "unauthorized", detail: "401 Bad key" };
    await click(t.testAndSave);
    expect(document.body.textContent).toContain("401 Bad key");

    failure = null;
    await click(t.testAndSave);
    expect(document.querySelector('[role="alert"]')).toBeNull();
    expect(field("api-key").value).toBe("••••1234");
    expect(sent()).toHaveLength(3);
    expect(sent()[2]).toEqual([
      "PATCH",
      {
        baseUrl: "https://api.provider.com/v1",
        model: "model-a",
        apiKey: "sk-1234",
        dailyLimit: 1000,
      },
    ]);
  });

  it("explains estimated usage and saves only what was edited", async () => {
    reply = (_method, body) => resultOf({ ...provider, ...body });
    await render();
    expect(document.body.textContent).toContain(t.usageNotReported);
    await type("user-limit", "0");
    expect(button(messages.systemSettings.save).disabled).toBe(true);
    await type("user-limit", "300");
    await click(messages.systemSettings.save);
    await type("user-limit", "");
    await click(messages.systemSettings.save);
    expect(sent()).toEqual([
      ["PATCH", { userDailyLimit: 300 }],
      ["PATCH", { userDailyLimit: null }],
    ]);
  });

  it("shares event properties and cities only when it is switched on", async () => {
    reply = (_, body) => resultOf({ ...provider, ...body });
    await render();
    const share = document.querySelector<HTMLElement>(
      "#ai-chat-share-details",
    )!;
    expect(share.getAttribute("aria-checked")).toBe("false");
    await act(async () => share.click());
    await click(messages.systemSettings.save);
    expect(sent()).toEqual([["PATCH", { shareDetails: true }]]);
  });

  it("tests the service before it takes over the other tasks", async () => {
    let saved = provider;
    reply = (method, body) => {
      if (method === "PATCH") saved = { ...saved, ...body };
      return resultOf(saved);
    };
    await render();
    expect(field("background-limit")).toBeNull();
    const assist = () =>
      document.querySelector<HTMLElement>("#ai-chat-assist")!;
    await act(async () => assist().click());
    expect(field("background-limit").placeholder).toBe("250");
    // A limit of the field that is hidden again is not saved.
    await type("background-limit", "0");
    expect(button(t.testAndSave).disabled).toBe(true);
    await act(async () => assist().click());
    expect(button(messages.systemSettings.save).disabled).toBe(true);
    await act(async () => assist().click());
    await type("background-limit", "200");
    await click(t.testAndSave);
    expect(sent()).toEqual([
      ["PATCH", { assist: true, backgroundDailyLimit: 200 }],
    ]);
    await click(messages.systemSettings.delete);
    expect(document.body.textContent).toContain(t.deleteConfirmAssist);
  });

  it("restores the hint of the saved key when no new one is typed", async () => {
    reply = () => resultOf(provider);
    await render();
    await act(async () => field("api-key").focus());
    expect(field("api-key").value).toBe("");
    await act(async () => field("api-key").blur());
    expect(field("api-key").value).toBe("••••1234");
    expect(button(messages.systemSettings.save).disabled).toBe(true);
  });

  it("deletes the service after a confirmation", async () => {
    reply = (method) => resultOf(method === "DELETE" ? null : provider);
    await render();
    await click(messages.systemSettings.delete);
    expect(document.body.textContent).toContain(t.deleteConfirm);
    expect(sent()).toHaveLength(0);
    await click(messages.systemSettings.delete);
    expect(sent()).toEqual([["DELETE", undefined]]);
    expect(field("base-url").value).toBe("");
  });

  it("explains a missing binding and a failed load", async () => {
    reply = () => ({
      state: {
        bindingAvailable: false,
        provider: null,
      },
      failure: null,
    });
    await render();
    expect(document.body.textContent).toContain(t.bindingMissing);
    expect(field("model").disabled).toBe(true);

    client.clear();
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    reply = () => {
      throw new Error("offline");
    };
    await render();
    expect(document.body.textContent).toContain(t.loadFailed);
  });
});
