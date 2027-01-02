// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { LayerManagerProvider } from "@insightflare/ui/layer-manager";
import { TooltipProvider } from "@insightflare/ui/tooltip";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { requestAdminService } from "@/lib/dashboard-api/client/admin-service";
import { fetchAdminSites } from "@/lib/dashboard-api/client/edge";
import { getMessages } from "@/lib/i18n/messages";

import { PersonalChannelsCard } from "./personal-channels-card";

vi.mock("@/lib/dashboard-api/client/admin-service", () => ({
  requestAdminService: vi.fn(),
}));
vi.mock("@/lib/dashboard-api/client/edge", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  fetchAdminSites: vi.fn(),
}));
vi.mock("@/components/time-zone-provider", () => ({
  useAccountPreferences: () => ({ timeZone: "UTC" }),
}));
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn() },
}));
vi.mock("@insightflare/ui/auto-resizer", () => ({
  AutoResizer: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock("@insightflare/ui/auto-transition", () => ({
  AutoTransition: ({ children }: { children: ReactNode }) => (
    <div>{children}</div>
  ),
}));

const messages = getMessages("en");
const copy = messages.notificationChannels;

const channel = {
  id: "channel-1",
  owner: { userId: "user-1" },
  provider: "webhook",
  name: "Ops",
  hint: "hooks.example.com/…",
  enabled: true,
  scope: { teamIds: ["team-1"], siteIds: ["site-1", "gone-site-id"] },
  locale: "en",
  disclosure: "summary",
  configVersion: 2,
  rules: [],
};
describe("the personal channels", () => {
  let root: Root;
  let client: QueryClient;
  let list: { channels: unknown[] };
  let reply: (path: string, method: string) => unknown;
  let preferences: Record<string, unknown>;
  const request = vi.mocked(requestAdminService);

  beforeEach(() => {
    vi.clearAllMocks();
    list = { channels: [channel] };
    reply = () => ({});
    preferences = { email: true };
    request.mockImplementation((async (
      path: string,
      options?: { method?: string },
    ) => {
      if (options?.method) return reply(path, options.method);
      return path === "notifications/preferences" ? preferences : list;
    }) as never);
    vi.mocked(fetchAdminSites).mockResolvedValue([
      { id: "site-1", name: "Site", domain: "example.com", teamId: "team-1" },
    ] as never);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    client.clear();
    document.body.replaceChildren();
  });

  const render = async () => {
    client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    const container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <LayerManagerProvider>
            <TooltipProvider>
              <PersonalChannelsCard
                locale="en"
                messages={messages}
                userId="user-1"
                email="me@example.test"
                teams={[
                  { id: "team-1", name: "Mine", membershipRole: "owner" },
                  { id: "team-2", name: "Not joined" },
                ]}
              />
            </TooltipProvider>
          </LayerManagerProvider>
        </QueryClientProvider>,
      ),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  };

  const named = (text: string) =>
    Array.from(
      document.querySelectorAll<HTMLElement>("button,[role=button]"),
    ).filter(
      (item) =>
        item.textContent?.trim() === text ||
        item.getAttribute("aria-label") === text,
    );
  const click = (text: string, index = 0) =>
    act(async () => {
      const target = named(text).at(index);
      expect(target, text).toBeDefined();
      target!.click();
    });
  const press = (labelText: string) =>
    act(async () => {
      const label = Array.from(document.querySelectorAll("label")).find(
        (item) => item.textContent?.trim() === labelText,
      );
      expect(label, labelText).toBeDefined();
      label!
        .querySelector<HTMLElement>("[role=checkbox],[role=switch]")!
        .click();
    });
  const type = (id: string, value: string) =>
    act(async () => {
      const field = document.querySelector<HTMLInputElement>(`#${id}`)!;
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )!.set!.call(field, value);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
  const writes = () =>
    request.mock.calls.filter(([, options]) => options?.method);

  it("shows only joined teams and the latest delivery of a channel", async () => {
    list = {
      channels: [
        { ...channel, lastDelivery: { status: "failed", at: 1_800_000_000 } },
      ],
    };
    await render();
    expect(fetchAdminSites).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain("1 teams");
    expect(document.body.textContent).toContain(
      copy.lastDelivery.statuses.failed,
    );
    expect(document.body.textContent).toContain("2027");
  });

  it("says when a channel has not been sent to", async () => {
    await render();
    expect(document.body.textContent).toContain(copy.lastDelivery.none);
  });

  it("shows its frame while the channels are loading", async () => {
    request.mockImplementation((() => new Promise(() => {})) as never);
    await render();
    expect(document.body.textContent).toContain(copy.title);
    expect(document.body.textContent).toContain(messages.common.loading);
  });

  it("offers to add the first channel", async () => {
    list = { channels: [] };
    await render();
    // The email channel is there without anything being added.
    expect(document.body.textContent).not.toContain(copy.empty);
    expect(document.body.textContent).toContain("me@example.test");
    expect(named(`${copy.delete}: ${copy.providers.email}`)).toHaveLength(0);
    await click(copy.add, -1);
    expect(document.body.textContent).toContain(copy.createTitle);
  });

  it("says when the channels cannot be loaded", async () => {
    request.mockRejectedValue(new Error("down"));
    await render();
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain(copy.loadFailed),
    );
  });

  it("reports what a test message came to", async () => {
    await render();
    const test = `${copy.test}: Ops`;
    reply = () => ({ outcome: "accepted" });
    await click(test);
    expect(toast.success).toHaveBeenLastCalledWith(copy.testSent);
    reply = () => ({ outcome: "unknown" });
    await click(test);
    expect(toast.warning).toHaveBeenLastCalledWith(copy.testUnknown);
    reply = () => ({ outcome: "rejected", status: 403 });
    await click(test);
    expect(vi.mocked(toast.error).mock.lastCall?.[0]).toContain("403");
    reply = () => {
      throw new Error("Wait a minute");
    };
    await click(test);
    expect(toast.error).toHaveBeenLastCalledWith(copy.testWait);
  });

  it("deletes a channel after asking", async () => {
    await render();
    await click(`${copy.delete}: Ops`);
    await click(copy.delete, -1);
    expect(writes().at(-1)?.[1]).toMatchObject({
      method: "DELETE",
      params: { id: "channel-1" },
    });
    expect(toast.success).toHaveBeenLastCalledWith(copy.deleted);
    reply = () => {
      throw new Error("Channel is used by rules");
    };
    await click(`${copy.delete}: Ops`);
    await click(copy.delete, -1);
    expect(toast.error).toHaveBeenLastCalledWith(copy.inUse);
  });

  it("creates a channel once what it needs is filled in", async () => {
    await render();
    await click(copy.add);
    await click(copy.create);
    expect(toast.error).toHaveBeenLastCalledWith(copy.nameRequired);
    await type("channel-name", "Alerts");
    await click(copy.create);
    expect(vi.mocked(toast.error).mock.lastCall?.[0]).toContain(
      copy.fields.url,
    );
    await type("channel-url", "https://hooks.example.com/in");
    await press(copy.allTeams);
    await click(copy.create);
    expect(toast.error).toHaveBeenLastCalledWith(copy.teamsRequired);
    await press("Mine");
    await press("Mine");
    await press("Mine");
    await press(copy.enabledLabel);
    expect(writes()).toHaveLength(0);
    await click(copy.create);
    expect(writes().at(-1)?.[1]).toMatchObject({
      method: "POST",
      body: {
        owner: "personal",
        name: "Alerts",
        scope: { teamIds: ["team-1"], siteIds: null },
        enabled: false,
      },
    });
    expect(toast.success).toHaveBeenLastCalledWith(copy.saved);
  });

  it("confirms a new target and explains each refusal of an edit", async () => {
    await render();
    await click(`${copy.edit}: Ops`);
    // A site that is gone stays listed, so that it can be taken out.
    expect(document.body.textContent).toContain(copy.keepHint);
    await press(copy.clearSaved);
    const refuse = (message: string) => {
      reply = () => {
        throw new Error(message);
      };
    };
    refuse("Confirm the new target (abc123): 1 rules");
    await click(copy.save);
    expect(document.querySelector('[role="alert"]')).not.toBeNull();
    refuse("Invalid notification channel config.url");
    await click(copy.confirm);
    expect(writes().at(-1)?.[1]).toMatchObject({
      method: "PATCH",
      body: {
        configVersion: 2,
        config: { signingSecret: null },
        confirmTargetChange: "abc123",
      },
    });
    expect(vi.mocked(toast.error).mock.lastCall?.[0]).toContain(
      copy.fields.url,
    );
    refuse("Too many notification channels");
    await click(copy.confirm);
    expect(toast.error).toHaveBeenLastCalledWith(copy.tooMany);
    refuse("anything else");
    await click(copy.confirm);
    expect(toast.error).toHaveBeenLastCalledWith(copy.saveFailed);
    refuse("Channel changed, reload it");
    await click(copy.confirm);
    expect(toast.error).toHaveBeenLastCalledWith(copy.changedElsewhere);
    await vi.waitFor(() => expect(named(copy.confirm)).toHaveLength(0));
  });

  it("does not drop the email channel when it cannot be read", async () => {
    request.mockImplementation((async (path: string) => {
      if (path === "notifications/preferences") throw new Error("down");
      return { channels: [] };
    }) as never);
    await render();
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain(copy.loadFailed),
    );
    expect(document.body.textContent).not.toContain(copy.empty);
  });

  it("pauses the email channel without touching its range", async () => {
    preferences = {
      email: true,
      emailScope: { teamIds: ["left-team"], siteIds: null },
      emailLastDelivery: { status: "accepted", at: 1_800_000_000 },
    };
    await render();
    expect(document.body.textContent).toContain(
      copy.lastDelivery.statuses.accepted,
    );
    await click(`${copy.edit}: ${copy.providers.email}`);
    await press(copy.enabledLabel);
    reply = () => ({ email: false });
    await click(copy.save);
    expect(writes().at(-1)).toEqual([
      "notifications/preferences",
      { method: "PATCH", body: { email: false, emailLocale: "" } },
    ]);
    expect(toast.success).toHaveBeenLastCalledWith(copy.saved);
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain(copy.disabled),
    );
  });

  it("saves the range chosen for the email channel", async () => {
    await render();
    await click(`${copy.edit}: ${copy.providers.email}`);
    await press(copy.allTeams);
    await click(copy.save);
    expect(toast.error).toHaveBeenLastCalledWith(copy.teamsRequired);
    await press("Mine");
    await click(copy.save);
    expect(writes().at(-1)?.[1]).toMatchObject({
      body: { emailScope: { teamIds: ["team-1"], siteIds: null } },
    });
  });

  it("saves which notifications are wanted and says so", async () => {
    await render();
    await click(`${copy.edit}: ${copy.providers.email}`);
    await press(copy.allTypes);
    expect(document.body.textContent).toContain(copy.nothingChosen);
    await press(copy.types.report);
    await press(copy.types.insight);
    await press(copy.types.insight);
    await click(copy.advanced);
    await press(copy.allSeverities);
    await press(copy.severities.critical);
    await click(copy.save);
    expect(writes().at(-1)?.[1]).toMatchObject({
      body: { emailScope: { types: ["report"], severities: ["critical"] } },
    });
  });

  it("sums up a narrowed channel", async () => {
    list = {
      channels: [
        {
          ...channel,
          scope: { ...channel.scope, types: ["report"], severities: [] },
        },
      ],
    };
    await render();
    expect(document.body.textContent).toContain(
      "1 notification types · 0 severities · " + copy.disclosures.summary,
    );
  });

  it("reports what a test email came to", async () => {
    await render();
    const test = `${copy.test}: ${copy.providers.email}`;
    reply = () => ({ outcome: "accepted" });
    await click(test);
    expect(writes().at(-1)?.[1]).toMatchObject({
      body: { channelId: "email" },
    });
    expect(toast.success).toHaveBeenLastCalledWith(copy.emailChannel.testSent);
    reply = () => {
      throw new Error("System email is not configured");
    };
    await click(test);
    expect(toast.error).toHaveBeenLastCalledWith(
      copy.emailChannel.notConfigured,
    );
  });
});
