import {
  parseAccountPreferencesPatch,
  readAccountPreferences,
} from "@/lib/account-preferences";
import { AI_CHART_FEATURE } from "@/lib/ai/chart-explanation";
import {
  AI_CONNECTION_TEST_FEATURE,
  type ChatProviderResult,
  parseChatProviderUpdate,
  type PublicChatProvider,
} from "@/lib/ai/chat-provider";
import {
  AI_BACKGROUND_USER_ID,
  AI_MODELS,
  AI_REPORT_FEATURE,
  type AiConfig,
  defaultAiConfig,
  parseAiConfigUpdate,
  type PublicAiConfig,
} from "@/lib/ai/config";
import { AI_RULE_FEATURE } from "@/lib/ai/rule-description";
import {
  defaultAnalyticsEngineConfig,
  redactAnalyticsEngineConfig,
} from "@/lib/analytics-engine-config";
import { generateDemoDoDiagnosticScoped } from "@/lib/demo/admin/do-diagnostic-v2";
import { generateDemoInvocationMetrics } from "@/lib/demo/admin/invocation-metrics-v2";
import {
  createDemoNotificationRule,
  demoNotificationPlaces,
  generateDemoNotificationMessages,
  generateDemoNotificationRules,
  generateDemoNotificationTest,
} from "@/lib/demo/admin/notifications";
import {
  controlDemoScheduledTask,
  generateDemoScheduledTasks,
  updateDemoScheduledTasks,
} from "@/lib/demo/admin/scheduled-tasks";
import {
  generateDemoApiKeys,
  generateDemoTeamInvites,
  getDemoMembers,
  getDemoScriptSnippet,
  getDemoSiteConfig,
  getDemoSites,
  getDemoTeams,
  getDemoUser,
  getDemoUsers,
  updateDemoSiteConfig,
} from "@/lib/demo/admin/users";
import {
  generateDemoNotificationRulePreview,
  generateDemoNotificationRuleRun,
  nowSeconds,
} from "@/lib/demo/notifications/rules";
import { demoBadRequest } from "@/lib/demo/realtime/envelope";
import {
  createDemoFunnel,
  deleteDemoFunnel,
  updateDemoFunnel,
} from "@/lib/demo/realtime/funnels";
import {
  createDemoGoal,
  deleteDemoGoal,
  updateDemoGoal,
} from "@/lib/demo/realtime/goals";
import { demoRequestObservationResponse } from "@/lib/demo/realtime/request-observation-handler";
import {
  defaultNotificationEmailConfig,
  redactNotificationEmailConfig,
} from "@/lib/notifications/email-config";
import {
  createProjectSlug,
  normalizeExplicitProjectSlug,
} from "@/lib/project-slug";
import {
  hasProjectTypeField,
  isWebProjectInput,
  normalizeWebDomain,
} from "@/lib/project-type";

import type { DemoRuntimeContext } from "./context";
import {
  demoLoginTurnstileConfig,
  demoNotificationPreferences,
} from "./shared";
/** Kept until the page reloads, as each save sends only what was edited. */
let demoAiChanges: Partial<AiConfig> = {};

function demoAiConfig(): PublicAiConfig {
  const config = { ...defaultAiConfig(), ...demoAiChanges };
  const [today, neuronsPerRequest] = [25, 11.4];
  const entries = [
    [AI_CHART_FEATURE, today - 5, getDemoUser().id] as const,
    [AI_REPORT_FEATURE, 3, AI_BACKGROUND_USER_ID] as const,
    [AI_RULE_FEATURE, 2, getDemoUser().id] as const,
  ].map(([feature, requests, userId]) => ({
    userId,
    feature,
    model: AI_MODELS[0].id,
    amount: requests * neuronsPerRequest,
    inputTokens: requests * 700,
    cachedTokens: 0,
    outputTokens: requests * 200,
    requests,
  }));
  return {
    ...config,
    bindingAvailable: true,
    models: AI_MODELS.map(({ id, label }) => ({ id, label, available: true })),
    usage: {
      day: new Date().toISOString().slice(0, 10),
      used: today * neuronsPerRequest,
      reserved: 0,
      providerExhausted: false,
      entries,
    },
    trend: {
      days: 30,
      today: new Date().toISOString().slice(0, 10),
      points: Array.from({ length: 30 }, (_, index) => {
        const requests = index === 29 ? today : 9 + ((index * 7) % 23);
        return {
          day: new Date(Date.now() - (29 - index) * 86_400_000)
            .toISOString()
            .slice(0, 10),
          requests,
          amount: requests * neuronsPerRequest,
        };
      }),
    },
  };
}

const DEFAULT_DEMO_CHAT_PROVIDER: PublicChatProvider = {
  enabled: true,
  baseUrl: "https://api.deepseek.com",
  model: "deepseek-flash",
  apiKeyHint: "••••demo",
  reportsUsage: true,
  dailyLimit: 2_000_000,
  userDailyLimit: null,
  testedAt: Date.UTC(2026, 11, 1),
};
/** Kept until the page reloads. No key is kept, and nothing is sent. */
let demoChatProvider: PublicChatProvider | null = DEFAULT_DEMO_CHAT_PROVIDER;

function demoChatProviderResult(): ChatProviderResult {
  const day = new Date().toISOString().slice(0, 10);
  const used = demoChatProvider ? 1_060 : 0;
  return {
    state: {
      bindingAvailable: true,
      provider: demoChatProvider,
      usage: {
        day,
        used,
        reserved: 0,
        providerExhausted: false,
        entries: demoChatProvider
          ? [
              {
                userId: getDemoUser().id,
                feature: AI_CONNECTION_TEST_FEATURE,
                model: demoChatProvider.model,
                amount: used,
                inputTokens: 880,
                cachedTokens: 256,
                outputTokens: 180,
                requests: 2,
              },
            ]
          : [],
      },
      trend: {
        days: 30,
        today: day,
        points: used ? [{ day, amount: used, requests: 2 }] : [],
      },
    },
    failure: null,
  };
}
export function handleDemoAdminRoutes(
  context: DemoRuntimeContext,
): unknown | undefined {
  const { path, method, params, body, bodyRecord, siteId, teamId, locale } =
    context;
  const options = { body };
  if (path === "/api/private/admin/performance-reporting-config") {
    return {
      ok: true,
      data: {
        enabled:
          typeof bodyRecord.enabled === "boolean" ? bodyRecord.enabled : true,
        effective: false,
        reason: "demo",
      },
    };
  }
  // Write operations → read-only stub
  if (
    method === "POST" ||
    method === "PATCH" ||
    method === "PUT" ||
    method === "DELETE"
  ) {
    if (path.includes("/admin/scheduled-tasks")) {
      if (
        bodyRecord.action !== undefined &&
        !controlDemoScheduledTask(bodyRecord.taskKey, bodyRecord.action)
      )
        return demoBadRequest("The task cannot do this now");
      const retentionPatch =
        bodyRecord.retention &&
        typeof bodyRecord.retention === "object" &&
        !Array.isArray(bodyRecord.retention)
          ? (bodyRecord.retention as Record<string, unknown>)
          : {};
      if (bodyRecord.retentionDays !== undefined) {
        retentionPatch.scheduledTaskLogsDays = bodyRecord.retentionDays;
      }
      updateDemoScheduledTasks({
        taskKey: bodyRecord.taskKey,
        enabled: bodyRecord.enabled,
        dailyTime: bodyRecord.dailyTime,
        retention:
          Object.keys(retentionPatch).length > 0 ? retentionPatch : undefined,
        retentionDays: bodyRecord.retentionDays,
      });
      return { ok: true, data: generateDemoScheduledTasks(params) };
    }
    if (path.includes("/admin/ai-chat-provider")) {
      if (method === "DELETE") {
        demoChatProvider = null;
        return { ok: true, data: demoChatProviderResult() };
      }
      const update = parseChatProviderUpdate(bodyRecord);
      if (!update.ok) return demoBadRequest(update.message);
      const { apiKey, ...changes } = update.input;
      demoChatProvider = {
        ...DEFAULT_DEMO_CHAT_PROVIDER,
        ...demoChatProvider,
        ...changes,
        ...(apiKey ? { testedAt: Date.now() } : {}),
      };
      return { ok: true, data: demoChatProviderResult() };
    }
    if (path.includes("/admin/ai-config")) {
      const update = parseAiConfigUpdate(bodyRecord);
      if (!update.ok) return demoBadRequest(update.message);
      demoAiChanges = {
        ...demoAiChanges,
        ...update.input,
        updatedAt: Date.now(),
      };
      return { ok: true, data: demoAiConfig() };
    }
    if (path.includes("/admin/analytics-engine-config")) {
      const body = bodyRecord as {
        accountId?: unknown;
        apiToken?: unknown;
        clearApiToken?: unknown;
      };
      const config = defaultAnalyticsEngineConfig();
      config.accountId = String(body.accountId ?? "").trim();
      config.configured =
        body.clearApiToken !== true &&
        String(body.apiToken ?? "").trim() !== "";
      config.apiTokenHint = config.configured ? "••••demo" : "";
      config.updatedAt = Date.now();
      return { ok: true, data: redactAnalyticsEngineConfig(config) };
    }
    if (path.includes("/funnels")) {
      if (method === "DELETE") return deleteDemoFunnel(siteId, params);
      if (method === "PATCH")
        return updateDemoFunnel(siteId, params, options.body);
      return createDemoFunnel(siteId, options.body);
    }
    if (path.includes("/goals") && !path.includes("/analytics/goals/")) {
      if (method === "DELETE") return deleteDemoGoal(siteId, params);
      if (method === "PATCH")
        return updateDemoGoal(siteId, params, options.body);
      return createDemoGoal(siteId, options.body);
    }
    // Special cases that need real-looking responses
    if (path === "/api/public/session" || path.includes("/auth/login")) {
      const user = getDemoUser();
      return { ok: true, data: { user, teams: getDemoTeams() } };
    }
    if (path.includes("/auth/me")) {
      const user = getDemoUser();
      return { ok: true, data: { user, teams: getDemoTeams() } };
    }
    if (path.includes("/profile")) {
      const body =
        options.body && typeof options.body === "object" ? options.body : {};
      const profileBody = body as {
        email?: unknown;
        name?: unknown;
        timeZone?: unknown;
        preferredLocale?: unknown;
        preferences?: unknown;
        username?: unknown;
      };
      const user = getDemoUser();
      const patch = parseAccountPreferencesPatch({
        ...(typeof profileBody.timeZone === "string"
          ? { timeZone: profileBody.timeZone }
          : {}),
        ...(typeof profileBody.preferredLocale === "string"
          ? { preferredLocale: profileBody.preferredLocale }
          : {}),
        ...(profileBody.preferences &&
        typeof profileBody.preferences === "object"
          ? profileBody.preferences
          : {}),
      });
      const preferences = readAccountPreferences({
        ...user.preferences,
        ...(patch.ok ? patch.patch : {}),
      });
      return {
        ok: true,
        data: {
          ...user,
          username: String(profileBody.username ?? user.username),
          email: String(profileBody.email ?? user.email),
          name: String(profileBody.name ?? user.name),
          timeZone: preferences.timeZone,
          preferredLocale: preferences.preferredLocale,
          preferences,
        },
      };
    }
    if (path.includes("/site-config")) {
      const config =
        options.body &&
        typeof options.body === "object" &&
        "config" in options.body &&
        options.body.config &&
        typeof options.body.config === "object"
          ? (options.body.config as Record<string, unknown>)
          : {};
      return {
        ok: true,
        data: updateDemoSiteConfig(
          siteId || String(bodyRecord.siteId ?? ""),
          config,
          bodyRecord.blockingPatch,
        ),
      };
    }
    if (path.includes("/admin/notification-email/test")) {
      return {
        ok: true,
        data: {
          provider: "resend",
          messageId: "demo-email-message",
          durationMs: 128,
        },
      };
    }
    if (path.includes("/admin/login-turnstile/test")) {
      return { ok: true, data: { verified: true, hostname: "demo.local" } };
    }
    if (path.includes("/admin/login-turnstile")) {
      if (method === "DELETE") {
        return { ok: true, data: demoLoginTurnstileConfig() };
      }
      return {
        ok: true,
        data: demoLoginTurnstileConfig(bodyRecord),
      };
    }
    if (path.includes("/admin/api-keys")) {
      const body =
        options.body && typeof options.body === "object" ? options.body : {};
      const keyBody = body as {
        keyId?: unknown;
        name?: unknown;
        scopes?: unknown;
        siteIds?: unknown;
        teamId?: unknown;
      };
      const now = nowSeconds();
      const team = String(keyBody.teamId || teamId || getDemoTeams()[0].id);
      const keys = generateDemoApiKeys(team);
      if (!keyBody.keyId) {
        const createdName = String(keyBody.name ?? "").trim();
        if (createdName.length < 2) return demoBadRequest("name is required");
        if (!Array.isArray(keyBody.scopes) || keyBody.scopes.length === 0) {
          return demoBadRequest("at least one scope is required");
        }
      }
      if (keyBody.keyId) {
        const key = keys.find((item) => item.id === keyBody.keyId);
        if (method === "PATCH") {
          return {
            ok: true,
            data: {
              ...(key ?? {
                id: String(keyBody.keyId),
                teamId: team,
                name: "API key",
                prefix: "",
                scopes: [],
                siteIds: [],
                createdByUserId: "",
                expiresAt: 0,
                revokedAt: null,
                revokedByUserId: "",
                rotatedFromKeyId: "",
                lastUsedAt: null,
                createdAt: now,
                updatedAt: now,
                status: "active",
              }),
              status: "revoked",
              revokedAt: now,
              revokedByUserId: getDemoUser().id,
              updatedAt: now,
            },
          };
        }
      }
      return {
        ok: true,
        data: {
          key: {
            ...keys[0],
            id: `demo-api-key-created-${now}`,
            name: String(keyBody.name || "Demo API key"),
            scopes: Array.isArray(keyBody.scopes)
              ? keyBody.scopes
              : keys[0].scopes,
            siteIds: Array.isArray(keyBody.siteIds) ? keyBody.siteIds : [],
            createdAt: now,
            updatedAt: now,
            lastUsedAt: null,
            status: "active",
          },
          secret: `if_demo_${now.toString(36)}_preview_secret`,
        },
      };
    }
    if (path.includes("/admin/team-invites")) {
      const now = nowSeconds();
      const inviteTeamId = String(
        bodyRecord.teamId || teamId || getDemoTeams()[0].id,
      );
      const rawRole = String(bodyRecord.role || "").toLowerCase();
      if (rawRole && rawRole !== "member" && rawRole !== "admin") {
        return demoBadRequest("Invite role must be member or admin");
      }
      const role = rawRole === "admin" ? "admin" : "member";
      const email = String(bodyRecord.email || "").trim();
      if (!email) return demoBadRequest("A valid email is required");
      const siteIds =
        role === "member" && Array.isArray(bodyRecord.siteIds)
          ? bodyRecord.siteIds
          : [];
      const token = `demo_created_${role}_${now.toString(36)}`;
      return {
        ok: true,
        data: {
          invite: {
            id: `demo-team-invite-created-${now}`,
            type: "team_invite",
            teamId: inviteTeamId,
            userId: "",
            email,
            payload: { teamRole: role, siteIds },
            code: token,
            url: `https://demo.insightflare.net/invite#token=${token}`,
            createdByUserId: getDemoUser().id,
            createdAt: now,
            expiresAt: now + Number(bodyRecord.expiresInHours || 72) * 60 * 60,
            usedAt: null,
            usedByUserId: "",
            revokedAt: null,
            status: "active",
          },
          url: `https://demo.insightflare.net/invite#token=${token}`,
        },
      };
    }
    if (path.includes("/admin/notification-test")) {
      return {
        ok: true,
        data: generateDemoNotificationTest(options.body),
      };
    }
    if (path === "/api/private/notifications") {
      return { ok: true, data: { updated: 1 } };
    }
    if (path === "/api/private/notifications/preferences") {
      return { ok: true, data: demoNotificationPreferences };
    }
    const notificationReadMatch = path.match(
      /^\/api\/private\/notifications\/([^/]+)$/,
    );
    if (notificationReadMatch) {
      const messageId = decodeURIComponent(
        notificationReadMatch[1] || "demo-notification-message-attention",
      );
      const message =
        generateDemoNotificationMessages(
          teamId || getDemoTeams()[0].id,
          locale,
        ).find((item) => item.id === messageId) ?? null;
      return {
        ok: true,
        data: message
          ? { ...message, readAt: Math.floor(Date.now() / 1000) }
          : null,
      };
    }
    if (path.includes("/admin/notification-rules")) {
      if (path.includes("/admin/notification-rules/preview")) {
        return {
          ok: true,
          data: generateDemoNotificationRulePreview(options.body),
        };
      }
      if (path.includes("/admin/notification-rules/run")) {
        return {
          ok: true,
          data: generateDemoNotificationRuleRun(options.body),
        };
      }
      if (method === "DELETE") {
        return {
          ok: true,
          data: { id: String(params.id || ""), removed: true },
        };
      }
      return {
        ok: true,
        data: createDemoNotificationRule(options.body),
      };
    }
    if (path.includes("/admin/notification-email")) {
      if (method === "DELETE") {
        return {
          ok: true,
          data: redactNotificationEmailConfig(defaultNotificationEmailConfig()),
        };
      }
      const body =
        options.body && typeof options.body === "object" ? options.body : {};
      const emailBody = body as {
        clearResendApiKey?: unknown;
        enabled?: unknown;
        fromEmail?: unknown;
        fromName?: unknown;
        provider?: unknown;
        replyTo?: unknown;
        resendApiKey?: unknown;
      };
      const configured =
        typeof emailBody.resendApiKey === "string" &&
        emailBody.resendApiKey.trim().length > 0 &&
        emailBody.clearResendApiKey !== true;
      return {
        ok: true,
        data: {
          ...redactNotificationEmailConfig(defaultNotificationEmailConfig()),
          enabled:
            typeof emailBody.enabled === "boolean" ? emailBody.enabled : false,
          provider: emailBody.provider === "none" ? "none" : "resend",
          fromName: String(emailBody.fromName || "InsightFlare"),
          fromEmail: String(emailBody.fromEmail || ""),
          replyTo: String(emailBody.replyTo || ""),
          baseUrl: "https://demo.insightflare.net",
          resend: {
            configured,
            apiKeyHint: configured ? "••••demo" : "",
          },
          updatedAt: Date.now(),
        },
      };
    }
    if (path === "/api/private/admin/sites") {
      const creating = method === "POST";
      if (
        creating
          ? !isWebProjectInput(bodyRecord)
          : hasProjectTypeField(bodyRecord)
      ) {
        return demoBadRequest(
          creating
            ? "Only Web projects can be created"
            : "Project type cannot be changed",
        );
      }
      const domain =
        creating || "domain" in bodyRecord
          ? normalizeWebDomain(bodyRecord.domain)
          : undefined;
      if (domain === null) return demoBadRequest("A valid domain is required");
      const requestedTeamId = String(
        bodyRecord.teamId || teamId || getDemoTeams()[0].id,
      );
      const teams = getDemoTeams();
      const existing = creating
        ? undefined
        : teams
            .flatMap((team) => getDemoSites(team.id))
            .find((site) => site.id === bodyRecord.siteId);
      if (!creating && !existing) return demoBadRequest("Invalid project");
      if (existing && bodyRecord.intent === "remove") {
        return {
          ok: true,
          data: { siteId: existing.id, teamId: existing.teamId, removed: true },
        };
      }
      if (creating && !teams.some((team) => team.id === requestedTeamId))
        return demoBadRequest("Invalid team");
      const name = String(bodyRecord.name ?? existing?.name ?? "").trim();
      if (!name) return demoBadRequest("Project name is required");
      const requestedSlug =
        bodyRecord.projectSlug === undefined
          ? undefined
          : normalizeExplicitProjectSlug(String(bodyRecord.projectSlug ?? ""));
      if (requestedSlug === null) return demoBadRequest("Invalid project slug");
      const projectId =
        existing?.id ?? `demo-project-${globalThis.crypto.randomUUID()}`;
      const projectSlug =
        requestedSlug ??
        existing?.projectSlug ??
        createProjectSlug(name, projectId);
      return {
        ok: true,
        data: {
          ...existing,
          id: projectId,
          teamId: existing?.teamId ?? requestedTeamId,
          name,
          domain: domain ?? existing?.domain ?? "",
          projectSlug,
          projectType: existing?.projectType ?? "web",
          publicEnabled:
            typeof bodyRecord.publicEnabled === "boolean"
              ? bodyRecord.publicEnabled
              : (existing?.publicEnabled ?? false),
          publicSlug:
            typeof bodyRecord.publicSlug === "string"
              ? bodyRecord.publicSlug
              : (existing?.publicSlug ?? null),
          createdAt: existing?.createdAt ?? Date.now(),
          updatedAt: Date.now(),
        },
      };
    }
    if (path.includes("/admin/teams")) {
      const teamId = String(params.teamId || bodyRecord.teamId || "").trim();
      if (!teamId) return demoBadRequest("teamId is required");
      const existing =
        getDemoTeams().find((team) => team.id === teamId) ?? getDemoTeams()[0];
      const intent = String(bodyRecord.intent ?? "").toLowerCase();
      if (intent === "remove" || intent === "delete") {
        return {
          ok: true,
          data: {
            teams: getDemoTeams().filter((team) => team.id !== teamId),
          },
        };
      }
      const name = String(bodyRecord.name ?? "").trim();
      if (name.length < 2) return demoBadRequest("Team name is required");
      return { ok: true, data: { ...existing, name } };
    }
    if (path.includes("/admin/members")) {
      const teamId = String(params.teamId || bodyRecord.teamId || "").trim();
      const userId = String(
        params.userId || bodyRecord.userId || bodyRecord.user || "",
      ).trim();
      if (!teamId) return demoBadRequest("teamId is required");
      if (!userId)
        return demoBadRequest("teamId and user identifier are required");
      return { ok: true, data: { teamId, members: getDemoMembers(teamId) } };
    }
    if (path.includes("/admin/users")) {
      const userId = String(
        params.userId || bodyRecord.userId || bodyRecord.id || "",
      ).trim();
      const teamId = String(params.teamId || bodyRecord.teamId || "").trim();
      const user = getDemoUsers()[0];
      return {
        ok: true,
        data: {
          user: { ...user, id: userId || user.id },
          ...(teamId ? { teamId } : {}),
        },
      };
    }
    // Generic write → return empty success
    return { ok: true, data: {} };
  }

  // GET routes
  if (path === "/api/private/session" || path.includes("/admin/auth/me")) {
    return { ok: true, data: { user: getDemoUser(), teams: getDemoTeams() } };
  }
  if (path.includes("/admin/users")) {
    return { ok: true, data: getDemoUsers() };
  }
  if (path.includes("/admin/teams")) {
    return { ok: true, data: getDemoTeams() };
  }
  if (path.includes("/admin/team-invites")) {
    const tid = teamId || getDemoTeams()[0].id;
    return { ok: true, data: generateDemoTeamInvites(tid) };
  }
  if (path.includes("/admin/sites")) {
    const tid = teamId || getDemoTeams()[0].id;
    return { ok: true, data: getDemoSites(tid) };
  }
  if (path.includes("/admin/members")) {
    const tid = teamId || getDemoTeams()[0].id;
    return { ok: true, data: getDemoMembers(tid) };
  }
  if (path.includes("/admin/site-config")) {
    return { ok: true, data: getDemoSiteConfig(siteId) };
  }
  if (path.includes("/admin/script-snippet")) {
    return { ok: true, data: getDemoScriptSnippet(siteId) };
  }
  if (path.includes("/admin/api-keys")) {
    const tid = teamId || getDemoTeams()[0].id;
    return { ok: true, data: generateDemoApiKeys(tid) };
  }
  if (path.includes("/admin/ai-chat-provider")) {
    return { ok: true, data: demoChatProviderResult() };
  }
  if (path.includes("/admin/ai-config")) {
    return { ok: true, data: demoAiConfig() };
  }
  if (path.includes("/admin/analytics-engine-config")) {
    const config = defaultAnalyticsEngineConfig();
    return { ok: true, data: redactAnalyticsEngineConfig(config) };
  }
  if (path.includes("/admin/request-observation")) {
    return demoRequestObservationResponse(params);
  }
  if (path.includes("/admin/notification-rules")) {
    return {
      ok: true,
      data: generateDemoNotificationRules(teamId || getDemoTeams()[0].id),
    };
  }
  if (path === "/api/private/notifications") {
    const messages = generateDemoNotificationMessages(
      teamId || getDemoTeams()[0].id,
      locale,
    );
    const ruleId = String(params.ruleId ?? "").trim();
    return {
      ok: true,
      data: {
        messages: ruleId
          ? messages.filter((message) => message.ruleId === ruleId)
          : messages,
        places: demoNotificationPlaces(teamId),
        unreadAttentionCount: messages.filter(
          (message) => message.requiresAttention && message.readAt === null,
        ).length,
      },
    };
  }
  if (path === "/api/private/notifications/preferences") {
    return { ok: true, data: demoNotificationPreferences };
  }
  if (path.includes("/admin/notification-email")) {
    return {
      ok: true,
      data: redactNotificationEmailConfig(defaultNotificationEmailConfig()),
    };
  }
  if (path.includes("/admin/login-turnstile")) {
    return { ok: true, data: demoLoginTurnstileConfig() };
  }
  if (path === "/api/public/login-security") {
    return {
      ok: true,
      data: {
        turnstile: {
          enabled: false,
          siteKey: "",
          mode: "invisible",
        },
      },
    };
  }
  if (path.includes("/admin/scheduled-tasks")) {
    return generateDemoScheduledTasks(params);
  }
  if (path.includes("/admin/system-performance")) {
    return generateDemoInvocationMetrics(params);
  }
  if (path.includes("/admin/do-diagnostic")) {
    return generateDemoDoDiagnosticScoped(params);
  }
  return undefined;
}
