import { describe, expect, it, vi } from "vitest";

import { generateDemoNotificationMessages } from "@/lib/demo/admin/notifications";
import { generateDemoScheduledTasks } from "@/lib/demo/admin/scheduled-tasks";
import { getDemoSites, getDemoTeams } from "@/lib/demo/admin/users";

import { handleDemoAdminRoutes } from "./admin-routes";
import type { DemoRuntimeContext } from "./context";

const teamId = getDemoTeams()[0]!.id;
const siteId = getDemoSites(teamId)[0]!.id;
const baseContext: DemoRuntimeContext = {
  path: "",
  method: "GET",
  params: {},
  body: null,
  bodyRecord: {},
  siteId,
  teamId,
  locale: "en",
  publicSiteProfile: null,
};

function call(
  path: string,
  method = "GET",
  bodyRecord: Record<string, unknown> = {},
  params: Record<string, string | number> = {},
  body: unknown = bodyRecord,
) {
  return handleDemoAdminRoutes({
    ...baseContext,
    path,
    method,
    bodyRecord,
    params,
    body,
  });
}

describe("demo admin route dispatch", () => {
  it("rejects unavailable project types and invalid Web domains without creating a Demo project", () => {
    const path = "/api/private/admin/sites";
    const valid = { teamId, name: "Demo project", domain: "example.net" };
    const initialIds = getDemoSites(teamId).map((site) => site.id);
    for (const body of [
      { ...valid, projectType: "app" },
      { ...valid, type: "server", projectType: "web" },
      { ...valid, projectType: "unexpected" },
      { ...valid, domain: null },
      { ...valid, domain: "" },
      { ...valid, domain: "  " },
      { teamId, name: "Missing domain" },
    ]) {
      expect(call(path, "POST", body)).toMatchObject({ ok: false });
    }
    expect(call(path, "POST", valid)).toMatchObject({
      ok: true,
      data: {
        teamId,
        domain: "example.net",
        projectType: "web",
        projectSlug: "demo-project",
      },
    });
    expect(getDemoSites(teamId).map((site) => site.id)).toEqual(initialIds);
  });

  it("keeps Demo project management isolated, including rejected metadata and simulated removal", () => {
    const path = "/api/private/admin/sites";
    const existing = getDemoSites(teamId)[0]!;
    const valid = { teamId, name: "Demo project", domain: "docs.example.net" };
    expect(
      call(path, "POST", { ...valid, teamId: "missing-team" }),
    ).toMatchObject({ ok: false });
    expect(call(path, "POST", { ...valid, name: "   " })).toMatchObject({
      ok: false,
    });
    expect(
      call(path, "PATCH", { siteId: existing.id, projectSlug: "---" }),
    ).toMatchObject({ ok: false });
    expect(
      call(path, "PATCH", { siteId: existing.id, intent: "remove" }),
    ).toMatchObject({
      ok: true,
      data: { siteId: existing.id, teamId, removed: true },
    });
    expect(getDemoSites(teamId).some((site) => site.id === existing.id)).toBe(
      true,
    );
  });

  it("preserves the private slug when changing a Demo domain and rejects clearing it or changing type", () => {
    const path = "/api/private/admin/sites";
    const existing = getDemoSites(teamId)[1]!;
    const patch = { siteId: existing.id };
    for (const change of [
      { domain: "" },
      { domain: null },
      { projectType: "web" },
      { type: "app" },
    ]) {
      expect(call(path, "PATCH", { ...patch, ...change })).toMatchObject({
        ok: false,
      });
    }
    expect(
      call(path, "PATCH", { ...patch, domain: "new.example.net" }),
    ).toMatchObject({
      ok: true,
      data: {
        id: existing.id,
        domain: "new.example.net",
        projectSlug: existing.projectSlug,
        projectType: "web",
      },
    });
    expect(
      call(path, "PATCH", { ...patch, projectSlug: "New Project" }),
    ).toMatchObject({
      ok: true,
      data: { domain: existing.domain, projectSlug: "new-project" },
    });
  });
  it("serves the read-only administration collections and status endpoints", () => {
    const paths = [
      "/api/private/session",
      "/api/private/admin/auth/me",
      "/api/private/admin/users",
      "/api/private/admin/teams",
      "/api/private/admin/team-invites",
      "/api/private/admin/sites",
      "/api/private/admin/members",
      "/api/private/admin/site-config",
      "/api/private/admin/script-snippet",
      "/api/private/admin/api-keys",
      "/api/private/admin/analytics-engine-config",
      "/api/private/admin/request-observation",
      "/api/private/admin/notification-rules",
      "/api/private/notifications",
      "/api/private/notifications/preferences",
      "/api/private/admin/notification-email",
      "/api/private/admin/login-turnstile",
      "/api/public/login-security",
      "/api/private/admin/scheduled-tasks",
      "/api/private/admin/system-performance",
      "/api/private/admin/do-diagnostic",
    ];
    for (const path of paths) expect(call(path)).toBeDefined();
    expect(call("/not-an-admin-route")).toBeUndefined();
  });

  it("filters demo inbox messages by rule without changing the account attention count", () => {
    const clock = vi
      .spyOn(Date, "now")
      .mockReturnValue(Date.parse("2026-12-15T03:13:08Z"));
    try {
      const messages = generateDemoNotificationMessages(teamId, "en");
      const ruleId = messages.find((message) => message.ruleId)?.ruleId;
      expect(ruleId).toBeTruthy();
      const attention = messages.filter(
        (message) => message.requiresAttention && message.readAt === null,
      ).length;
      expect(
        call("/api/private/notifications", "GET", {}, { ruleId: ruleId! }),
      ).toMatchObject({
        ok: true,
        data: {
          messages: messages.filter((message) => message.ruleId === ruleId),
          unreadAttentionCount: attention,
        },
      });
      expect(
        call("/api/private/notifications", "GET", {}, { ruleId: "not-found" }),
      ).toMatchObject({
        ok: true,
        data: { messages: [], unreadAttentionCount: attention },
      });
    } finally {
      clock.mockRestore();
    }
  });

  it("shows a rule about insights with its message", () => {
    const insight = generateDemoNotificationMessages(teamId, "zh").find(
      ({ type }) => type === "insight",
    )!;
    expect(insight.title).toContain("洞察");
    expect(insight.data.insights).not.toHaveLength(0);
    const rule = {
      teamId,
      siteId: null,
      name: "Insights",
      type: "health",
      schedule: { kind: "daily", time: "09:00", timezone: "UTC" },
      condition: insight.data,
      recipient: { mode: "creator" },
    };
    expect(
      call(
        "/api/private/admin/notification-rules/preview",
        "POST",
        {},
        {},
        { ruleId: insight.ruleId },
      ),
    ).toMatchObject({
      data: { status: "triggered", message: { type: "insight" } },
    });
    expect(
      call("/api/private/admin/notification-rules", "POST", {}, {}, rule),
    ).toMatchObject({ data: { siteId: null, type: "health" } });
  });

  it("handles scheduled tasks, config changes, funnels, goals, and profile updates", () => {
    expect(
      call("/api/private/admin/scheduled-tasks", "PATCH", {
        retention: ["ignored"],
        retentionDays: 45,
        enabled: false,
      }),
    ).toMatchObject({ ok: true });
    expect(
      call("/api/private/admin/scheduled-tasks", "PATCH", {
        retention: { reportsDays: 30 },
        taskKey: "cleanup",
        enabled: true,
      }),
    ).toMatchObject({ ok: true });
    try {
      const updated = call("/api/private/admin/scheduled-tasks", "PATCH", {
        taskKey: "database_maintenance",
        dailyTime: "16:30",
      });
      expect(updated).toMatchObject({
        ok: true,
        data: {
          tasks: expect.arrayContaining([
            expect.objectContaining({
              key: "database_maintenance",
              scheduleConfig: { kind: "daily", timezone: "UTC", time: "16:30" },
              defaultSchedule: {
                kind: "daily",
                timezone: "UTC",
                time: "00:00",
              },
            }),
          ]),
        },
      });
    } finally {
      const restored = call("/api/private/admin/scheduled-tasks", "PATCH", {
        taskKey: "database_maintenance",
        dailyTime: null,
      });
      expect(restored).toMatchObject({
        ok: true,
        data: {
          tasks: expect.arrayContaining([
            expect.objectContaining({
              key: "database_maintenance",
              scheduleConfig: { kind: "daily", timezone: "UTC", time: "00:00" },
            }),
          ]),
        },
      });
    }
    expect(
      call("/api/private/admin/analytics-engine-config", "POST", {
        accountId: " account ",
        apiToken: " token ",
      }),
    ).toMatchObject({
      ok: true,
      data: { accountId: "account", apiTokenHint: "••••demo" },
    });
    expect(
      call("/api/private/admin/analytics-engine-config", "PATCH", {
        apiToken: "token",
        clearApiToken: true,
      }),
    ).toMatchObject({ ok: true, data: { apiTokenHint: "" } });

    expect(
      call("/api/private/admin/funnels", "POST", { name: "Cart" }),
    ).toBeDefined();
    expect(
      call(
        "/api/private/admin/funnels",
        "PATCH",
        { name: "Updated" },
        { id: "missing" },
      ),
    ).toBeDefined();
    expect(
      call("/api/private/admin/funnels", "DELETE", {}, { id: "missing" }),
    ).toBeDefined();
    expect(
      call("/api/private/admin/goals", "POST", { name: "Signup" }),
    ).toBeDefined();
    expect(
      call(
        "/api/private/admin/goals",
        "PATCH",
        { name: "Updated" },
        { id: "missing" },
      ),
    ).toBeDefined();
    expect(
      call("/api/private/admin/goals", "DELETE", {}, { id: "missing" }),
    ).toBeDefined();

    expect(call("/api/public/session", "POST")).toMatchObject({ ok: true });
    expect(call("/api/private/auth/login", "POST")).toMatchObject({ ok: true });
    expect(call("/api/private/auth/me", "POST")).toMatchObject({ ok: true });
    expect(
      call("/api/private/profile", "PATCH", {
        username: "new",
        timeZone: "bad-zone",
      }),
    ).toMatchObject({ ok: true, data: { username: "new" } });
    expect(call("/api/private/profile", "PATCH", {}, {}, null)).toMatchObject({
      ok: true,
    });
    expect(
      call(
        "/api/private/site-config",
        "PATCH",
        {},
        {},
        { config: { trackHash: false } },
      ),
    ).toMatchObject({ ok: true, data: { trackHash: false } });
    expect(
      call("/api/private/site-config", "PATCH", {}, {}, { config: [] }),
    ).toMatchObject({ ok: true });
  });

  it("remembers saved settings and blocking rules for known demo sites", () => {
    const path = "/api/private/admin/site-config";
    const request = (
      method: string,
      siteId: string,
      bodyRecord: Record<string, unknown> = {},
    ) =>
      handleDemoAdminRoutes({
        ...baseContext,
        path,
        method,
        siteId,
        bodyRecord,
        body: bodyRecord,
      });
    const read = (siteId: string) => request("GET", siteId);
    const write = (siteId: string, body: Record<string, unknown>) =>
      request("POST", siteId, body);
    write("demo-site-002", { config: { trackHash: false } });
    write("demo-site-002", {
      config: {},
      blockingPatch: { queryParameters: ["token"] },
    });
    expect(read("demo-site-002")).toMatchObject({
      data: {
        trackHash: false,
        blockingRules: [{ version: 2, data: { queryParameters: ["token"] } }],
      },
    });
    write("unknown-site", { config: { trackHash: false } });
    expect(read("unknown-site")).toMatchObject({ data: { trackHash: true } });
  });

  it("validates API keys and invite creation and returns notification action responses", () => {
    expect(
      call("/api/private/admin/api-keys", "POST", {
        name: "x",
        scopes: ["read"],
      }),
    ).toMatchObject({ ok: false });
    expect(
      call("/api/private/admin/api-keys", "POST", { name: "Key", scopes: [] }),
    ).toMatchObject({ ok: false });
    expect(
      call("/api/private/admin/api-keys", "POST", {
        name: "Key",
        scopes: ["read"],
        siteIds: [siteId],
      }),
    ).toMatchObject({ ok: true, data: { secret: expect.any(String) } });
    expect(
      call("/api/private/admin/api-keys", "PATCH", { keyId: "missing" }),
    ).toMatchObject({ ok: true, data: { status: "revoked" } });
    expect(
      call("/api/private/admin/api-keys", "DELETE", { keyId: "missing" }),
    ).toMatchObject({ ok: true });

    expect(
      call("/api/private/admin/team-invites", "POST", {
        role: "owner",
        email: "a@example.com",
      }),
    ).toMatchObject({ ok: false });
    expect(
      call("/api/private/admin/team-invites", "POST", { role: "member" }),
    ).toMatchObject({ ok: false });
    expect(
      call("/api/private/admin/team-invites", "POST", {
        role: "admin",
        email: "a@example.com",
      }),
    ).toMatchObject({
      ok: true,
      data: { invite: { payload: { teamRole: "admin", siteIds: [] } } },
    });
    expect(
      call("/api/private/admin/team-invites", "POST", {
        role: "member",
        email: "b@example.com",
        siteIds: [siteId],
      }),
    ).toMatchObject({
      ok: true,
      data: { invite: { payload: { teamRole: "member", siteIds: [siteId] } } },
    });

    expect(
      call("/api/private/admin/notification-email/test", "POST"),
    ).toMatchObject({ ok: true, data: { provider: "resend" } });
    expect(
      call("/api/private/admin/login-turnstile/test", "POST"),
    ).toMatchObject({ ok: true, data: { verified: true } });
    expect(call("/api/private/admin/login-turnstile", "DELETE")).toMatchObject({
      ok: true,
    });
    expect(
      call("/api/private/admin/login-turnstile", "PATCH", {
        secretKey: "secret",
        enabled: true,
      }),
    ).toMatchObject({ ok: true, data: { secretKeyConfigured: true } });
    expect(
      call(
        "/api/private/admin/notification-test",
        "POST",
        {},
        {},
        { enabled: true },
      ),
    ).toMatchObject({ ok: true });
    expect(call("/api/private/notifications", "PATCH")).toMatchObject({
      ok: true,
      data: { updated: 1 },
    });
    expect(
      call("/api/private/notifications/preferences", "PATCH"),
    ).toMatchObject({ ok: true, data: { webPush: false } });
    const notification = generateDemoNotificationMessages(teamId, "en")[0]!;
    expect(
      call(
        `/api/private/notifications/${encodeURIComponent(notification.id)}`,
        "PATCH",
      ),
    ).toMatchObject({ ok: true, data: { readAt: expect.any(Number) } });
    expect(call("/api/private/notifications/unknown", "PATCH")).toMatchObject({
      ok: true,
      data: null,
    });
    expect(
      call("/api/private/admin/notification-rules/preview", "POST", {}, {}, {}),
    ).toMatchObject({ ok: true });
    expect(
      call("/api/private/admin/notification-rules/run", "POST", {}, {}, {}),
    ).toMatchObject({ ok: true });
    expect(
      call(
        "/api/private/admin/notification-rules",
        "DELETE",
        {},
        { id: "rule-1" },
      ),
    ).toMatchObject({ ok: true, data: { removed: true } });
    expect(
      call("/api/private/admin/notification-rules", "POST", {}, {}, {}),
    ).toMatchObject({ ok: true });
  });

  it("normalizes email, site, team, member, and user mutations", () => {
    expect(
      call("/api/private/admin/notification-email", "DELETE"),
    ).toMatchObject({ ok: true });
    expect(
      call("/api/private/admin/notification-email", "PATCH", {
        enabled: true,
        provider: "none",
        resendApiKey: "secret",
        fromName: "Sender",
        fromEmail: "a@example.com",
        replyTo: "b@example.com",
      }),
    ).toMatchObject({
      ok: true,
      data: { enabled: true, provider: "none", resend: { configured: true } },
    });
    expect(
      call("/api/private/admin/notification-email", "PATCH", {
        enabled: "yes",
        provider: "other",
        clearResendApiKey: true,
      }),
    ).toMatchObject({
      ok: true,
      data: {
        enabled: false,
        provider: "resend",
        resend: { configured: false },
      },
    });

    expect(
      call("/api/private/admin/sites", "PATCH", {
        siteId,
        name: "Renamed",
        domain: "new.example.com",
        publicEnabled: false,
        publicSlug: "new",
      }),
    ).toMatchObject({
      ok: true,
      data: { name: "Renamed", publicEnabled: false, publicSlug: "new" },
    });
    expect(
      call("/api/private/admin/sites", "PATCH", {}, {}, null),
    ).toMatchObject({ ok: false });
    expect(call("/api/private/admin/teams", "PATCH", {})).toMatchObject({
      ok: false,
    });
    expect(
      call("/api/private/admin/teams", "PATCH", { teamId, intent: "remove" }),
    ).toMatchObject({ ok: true, data: { teams: expect.any(Array) } });
    expect(
      call("/api/private/admin/teams", "PATCH", { teamId, name: "x" }),
    ).toMatchObject({ ok: false });
    expect(
      call("/api/private/admin/teams", "PATCH", { teamId, name: "Updated" }),
    ).toMatchObject({ ok: true, data: { name: "Updated" } });
    expect(call("/api/private/admin/members", "PATCH", {})).toMatchObject({
      ok: false,
    });
    expect(
      call("/api/private/admin/members", "PATCH", { teamId }),
    ).toMatchObject({ ok: false });
    expect(
      call("/api/private/admin/members", "PATCH", { teamId, user: "user-1" }),
    ).toMatchObject({ ok: true });
    expect(
      call("/api/private/admin/users", "PATCH", { id: "user-2", teamId }),
    ).toMatchObject({ ok: true, data: { user: { id: "user-2" }, teamId } });
    expect(call("/api/private/admin/users", "POST", {})).toMatchObject({
      ok: true,
    });
    expect(call("/api/private/admin/unknown-write", "PATCH")).toMatchObject({
      ok: true,
      data: {},
    });
  });

  it("runs and stops a scheduled task in the demo", () => {
    const clock = vi.spyOn(Date, "now");
    const start = Date.parse("2026-12-15T03:13:08Z");
    const path = "/api/private/admin/scheduled-tasks";
    const taskKey = "visit_hourly_rollup";
    const isActive = (response: unknown) =>
      (
        response as { data: ReturnType<typeof generateDemoScheduledTasks> }
      ).data.tasks.find((task) => task.key === taskKey)?.active;
    try {
      clock.mockReturnValue(start);
      expect(isActive(call(path, "PATCH", { taskKey, action: "run" }))).toBe(
        true,
      );
      expect(call(path, "PATCH", { taskKey, action: "run" })).toMatchObject({
        ok: false,
      });
      clock.mockReturnValue(start + 1_000);
      expect(isActive(call(path, "PATCH", { taskKey, action: "stop" }))).toBe(
        false,
      );
      expect(call(path, "PATCH", { taskKey, action: "stop" })).toMatchObject({
        ok: false,
      });
      // A run that is left alone ends by itself.
      const restarted = call(path, "PATCH", { taskKey, action: "run" });
      expect(isActive(restarted)).toBe(true);
      const manualLogs = (index: number) =>
        generateDemoScheduledTasks({
          runId: `demo-manual-run-${index}`,
        }).logs.items.map((log) => log.message);
      expect(manualLogs(0)).toContain("Task run finished");
      expect(manualLogs(0)).not.toContain("A subtask failed");
      expect(manualLogs(1)).toEqual(["Task run started"]);
      clock.mockReturnValue(start + 60_000);
      expect(isActive({ data: generateDemoScheduledTasks({}) })).toBe(false);
      // A later regular run replaces the manual one as the last run.
      clock.mockReturnValue(start + 2 * 60 * 60_000);
      expect(
        generateDemoScheduledTasks({}).tasks.find(({ key }) => key === taskKey)
          ?.lastRun?.triggerType,
      ).toBe("cron");
      for (const body of [
        { taskKey: "performance_report", action: "run" },
        { taskKey: "missing", action: "run" },
      ])
        expect(call(path, "PATCH", body)).toMatchObject({ ok: false });
    } finally {
      clock.mockRestore();
    }
  });
});
