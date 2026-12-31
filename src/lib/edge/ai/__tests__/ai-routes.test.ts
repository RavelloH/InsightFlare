import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { AI_MODELS } from "@/lib/ai/config";
import { canManageTeam } from "@/lib/edge/admin/access";
import { handleAiConfigAdmin } from "@/lib/edge/admin/ai/config";
import { handleAiUsageAdmin } from "@/lib/edge/admin/ai/usage";
import { requireActor } from "@/lib/edge/admin/auth";
import { describeRule } from "@/lib/edge/ai/describe-rule";
import { explainChart } from "@/lib/edge/ai/explain-chart";
import { readSitesOfTeam } from "@/lib/edge/ai/known-names";
import { resolvePrivateSiteForSession } from "@/lib/edge/auth/site-access";
import { readConfig, upsertConfig } from "@/lib/edge/system-config";
import type { Env } from "@/lib/edge/types";
import { privateAiRoutes } from "@/lib/hono/routes/private/ai";
import type { AppEnv } from "@/lib/hono/types";

vi.mock("@/lib/edge/admin/auth", () => ({ requireActor: vi.fn() }));
vi.mock("@/lib/edge/admin/access", () => ({ canManageTeam: vi.fn() }));
vi.mock("@/lib/edge/ai/describe-rule", () => ({ describeRule: vi.fn() }));
vi.mock("@/lib/edge/ai/known-names", () => ({ readSitesOfTeam: vi.fn() }));
vi.mock("@/lib/edge/ai/explain-chart", () => ({ explainChart: vi.fn() }));
vi.mock("@/lib/edge/auth/site-access", () => ({
  resolvePrivateSiteForSession: vi.fn(),
  fetchPublicSite: vi.fn(),
}));
vi.mock("@/lib/edge/system-config", () => ({
  readConfig: vi.fn(),
  upsertConfig: vi.fn(),
}));

const usage = {
  day: "2026-12-24",
  used: 11,
  reserved: 0,
  providerExhausted: false,
  entries: [],
};
const models = vi.fn();
const today = vi.fn();
const history = vi.fn();
const env = {
  AI: { models },
  AI_LEDGER_DO: {
    idFromName: (name: string) => name,
    get: () => ({ today, history }),
  },
} as unknown as Env;

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(readConfig).mockResolvedValue(null);
  models.mockResolvedValue([{ name: AI_MODELS[0].id }]);
  today.mockResolvedValue(usage);
  history.mockResolvedValue({ today: "2026-12-24", points: [] });
});

describe("AI usage", () => {
  const call = async (query: string, target = env, method = "GET") => {
    const url = new URL(`https://app.test/api/private/admin/ai-usage${query}`);
    const response = await handleAiUsageAdmin(
      new Request(url, { method }),
      target,
      url,
    );
    return {
      status: response.status,
      data: ((await response.json()) as { data?: unknown }).data,
    };
  };
  const asAdmin = (isAdmin: boolean) =>
    vi
      .mocked(requireActor)
      .mockResolvedValue({ user: { id: "u" }, isAdmin } as never);

  it("is limited to system administrators and only reads", async () => {
    asAdmin(false);
    expect((await call("?unit=tokens")).status).toBe(403);
    vi.mocked(requireActor).mockResolvedValue(
      new Response("{}", { status: 401 }) as never,
    );
    expect((await call("?unit=tokens")).status).toBe(401);
    asAdmin(true);
    expect((await call("?unit=tokens", env, "POST")).status).toBe(405);
    expect(history).not.toHaveBeenCalled();
  });

  it("returns the days that are kept, up to those asked for", async () => {
    asAdmin(true);
    const shown = {
      points: [{ day: "2026-12-24", amount: 11, requests: 1 }],
      entries: [{ userId: "u1", amount: 11 }],
    };
    history.mockResolvedValue({ today: "2026-12-24", ...shown });
    vi.mocked(readConfig).mockResolvedValue({ aiUsageDays: 40 });
    expect((await call("?unit=tokens&days=7")).data).toEqual({
      days: 7,
      lastDay: "2026-12-24",
      used: 11,
      reserved: 0,
      providerExhausted: false,
      ...shown,
    });
    expect(today).toHaveBeenCalledWith("tokens");
    expect(history).toHaveBeenLastCalledWith("tokens", 7);
    expect((await call("?unit=neurons")).data).toMatchObject({ days: 40 });
    expect(history).toHaveBeenLastCalledWith("neurons", 40);
  });

  it("refuses other units and ranges", async () => {
    asAdmin(true);
    for (const query of [
      "",
      "?unit=euros",
      "?unit=tokens&days=0",
      "?unit=tokens&days=91",
      "?unit=tokens&days=1.5",
      "?unit=tokens&days=all",
    ])
      expect((await call(query)).status, query).toBe(400);
  });

  it("has nothing to show without a ledger", async () => {
    asAdmin(true);
    expect(await call("?unit=tokens", {} as Env)).toEqual({
      status: 200,
      data: null,
    });
  });
});

describe("AI settings", () => {
  const call = async (method: string, body?: unknown, target = env) => {
    const response = await handleAiConfigAdmin(
      new Request("https://app.test/api/private/admin/ai-config", {
        method,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      target,
    );
    return {
      status: response.status,
      body: (await response.json()) as { data: Record<string, unknown> },
    };
  };
  const asAdmin = (isAdmin: boolean) =>
    vi
      .mocked(requireActor)
      .mockResolvedValue({ user: { id: "u" }, isAdmin } as never);

  it("is limited to system administrators", async () => {
    asAdmin(false);
    expect((await call("GET")).status).toBe(403);
    expect((await call("PATCH", { dailyLimit: 1 })).status).toBe(403);
    vi.mocked(requireActor).mockResolvedValue(
      new Response("{}", { status: 401 }) as never,
    );
    expect((await call("GET")).status).toBe(401);
    expect(upsertConfig).not.toHaveBeenCalled();
  });

  it("returns the defaults and model availability", async () => {
    asAdmin(true);
    expect((await call("GET")).body.data).toEqual({
      enabled: true,
      dailyLimit: 8000,
      userDailyLimit: 2000,
      model: AI_MODELS[0].id,
      updatedAt: 0,
      bindingAvailable: true,
      models: AI_MODELS.map(({ id, label }, index) => ({
        id,
        label,
        available: index === 0,
      })),
    });
  });

  it("still loads when Cloudflare cannot answer", async () => {
    asAdmin(true);
    models.mockRejectedValue(new Error("offline"));
    expect((await call("GET")).body.data).toMatchObject({
      bindingAvailable: true,
      models: [{ available: null }, { available: null }],
    });
    expect((await call("GET", undefined, {} as Env)).body.data).toMatchObject({
      bindingAvailable: false,
    });
  });

  it("saves valid changes only", async () => {
    asAdmin(true);
    vi.mocked(readConfig).mockResolvedValue({
      dailyLimit: 5000,
      model: "gone",
    });
    const saved = await call("PATCH", { enabled: false, userDailyLimit: 10 });
    expect(saved.status).toBe(200);
    expect(vi.mocked(upsertConfig).mock.calls[0]![2]).toMatchObject({
      enabled: false,
      dailyLimit: 5000,
      userDailyLimit: 10,
      model: AI_MODELS[0].id,
    });
    for (const bad of [
      { enabled: "yes" },
      { dailyLimit: -1 },
      { dailyLimit: 1.5 },
      { userDailyLimit: 1e9 },
      { model: "@cf/unknown" },
      [],
      {},
      null,
      undefined,
    ])
      expect((await call("PATCH", bad)).status).toBe(400);
    expect((await call("DELETE")).status).toBe(405);
    expect(upsertConfig).toHaveBeenCalledTimes(1);
  });
});

describe("chart explanation route", () => {
  const app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    c.set("session", { userId: "alice" } as never);
    await next();
  });
  app.route("/ai", privateAiRoutes);
  const input = {
    locale: "en",
    title: "Sources",
    timeZone: "UTC",
    period: { from: 1, to: 2 },
    filtered: false,
    metrics: [{ label: "Views", additive: true }],
    rows: [{ label: "Google", values: [{ value: 1 }] }],
    truncated: false,
  };
  const call = (init?: RequestInit) =>
    app.request("https://app.test/ai/explain-chart?siteId=s", init, env);
  const post = (body: string, type = "application/json; charset=utf-8") =>
    call({ method: "POST", headers: { "content-type": type }, body });

  beforeEach(() => {
    vi.mocked(resolvePrivateSiteForSession).mockResolvedValue({
      id: "s",
      name: "S",
      domain: "s.test",
    });
    vi.mocked(explainChart).mockResolvedValue({
      status: "ok",
      findings: ["One."],
    });
  });

  it("needs access to the site", async () => {
    vi.mocked(resolvePrivateSiteForSession).mockResolvedValue(
      new Response("{}", { status: 404 }),
    );
    expect((await call()).status).toBe(404);
    expect((await post(JSON.stringify(input))).status).toBe(404);
    expect(explainChart).not.toHaveBeenCalled();
  });

  it("reports whether charts can be explained", async () => {
    expect(await (await call()).json()).toMatchObject({
      data: { available: true },
    });
    vi.mocked(readConfig).mockResolvedValue({ enabled: false });
    expect(await (await call()).json()).toMatchObject({
      data: { available: false },
    });
  });

  it("explains the submitted chart for the signed-in user", async () => {
    const response = await post(JSON.stringify(input));
    expect(await response.json()).toMatchObject({
      data: { status: "ok", findings: ["One."] },
    });
    expect(vi.mocked(explainChart).mock.calls[0]!.slice(1)).toEqual([
      "alice",
      input,
    ]);
  });

  it("rejects anything that is not a chart", async () => {
    expect((await post("{")).status).toBe(400);
    expect((await post(JSON.stringify({ ...input, rows: [] }))).status).toBe(
      400,
    );
    expect((await post(JSON.stringify(input), "text/plain")).status).toBe(400);
    expect((await call({ method: "DELETE" })).status).toBe(405);
    expect(explainChart).not.toHaveBeenCalled();

    vi.mocked(explainChart).mockRejectedValue(new RangeError("time zone"));
    expect((await post(JSON.stringify(input))).status).toBe(400);
    vi.mocked(explainChart).mockRejectedValue(new Error("broken"));
    expect((await post(JSON.stringify(input))).status).toBe(500);
  });
});

describe("rule description route", () => {
  const app = new Hono<AppEnv>().route("/ai", privateAiRoutes);
  const sites = [{ id: "s", name: "S", domain: "s.test" }];
  const input = { locale: "en", sentence: "over 100 visitors" };
  const call = (init?: RequestInit, query = "?teamId=t") =>
    app.request(`https://app.test/ai/describe-rule${query}`, init, env);
  const post = (body: unknown, type = "application/json") =>
    call({
      method: "POST",
      headers: { "content-type": type },
      body: JSON.stringify(body),
    });

  beforeEach(() => {
    vi.mocked(requireActor).mockResolvedValue({
      user: { id: "alice" },
      isAdmin: false,
    } as never);
    vi.mocked(canManageTeam).mockResolvedValue(true);
    vi.mocked(readSitesOfTeam).mockResolvedValue(sites);
    vi.mocked(describeRule).mockResolvedValue({
      status: "error",
      reason: "timeout",
    });
  });

  it("is for those who can manage the rules of the team", async () => {
    vi.mocked(canManageTeam).mockResolvedValue(false);
    expect((await call()).status).toBe(403);
    expect((await post(input)).status).toBe(403);
    vi.mocked(requireActor).mockResolvedValue(
      new Response("{}", { status: 401 }) as never,
    );
    expect((await post(input)).status).toBe(401);
    expect((await call(undefined, "")).status).toBe(401);
    expect(describeRule).not.toHaveBeenCalled();
  });

  it("reports whether a sentence can be described", async () => {
    expect(await (await call()).json()).toMatchObject({
      data: { available: true, reportSummaries: true },
    });
    // Scheduled reports do not count towards the limit per user.
    vi.mocked(readConfig).mockResolvedValue({ userDailyLimit: 0 });
    expect(await (await call()).json()).toMatchObject({
      data: { available: false, reportSummaries: true },
    });
    vi.mocked(readConfig).mockResolvedValue({ enabled: false });
    expect(await (await call()).json()).toMatchObject({
      data: { available: false },
    });
  });

  it("describes a sentence with the sites of the team", async () => {
    expect(await (await post(input)).json()).toMatchObject({
      data: { status: "error", reason: "timeout" },
    });
    expect(vi.mocked(readSitesOfTeam).mock.calls[0]![1]).toBe("t");
    expect(vi.mocked(describeRule).mock.calls[0]!.slice(1)).toEqual([
      "alice",
      input,
      "t",
      sites,
    ]);
  });

  it("rejects anything else", async () => {
    expect((await post({ ...input, sentence: " " })).status).toBe(400);
    expect((await post({ ...input, sentence: "x".repeat(301) })).status).toBe(
      400,
    );
    expect((await post(input, "text/plain")).status).toBe(400);
    expect((await call(undefined, "")).status).toBe(400);
    expect((await call({ method: "DELETE" })).status).toBe(405);
    vi.mocked(readSitesOfTeam).mockResolvedValue([]);
    expect((await post(input)).status).toBe(400);
    expect(describeRule).not.toHaveBeenCalled();
  });
});
