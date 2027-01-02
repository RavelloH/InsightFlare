import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { LayerManagerProvider } from "@insightflare/ui/layer-manager";
import { TooltipProvider } from "@insightflare/ui/tooltip";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TeamNotificationsClient } from "@/components/dashboard/admin/team-notifications/client";
import {
  fetchInsightFeed,
  saveInsightSettings,
} from "@/lib/dashboard/client/data/insights";
import {
  fetchPrivateJson,
  fetchPrivateJsonMutate,
} from "@/lib/dashboard/client/request";
import { requestAdminService } from "@/lib/dashboard-api/client/admin-service";
import { getMessages } from "@/lib/i18n/messages";

vi.mock("@/lib/dashboard-api/client/admin-service", () => ({
  requestAdminService: vi.fn(),
}));
vi.mock("@/lib/dashboard/client/data/insights", async (original) => ({
  ...(await original<object>()),
  fetchInsightFeed: vi.fn(),
  saveInsightSettings: vi.fn(),
}));
vi.mock("@/lib/dashboard/client/request", async (original) => ({
  ...(await original<object>()),
  fetchPrivateJson: vi.fn(),
  fetchPrivateJsonMutate: vi.fn(),
}));
vi.mock("@/lib/router", () => ({
  default: ({ children }: { children: ReactNode }) => <a>{children}</a>,
}));
vi.mock("@/components/time-zone-provider", () => ({
  useAccountPreferences: () => ({ timeZone: "UTC" }),
}));
vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));
vi.mock("@/components/dashboard/filters/filter-editor", () => ({
  FilterEditor: (props: {
    initialFilterDsl: string;
    observationOnly?: boolean;
    onApply?: (filterDsl: string, count: number) => void;
  }) => (
    <button
      type="button"
      data-filter={props.initialFilterDsl}
      data-observation-only={String(props.observationOnly)}
      onClick={() => props.onApply?.('session.entryPath eq "/new"', 1)}
    >
      Apply filter
    </button>
  ),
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
const copy = messages.teamManagement.notifications;
const request = vi.mocked(requestAdminService);
const site = { id: "site-1", name: "Example", domain: "a.test" };
const otherSite = { id: "site-2", name: "Shop", domain: "b.test" };
const members = [
  { userId: "user-1", name: "Ada", role: "owner", siteIds: [] },
  { userId: "user-2", name: "Grace", role: "member", siteIds: ["site-1"] },
];
const condition = {
  version: 2,
  timezone: "UTC",
  combinator: "all",
  repeat: "after_recovery",
  cooldownMinutes: 60,
  conditions: [
    {
      metric: "bounceRate",
      window: { kind: "previous", unit: "week" },
      compare: "previous_period",
      mode: "absolute",
      operator: ">=",
      value: 5,
      minSample: 20,
      filter: { filterDslVersion: 1, filterDsl: 'geo.country eq "JP"' },
    },
    {
      metric: "events",
      eventName: "signup",
      window: { kind: "rolling", hours: 48 },
      compare: "same_period_last_week",
      mode: "percent",
      operator: "<=",
      value: -30,
      minSample: 20,
    },
  ],
};
const rule = {
  id: "rule-1",
  teamId: "team-1",
  siteId: "site-1",
  name: "Bounce watch",
  description: "",
  type: "change",
  enabled: true,
  schedule: { kind: "interval", everyMinutes: 60 },
  condition,
  conditionError: "filter_full_history",
  recipient: { mode: "creator" },
  state: {},
  lastCheckedAt: null,
  lastTriggeredAt: null,
  nextRunAt: null,
  cooldownUntil: null,
  createdByUserId: "user-1",
  createdAt: 1,
  updatedAt: 1,
};

describe("notification rule form", () => {
  let root: Root;
  let client: QueryClient;

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.mocked(fetchPrivateJson).mockResolvedValue({
      data: { available: true, reportSummaries: true },
    });
    request.mockImplementation((async (route: string, options?: object) => {
      if (options && "method" in options) return rule;
      return route === "notification-rules"
        ? [rule]
        : route === "sites"
          ? [site, otherSite]
          : route === "members"
            ? members
            : null;
    }) as never);
    let isOn = false;
    vi.mocked(saveInsightSettings).mockImplementation((async () => {
      isOn = true;
    }) as never);
    vi.mocked(fetchInsightFeed).mockImplementation((async () => ({
      sites: [
        // Analyzed at 23:30, long after a message in the morning.
        {
          id: "site-1",
          enabled: true,
          timeZone: "UTC",
          runSlot: 47,
          lastDay: 1,
        },
        {
          id: "site-2",
          enabled: isOn,
          timeZone: null,
          runSlot: null,
          lastDay: null,
        },
      ],
      items: [],
      goals: {},
    })) as never);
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
              <TeamNotificationsClient
                locale="en"
                messages={messages}
                teamId="team-1"
                teamSlug="team"
                currentUserId="user-1"
                initialData={
                  {
                    rules: [rule],
                    sites: [site, otherSite],
                    members,
                    emailConfigured: false,
                    fetchedAt: Date.now(),
                  } as never
                }
              />
            </TooltipProvider>
          </LayerManagerProvider>
        </QueryClientProvider>,
      ),
    );
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    client.clear();
    document.body.replaceChildren();
  });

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
      const target = named(text)[index];
      expect(target, text).toBeDefined();
      target!.click();
    });
  const input = (label: string) =>
    document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
  const type = (label: string, value: string) =>
    act(async () => {
      const field = input(label);
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )!.set!.call(field, value);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
  const sent = () =>
    request.mock.calls.find(([, options]) => options?.method === "PATCH")?.[1]
      ?.body as Record<string, unknown> | undefined;

  it("says in the list why a rule cannot run", () => {
    expect(
      document.querySelector(
        `[title="${copy.conditionErrors.filter_full_history}"]`,
      )?.textContent,
    ).toBe(copy.conditionInvalid);
  });

  it("saves an opened rule as it was", async () => {
    await click(`${copy.edit}: ${rule.name}`);
    // Weeks start somewhere, so this interval rule shows its time zone.
    expect(document.body.textContent).toContain(copy.timezoneLabel);
    expect(input("Change value (percentage points)").value).toBe("5");
    expect(named(`${copy.eventLabel}: signup`)).toHaveLength(1);
    expect(document.body.textContent).toContain(copy.minSampleVisitsHint);
    expect(document.body.textContent).toContain(copy.minSampleCountHint);
    await click(copy.saveRule);
    expect(sent()).toMatchObject({ ruleId: "rule-1", condition });
  });

  it("points at a channel that does not take the type", async () => {
    const chat = {
      id: "channel-1",
      owner: { teamId: "team-1" },
      provider: "webhook",
      name: "Chat",
      hint: "hooks.example.com",
      enabled: true,
      scope: { teamIds: null, siteIds: null, types: ["report"] },
      locale: "en",
      disclosure: "summary",
      configVersion: 1,
      rules: [],
    };
    const answer = request.getMockImplementation()!;
    request.mockImplementation((async (route: string, options?: object) =>
      route === "notification-channels"
        ? { channels: [chat] }
        : answer(route as never, options as never)) as never);
    await act(async () => client.invalidateQueries());
    await click(`${copy.edit}: ${rule.name}`);
    expect(document.body.textContent).toContain(copy.channelSkipsType);
    await click(copy.adjustChannel);
    expect(document.body.textContent).toContain(
      messages.notificationChannels.editTitle,
    );
  });

  it("edits the filter of one condition and keeps the form open", async () => {
    await click(`${copy.edit}: ${rule.name}`);
    const opener = named("Conditions: 1")[0]!;
    opener.focus();
    await click("Conditions: 1");
    expect(document.activeElement).not.toBe(opener);
    const editor = named("Apply filter")[0]!;
    expect(editor.dataset.filter).toBe('geo.country eq "JP"');
    expect(editor.dataset.observationOnly).toBe("false");
    await click("Apply filter");
    await vi.waitFor(() => expect(document.activeElement).toBe(opener));
    await type("Change value (percentage points)", "12.5");
    await click(copy.removeCondition, 1);
    expect(named(copy.removeCondition)).toHaveLength(0);
    await click(copy.saveRule);
    expect(sent()).toMatchObject({
      condition: {
        conditions: [
          {
            ...condition.conditions[0],
            value: 12.5,
            filter: {
              filterDslVersion: 1,
              filterDsl: 'session.entryPath eq "/new"',
            },
          },
        ],
      },
    });
    expect(toast.success).toHaveBeenCalledWith(copy.ruleUpdated);
  });

  it("explains what to correct before and after asking the server", async () => {
    await click(`${copy.edit}: ${rule.name}`);
    await type("Change value (percentage points)", "");
    await click(copy.saveRule);
    expect(toast.error).toHaveBeenLastCalledWith(
      copy.conditionErrors.invalid_value,
    );
    expect(sent()).toBeUndefined();

    await type("Change value (percentage points)", "5");
    request.mockRejectedValueOnce(
      new Error(
        'Edge API failed (400): {"message":"Invalid notification condition: filter_full_history"}',
      ),
    );
    await click(copy.saveRule);
    expect(toast.error).toHaveBeenLastCalledWith(
      copy.conditionErrors.filter_full_history,
    );
    expect(named(copy.saveRule)).toHaveLength(1);
  });

  it("starts a new rule with one alert per problem", async () => {
    await click(copy.createRule);
    const threshold = Array.from(
      document.querySelectorAll<HTMLElement>("button"),
    ).find((item) => item.textContent?.startsWith(copy.ruleTypes.threshold))!;
    await act(async () => threshold.click());
    expect(document.body.textContent).toContain(copy.cooldownAfterRecovery);
    expect(document.body.textContent).toContain(copy.filterNone);
    await click(copy.addCondition);
    expect(document.querySelectorAll('[role="group"]')).toHaveLength(2);
    await click(copy.createRule, 1);
    expect(
      request.mock.calls.find(([, options]) => options?.method === "POST")?.[1]
        ?.body,
    ).toMatchObject({
      type: "threshold",
      condition: {
        repeat: "after_recovery",
        conditions: [{ metric: "visitors", value: 1000, minSample: 0 }, {}],
      },
    });
  });

  const typeCard = (type: "insight" | "health") =>
    act(async () =>
      Array.from(document.querySelectorAll<HTMLElement>("button"))
        .find((item) => item.textContent?.startsWith(copy.ruleTypes[type]))!
        .click(),
    );
  const checkbox = (text: string) =>
    act(async () =>
      Array.from(document.querySelectorAll("label"))
        .find((item) => item.textContent === text)!
        .querySelector<HTMLElement>("[role=checkbox]")!
        .click(),
    );
  const choose = async (label: string, option: string) => {
    const press = (target: HTMLElement) => act(async () => target.click());
    const trigger = document.querySelector<HTMLElement>(
      `[role=combobox][aria-label="${label}"]`,
    )!;
    await press(trigger);
    const target = await vi.waitFor(() => {
      const found = Array.from(
        document.querySelectorAll<HTMLElement>("[role=option]"),
      ).find((item) => item.textContent === option);
      expect(found, option).toBeDefined();
      return found!;
    });
    await press(target);
    // The focus comes back last. It would close a list opened before that.
    await vi.waitFor(() => expect(document.activeElement).toBe(trigger));
  };
  const posted = () =>
    request.mock.calls.find(([, options]) => options?.method === "POST")?.[1]
      ?.body;
  const text = () => document.body.textContent;

  describe("from one sentence", () => {
    const t = messages.aiRules;
    const answer = (data: unknown) =>
      vi.mocked(fetchPrivateJsonMutate).mockResolvedValueOnce({ data });
    const describeIt = async () => {
      await act(async () => {
        const field =
          document.querySelector<HTMLInputElement>("#rule-sentence")!;
        Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          "value",
        )!.set!.call(field, "Too many visitors on Shop");
        field.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () =>
        document
          .querySelector("#rule-sentence")!
          .dispatchEvent(
            new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
          ),
      );
    };
    const described = {
      settings: {
        type: "threshold",
        combinator: "all",
        conditions: [
          {
            metric: "visitors",
            eventKey: "",
            filterDsl: 'geo.city in ["Atlantis"]',
            window: "last_24h",
            compare: "previous_period",
            changeMode: "percent",
            operator: ">",
            value: null,
          },
        ],
      },
      siteId: "site-2",
      unsupported: null,
      cautions: ["delivery"],
      missing: ["how many is too many"],
      unseen: ["Atlantis"],
    };

    it("fills in the form, which is still to be checked and saved", async () => {
      await click(copy.createRule);
      await vi.waitFor(() => expect(text()).toContain(t.hint));
      answer({ status: "ok", rule: described });
      await describeIt();
      await vi.waitFor(() => expect(text()).toContain(t.filled));
      expect(fetchPrivateJsonMutate).toHaveBeenCalledExactlyOnceWith(
        "/api/private/ai/describe-rule",
        "POST",
        { teamId: "team-1" },
        { sentence: "Too many visitors on Shop", locale: "en" },
      );
      expect(text()).toContain(t.numberMissing);
      expect(text()).toContain("“how many is too many”");
      expect(text()).toContain("“Atlantis”");
      expect(text()).toContain(t.cautions.delivery);
      expect(text()).not.toContain(t.siteNotNamed);
      expect(posted()).toBeUndefined();

      await click(copy.createRule, 1);
      expect(toast.error).toHaveBeenLastCalledWith(
        copy.conditionErrors.invalid_value,
      );
      await type(copy.valueLabel, "500");
      await click(copy.createRule, 1);
      expect(posted()).toMatchObject({
        siteId: "site-2",
        type: "threshold",
        condition: {
          conditions: [
            {
              value: 500,
              filter: { filterDsl: 'geo.city in ["Atlantis"]' },
            },
          ],
        },
      });
    });

    it("says when there is no rule or no site for it", async () => {
      await click(copy.createRule);
      await vi.waitFor(() => expect(text()).toContain(t.hint));
      const none = { ...described, settings: null, siteId: null };
      answer({ status: "ok", rule: { ...none, unsupported: "funnel" } });
      await describeIt();
      await vi.waitFor(() => expect(text()).toContain(t.unsupported.funnel));
      answer({ status: "ok", rule: { ...described, siteId: "new-site" } });
      await click(t.action);
      await vi.waitFor(() => expect(text()).toContain(t.siteNotNamed));
      answer({ status: "ok", rule: none });
      await click(t.action);
      await vi.waitFor(() => expect(text()).toContain(t.notARule));
      answer({ status: "error", reason: "user_limit" });
      await click(t.action);
      await vi.waitFor(() => expect(text()).toContain(t.errors.user_limit));
      vi.mocked(fetchPrivateJsonMutate).mockRejectedValueOnce(new Error("x"));
      await click(t.action);
      await vi.waitFor(() => expect(text()).toContain(t.errors.failed));
      await click(copy.createRule, 1);
      // The number of the rule in between is still missing.
      expect(posted()).toBeUndefined();
    });

    it("is not offered for saved rules or without AI", async () => {
      await click(`${copy.edit}: ${rule.name}`);
      expect(fetchPrivateJson).not.toHaveBeenCalled();
      await click(messages.teamSelect.cancel);
      vi.mocked(fetchPrivateJson).mockResolvedValue({
        data: { available: false },
      });
      await click(copy.createRule);
      await vi.waitFor(() => expect(fetchPrivateJson).toHaveBeenCalled());
      expect(document.querySelector("#rule-sentence")).toBeNull();
    });
  });

  it("adds a summary to reports, only while AI can be used", async () => {
    const t = messages.aiReports;
    await click(copy.createRule);
    await vi.waitFor(() => expect(text()).toContain(t.hint));
    await checkbox(t.label);
    await click(copy.createRule, 1);
    expect(posted()).toMatchObject({
      type: "report",
      condition: { reportType: "daily", aiSummary: true },
    });
  });

  it("does not offer a summary without AI", async () => {
    vi.mocked(fetchPrivateJson).mockResolvedValue({
      data: { available: true, reportSummaries: false },
    });
    await click(copy.createRule);
    await vi.waitFor(() => expect(fetchPrivateJson).toHaveBeenCalled());
    expect(text()).not.toContain(messages.aiReports.label);
    await click(copy.createRule, 1);
    expect(posted()).toMatchObject({ condition: { reportType: "daily" } });
    expect(posted()).not.toHaveProperty("condition.aiSummary");
  });

  it("creates a rule about the insights of all sites", async () => {
    await click(copy.createRule);
    await typeCard("insight");
    expect(text()).toContain(copy.insight.allSitesHint);
    expect(text()).toContain(copy.insight.dailyHint);
    expect(text()).not.toContain(copy.cooldownLabel);
    await click(copy.createRule, 1);
    expect(posted()).toMatchObject({
      name: "Insights for All projects",
      siteId: null,
      type: "insight",
      schedule: { kind: "daily", time: "09:00" },
      condition: {
        check: "insight",
        categories: [
          "traffic",
          "event",
          "goal",
          "revenue",
          "quality",
          "trend",
          "performance",
          "data",
        ],
        direction: "both",
        importantOnly: false,
        moments: ["live", "new"],
      },
    });
  });

  it("saves what was chosen about insights", async () => {
    await click(copy.createRule);
    await typeCard("insight");
    expect(text()).toContain(copy.insight.liveHint);
    await checkbox(copy.insight.moments.live);
    expect(text()).not.toContain(copy.insight.liveHint);
    await checkbox(copy.insight.moments.new);
    await click(copy.createRule, 1);
    expect(toast.error).toHaveBeenLastCalledWith(
      copy.conditionErrors.invalid_insight,
    );
    expect(posted()).toBeUndefined();

    await checkbox(copy.insight.moments.recovered);
    await checkbox(copy.insight.moments.new);
    await checkbox(messages.insights.categories.data);
    await choose(copy.insight.direction, copy.insight.directions.down);
    await choose(copy.insight.importance, copy.insight.importances.important);
    await choose(copy.insight.send, copy.insight.sendSoon);
    expect(text()).toContain(copy.insight.soonHint);
    await click(copy.createRule, 1);
    expect(posted()).toMatchObject({
      schedule: { kind: "interval", everyMinutes: 30 },
      condition: {
        categories: [
          "traffic",
          "event",
          "goal",
          "revenue",
          "quality",
          "trend",
          "performance",
        ],
        direction: "down",
        importantOnly: true,
        moments: ["new", "recovered"],
      },
    });
  });

  it("tells when insights are off, late or not for everybody", async () => {
    await click(copy.createRule);
    await typeCard("insight");
    await vi.waitFor(() =>
      expect(text()).toContain("Automatic insights are off for: Shop"),
    );
    expect(text()).toContain("arrive a day later: Example");
    await click(copy.insight.turnOn);
    expect(saveInsightSettings).toHaveBeenCalledExactlyOnceWith(
      "site-2",
      expect.objectContaining({ enabled: true, onlySwitch: true }),
    );
    await vi.waitFor(() =>
      expect(text()).not.toContain("Automatic insights are off for"),
    );

    // The site is chosen again for a type that needs one.
    await typeCard("health");
    expect(text()).not.toContain(copy.insight.allSitesHint);
    await click(copy.createRule, 1);
    expect(posted()).toMatchObject({
      type: "health",
      siteId: "site-1",
      condition: { check: "no_data" },
    });
  });
});
