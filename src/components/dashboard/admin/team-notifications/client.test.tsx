import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { LayerManagerProvider } from "@insightflare/ui/layer-manager";
import { TooltipProvider } from "@insightflare/ui/tooltip";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TeamNotificationsClient } from "@/components/dashboard/admin/team-notifications/client";
import { requestAdminService } from "@/lib/dashboard-api/client/admin-service";
import { getMessages } from "@/lib/i18n/messages";

vi.mock("@/lib/dashboard-api/client/admin-service", () => ({
  requestAdminService: vi.fn(),
}));
vi.mock("@/lib/router", () => ({
  default: ({ children }: { children: ReactNode }) => <a>{children}</a>,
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
    request.mockImplementation((async (route: string, options?: object) => {
      if (options && "method" in options) return rule;
      return route === "notification-rules"
        ? [rule]
        : route === "sites"
          ? [site]
          : route === "members"
            ? []
            : null;
    }) as never);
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
                    sites: [site],
                    members: [],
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
});
