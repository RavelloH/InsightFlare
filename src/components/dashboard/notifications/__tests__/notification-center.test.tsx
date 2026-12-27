import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { LayerManagerProvider } from "@insightflare/ui/layer-manager";
import { TooltipProvider } from "@insightflare/ui/tooltip";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { NotificationCenterClient } from "@/components/dashboard/notifications/notification-center-client";
import { TimeZoneProvider } from "@/components/time-zone-provider";
import { requestAdminService } from "@/lib/dashboard-api/client/admin-service";
import type { NotificationMessageData } from "@/lib/dashboard-api/client/edge";
import type { Locale } from "@/lib/i18n/config";
import { getMessages } from "@/lib/i18n/messages";
import type { NotificationEmailPreviewType } from "@/lib/notifications/message-types";
import {
  NOTIFICATION_PREVIEW_PLACES,
  notificationEmailPreviewMessage,
} from "@/lib/notifications/preview-data";

vi.mock("@/lib/dashboard-api/client/admin-service", async (original) => ({
  ...(await original<object>()),
  requestAdminService: vi.fn(),
}));
vi.mock("@/lib/router", async (original) => ({
  ...(await original<object>()),
  useRouter: () => ({ push: vi.fn() }),
  usePathname: () => "/en/app/inbox",
  useSearchParams: () => new URLSearchParams(),
}));

const messages = getMessages("en");
const copy = messages.notificationCenter;
const NOW = Math.floor(Date.now() / 1000);
const DAY = 86_400;
let container: HTMLDivElement;
let root: Root;
let client: QueryClient;

const message = (
  type: NotificationEmailPreviewType,
  values: Partial<NotificationMessageData> = {},
) =>
  ({
    ...notificationEmailPreviewMessage(type, "en"),
    userId: "me",
    createdAt: NOW,
    ...values,
  }) as NotificationMessageData;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});
afterEach(async () => {
  await act(async () => root.unmount());
  client.clear();
  container.remove();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function render(items: NotificationMessageData[], locale: Locale = "en") {
  const localeMessages = getMessages(locale);
  vi.mocked(requestAdminService).mockImplementation(async (route, options) => {
    if (options?.method === "PATCH") {
      const found = items.find(({ id }) => String(route).endsWith(id));
      return { ...found, readAt: NOW };
    }
    return {
      messages: [...items],
      places: NOTIFICATION_PREVIEW_PLACES,
      unreadAttentionCount: 1,
    };
  });
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <TimeZoneProvider>
          <LayerManagerProvider>
            <TooltipProvider>
              <NotificationCenterClient
                locale={locale}
                messages={localeMessages}
                userId="me"
              />
            </TooltipProvider>
          </LayerManagerProvider>
        </TimeZoneProvider>
      </QueryClientProvider>,
    ),
  );
  await vi.waitFor(async () => {
    await settle();
    expect(triggers().length).toBe(items.length);
  });
}
const triggers = () =>
  Array.from(
    container.querySelectorAll<HTMLElement>('[data-slot="disclosure-trigger"]'),
  );
const settle = () =>
  act(async () => new Promise((resolve) => setTimeout(resolve, 400)));
async function open(index: number) {
  await act(async () => triggers()[index]!.click());
  await settle();
}
const patches = () =>
  vi
    .mocked(requestAdminService)
    .mock.calls.filter(([, options]) => options?.method === "PATCH");

describe("the notification center", () => {
  it("groups messages by day", async () => {
    await render([
      message("report"),
      message("health", { id: "b" }),
      message("change", { id: "c", createdAt: NOW - DAY }),
      message("test", { id: "d", createdAt: NOW - 40 * DAY }),
    ]);
    const days = Array.from(container.querySelectorAll("h2")).map(
      ({ textContent }) => textContent,
    );
    expect(days).toHaveLength(3);
    expect(days.slice(0, 2)).toEqual([
      messages.ranges.today,
      messages.ranges.yesterday,
    ]);
  });

  it("opens a message in place, which marks it as read", async () => {
    await render([message("report", { id: "mine" })]);
    expect(triggers()[0]!.textContent).toContain(copy.tabs.unread);
    await open(0);
    expect(container.textContent).toContain("1,510");
    expect(container.textContent).toContain("/pricing");
    const links = Array.from(container.querySelectorAll("a")).map((link) =>
      link.getAttribute("href"),
    );
    expect(links).toEqual([
      "/en/app/example/example-com",
      "/en/app/example/notifications",
    ]);
    expect(patches()).toEqual([
      [
        "notifications/mine",
        { method: "PATCH", body: { read: true, locale: "en" } },
      ],
    ]);
    expect(triggers()[0]!.textContent).not.toContain(copy.tabs.unread);
    // Again, there is nothing left to mark.
    await open(0);
    await open(0);
    expect(patches()).toHaveLength(1);
  });

  it("keeps what was opened among the unread until leaving them", async () => {
    await render([message("report"), message("change", { id: "b" })]);
    const tab = (label: string) =>
      act(async () =>
        Array.from(container.querySelectorAll<HTMLElement>("[aria-pressed]"))
          .find(({ textContent }) => textContent?.includes(label))!
          .click(),
      );
    await tab(copy.tabDescriptions.unread);
    await vi.waitFor(() => expect(triggers()).toHaveLength(2));
    await open(0);
    expect(triggers()).toHaveLength(2);
    await tab(copy.tabDescriptions.all);
    await tab(copy.tabDescriptions.unread);
    await vi.waitFor(async () => {
      await settle();
      expect(triggers()).toHaveLength(1);
    });
  });

  it("does not read messages for others", async () => {
    await render([message("milestone", { userId: "somebody" })]);
    await open(0);
    expect(container.textContent).toContain("50,240");
    expect(patches()).toEqual([]);
  });

  it("marks a message once, however fast it is opened again", async () => {
    await render([message("report")]);
    let answer = () => {};
    vi.mocked(requestAdminService).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = () => resolve({ ...message("report"), readAt: NOW });
        }),
    );
    for (let clicks = 0; clicks < 3; clicks += 1)
      await act(async () => triggers()[0]!.click());
    expect(patches()).toHaveLength(1);
    await act(async () => answer());
  });

  it("does not count a message twice that a refresh already counted", async () => {
    const items = [message("threshold", { id: "a" })];
    await render(items);
    const attention = () =>
      Array.from(container.querySelectorAll("[aria-pressed]")).find(
        ({ textContent }) =>
          textContent?.includes(copy.tabDescriptions.attention),
      )!.textContent;
    expect(attention()).toContain("1");
    let answer = () => {};
    vi.mocked(requestAdminService).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = () => resolve({ ...items[0], readAt: NOW });
        }),
    );
    await act(async () => triggers()[0]!.click());
    // The one that is left is not in this list.
    items[0] = { ...items[0]!, readAt: NOW };
    await act(async () =>
      Array.from(container.querySelectorAll("button"))
        .find(({ textContent }) => textContent?.includes(copy.refresh))!
        .click(),
    );
    await settle();
    await act(async () => answer());
    await settle();
    expect(attention()).toContain("1");
  });

  it("only points out deliveries that failed", async () => {
    await render([
      message("threshold", {
        deliveryResults: {
          inApp: { status: "sent" },
          email: { status: "failed", reason: "provider_error" },
        },
      }),
      message("insight", {
        id: "b",
        deliveryResults: { email: { status: "sent" } },
      }),
    ]);
    expect(triggers()[0]!.textContent).toContain(copy.emailFailed);
    expect(triggers()[1]!.textContent).not.toContain(copy.emailFailed);
    await open(0);
    expect(container.textContent).toContain(
      `${copy.channels.inApp}: ${copy.channelStatuses.sent}`,
    );
    await open(1);
    expect(container.textContent).toContain(copy.viewInsights);
  });

  it.each([
    ["en", "In-app: sent", "Email: failed, provider rejected the message"],
    ["zh", "站内通知：已发送", "邮件：失败，邮件服务商拒绝发送"],
    ["zh-tw", "站內通知：已傳送", "郵件：失敗，郵件服務商拒絕傳送"],
    [
      "ja",
      "アプリ内：送信済み",
      "メール：失敗、プロバイダーがメッセージを拒否しました",
    ],
  ] as const)(
    "formats footer delivery statuses with localized punctuation in %s",
    async (locale, expectedInApp, expectedEmail) => {
      await render(
        [
          message("threshold", {
            deliveryResults: {
              inApp: { status: "sent" },
              email: { status: "failed", reason: "provider_failed" },
            },
          }),
        ],
        locale,
      );
      await open(0);
      const footer = Array.from(container.querySelectorAll("p")).find((node) =>
        node.textContent?.includes(expectedInApp),
      );
      expect(footer?.textContent).toContain(expectedInApp);
      expect(footer?.textContent).toContain(expectedEmail);
      if (locale !== "en") {
        expect(footer?.textContent).not.toContain(": ");
        expect(footer?.textContent).not.toContain(", ");
      }
    },
  );

  it("says so when a message could not be marked", async () => {
    const error = vi.spyOn(toast, "error");
    await render([message("report")]);
    vi.mocked(requestAdminService).mockRejectedValueOnce(new Error("offline"));
    await open(0);
    expect(error).toHaveBeenCalledWith(copy.markReadFailed);
  });

  it("names days anew once midnight has passed", async () => {
    const local = (day: number) => new Date(2026, 2, day, 12).getTime();
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    try {
      vi.setSystemTime(local(9));
      const at = (time: number) => Math.floor(time / 1000);
      await render([
        message("report", { createdAt: at(local(9)) }),
        message("test", { id: "b", createdAt: at(local(8)) }),
      ]);
      const days = () =>
        Array.from(container.querySelectorAll("h2")).map(
          ({ textContent }) => textContent,
        );
      const before = days();
      expect(before).toContain(messages.ranges.today);
      expect(before).toContain(messages.ranges.yesterday);
      // Two days later, nothing else has changed.
      vi.setSystemTime(local(12));
      await act(async () => vi.advanceTimersByTime(60_000));
      expect(days()).toHaveLength(2);
      expect(days()).not.toContain(messages.ranges.today);
      expect(days()).not.toContain(messages.ranges.yesterday);
    } finally {
      vi.useRealTimers();
    }
  });
});
