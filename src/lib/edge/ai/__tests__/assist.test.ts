import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ChartExplainInput } from "@/lib/ai/chart-explanation";
import {
  askAssist,
  type AssistRequest,
  isBackgroundAssistUsable,
  readAssistStatus,
  SERVICE_REASONING_TOKENS,
  SERVICE_TIMEOUT_MS,
} from "@/lib/edge/ai/assist";
import { draftRule } from "@/lib/edge/ai/describe-rule";
import { explainChart } from "@/lib/edge/ai/explain-chart";
import type { KnownNames } from "@/lib/edge/ai/known-names";
import { summarizeReport } from "@/lib/edge/ai/report-summary";
import { encryptSecret } from "@/lib/edge/auth/secret-encryption";
import { readConfig } from "@/lib/edge/system-config";
import type { Env } from "@/lib/edge/types";
import { SECRET_PURPOSES } from "@/lib/secrets";

vi.mock("@/lib/edge/system-config", () => ({ readConfig: vi.fn() }));

const run = vi.fn();
const ledger = { reserve: vi.fn(), settle: vi.fn() };
const fetcher = vi.fn();
const base = {
  MAIN_SECRET: "m".repeat(48),
  AI_LEDGER_DO: { idFromName: (name: string) => name, get: () => ledger },
} as unknown as Env;
const env = { ...base, AI: { run } } as unknown as Env;
let provider: Record<string, unknown> | null;
let workers: Record<string, unknown> | null;

const answer = (content: string, finish = "stop") =>
  new Response(
    `data: ${JSON.stringify({
      choices: [{ delta: { content }, finish_reason: finish }],
      usage: { prompt_tokens: 9, completion_tokens: 3 },
    })}\n\n`,
    { headers: { "Content-Type": "text/event-stream" } },
  );
/** Answers only when the request is aborted. */
const hang = (_url: string, init: RequestInit) =>
  new Promise<Response>((_, reject) => {
    init.signal!.addEventListener("abort", () => reject(new Error("aborted")));
  });
const request: AssistRequest = {
  userId: "alice",
  feature: "chart_explanation",
  messages: [{ role: "user", content: "data" }],
  maxTokens: 500,
  timeoutMs: 25_000,
  json: true,
};
const reserved = () => ledger.reserve.mock.lastCall![0];
const sentBody = () => JSON.parse(fetcher.mock.lastCall![1].body);
const chart: ChartExplainInput = {
  locale: "en",
  title: "Cities",
  timeZone: "UTC",
  period: { from: 0, to: 86_400_000 },
  filtered: false,
  metrics: [{ label: "Views", additive: true }],
  rows: [{ label: "Springfield", values: [{ value: 7 }] }],
  truncated: false,
  detailed: true,
};

beforeEach(async () => {
  vi.resetAllMocks();
  provider = {
    enabled: false,
    assist: true,
    baseUrl: "https://api.provider.com/v1",
    model: "model-a",
    apiKeyEncrypted: await encryptSecret(
      base,
      "sk-1234",
      SECRET_PURPOSES.chatProviderSecretEncryption,
    ),
    dailyLimit: 100_000,
  };
  // Workers AI is off, which says nothing about the service.
  workers = { enabled: false, dailyLimit: 0 };
  vi.mocked(readConfig).mockImplementation(async (_env, key) =>
    key.includes("chat-provider") ? provider : workers,
  );
  ledger.reserve.mockResolvedValue({ ok: true });
  fetcher.mockImplementation(async () => answer(" fine "));
  run.mockResolvedValue({ choices: [{ message: { content: "workers" } }] });
  vi.stubGlobal("fetch", fetcher);
  vi.stubGlobal("Cloudflare", {
    compatibilityFlags: { global_fetch_strictly_public: true },
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("which model does the other AI tasks", () => {
  it("is Workers AI until the service is switched over", async () => {
    workers = null;
    // Conversations being on does not move these tasks.
    provider = { ...provider, assist: false, enabled: true };
    expect(await askAssist(env, request)).toEqual({
      ok: true,
      text: "workers",
    });
    provider = null;
    await askAssist(env, request);
    expect(run).toHaveBeenCalledTimes(2);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("is the service alone, which needs no Workers AI", async () => {
    expect(await askAssist(base, request)).toEqual({ ok: true, text: "fine" });
    expect(await readAssistStatus(base)).toEqual({
      available: true,
      details: false,
    });
    expect(await isBackgroundAssistUsable(base)).toBe(true);
    expect(reserved()).toMatchObject({
      unit: "tokens",
      model: "model-a",
      dailyLimit: 100_000,
      userDailyLimit: 25_000,
    });
    expect(reserved().estimate).toBeGreaterThan(500 + SERVICE_REASONING_TOKENS);
    expect(sentBody()).toMatchObject({
      max_tokens: 500 + SERVICE_REASONING_TOKENS,
    });
    expect(sentBody()).not.toHaveProperty("response_format");
    expect(run).not.toHaveBeenCalled();
  });

  it("does not run without the ledger", async () => {
    const unbound = { AI: { run } } as unknown as Env;
    workers = null;
    expect(await askAssist(unbound, request)).toEqual({
      ok: false,
      reason: "disabled",
    });
    expect(fetcher).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it.each([401, 402, 429, 500])(
    "reports a failure after %i and never turns to Workers AI",
    async (status) => {
      workers = null;
      fetcher.mockResolvedValue(
        Response.json({ error: "secret words" }, { status }),
      );
      expect(await askAssist(env, request)).toEqual({
        ok: false,
        reason: "failed",
      });
      expect(run).not.toHaveBeenCalled();
    },
  );

  it("does not turn to the service when Workers AI fails", async () => {
    workers = null;
    provider = { ...provider, assist: false };
    run.mockRejectedValue(new Error("down"));
    expect(await askAssist(env, request)).toEqual({
      ok: false,
      reason: "failed",
    });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("fails when the key can no longer be read", async () => {
    workers = null;
    provider = { ...provider, apiKeyEncrypted: "damaged" };
    expect(await askAssist(env, request)).toEqual({
      ok: false,
      reason: "failed",
    });
    expect(run).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("keeps what a limit means, and fails on a cut off answer", async () => {
    ledger.reserve.mockResolvedValueOnce({ ok: false, reason: "user_limit" });
    expect(await askAssist(env, request)).toEqual({
      ok: false,
      reason: "user_limit",
    });
    expect(fetcher).not.toHaveBeenCalled();
    fetcher.mockResolvedValueOnce(answer("half a sente", "length"));
    expect(await askAssist(env, request)).toEqual({
      ok: false,
      reason: "failed",
    });
  });

  it("gives scheduled work a limit of its own", async () => {
    const scheduled = { ...request, userId: "background", background: true };
    await askAssist(env, scheduled);
    expect(reserved()).toMatchObject({
      userId: "background",
      userDailyLimit: 25_000,
    });
    provider = { ...provider, backgroundDailyLimit: 700, userDailyLimit: 9 };
    await askAssist(env, scheduled);
    expect(reserved()).toMatchObject({ userDailyLimit: 700 });
  });

  it.each([
    ["the usual time", undefined, SERVICE_TIMEOUT_MS],
    ["what the caller has left", 5_000, 5_000],
  ])("gives up after %s", async (_name, leftMs, after) => {
    fetcher.mockImplementation(hang);
    vi.useFakeTimers();
    let result: unknown;
    void askAssist(env, { ...request, leftMs }).then((value) => {
      result = value;
    });
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(after - 1_000);
    expect(result).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() =>
      expect(result).toEqual({ ok: false, reason: "timeout" }),
    );
  });

  it("summarizes reports with the service within the time of the run", async () => {
    fetcher.mockImplementation(hang);
    provider = { ...provider, backgroundDailyLimit: 900 };
    const counts = { views: 900, visitors: 400, sessions: 500 };
    const report = { reportType: "weekly", metrics: counts };
    const result = await summarizeReport(env, "en", report, { leftMs: 50 });
    expect(result).toMatchObject({ ok: false });
    expect(reserved()).toMatchObject({
      userId: "background",
      feature: "report_summary",
      userDailyLimit: 900,
    });
    expect(run).not.toHaveBeenCalled();
  });
});

describe("what is not shared with the service", () => {
  it("refuses charts of places until it is shared", async () => {
    expect(await explainChart(env, "alice", chart)).toEqual({
      status: "error",
      reason: "not_shared",
    });
    // Also when it is not said, as by a page from before an upgrade.
    const { detailed: _, ...unsaid } = chart;
    expect(await explainChart(env, "alice", unsaid)).toMatchObject({
      reason: "not_shared",
    });
    expect(ledger.reserve).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
    fetcher.mockImplementation(async () => answer("- Springfield has 7."));
    expect(
      await explainChart(env, "alice", { ...chart, detailed: false }),
    ).toMatchObject({ status: "ok" });
    provider = { ...provider, shareDetails: true };
    fetcher.mockImplementation(async () => answer("- Springfield has 7."));
    expect(await explainChart(env, "alice", chart)).toMatchObject({
      status: "ok",
    });
    expect(await readAssistStatus(env)).toMatchObject({ details: true });
  });

  it("explains them with Workers AI as before", async () => {
    workers = null;
    provider = null;
    run.mockResolvedValue({
      choices: [{ message: { content: "- Springfield has 7." } }],
    });
    expect(await explainChart(env, "alice", chart)).toMatchObject({
      status: "ok",
    });
  });

  it("leaves city names out of rules", async () => {
    const names = {
      page: ["/pricing"],
      source: [],
      country: [],
      city: ["Springfield"],
      browser: [],
      os: [],
      language: [],
      campaign: [],
      utm_source: [],
      utm_medium: [],
      events: [],
    } satisfies KnownNames;
    const told = async (details: boolean) => {
      const ask = vi.fn(async () => ({ ok: false, reason: "failed" }) as const);
      await draftRule(
        { locale: "en", sentence: "over 100 visitors" },
        [{ id: "s", name: "S", domain: "s.test" }],
        new Map([["s", names]]),
        details,
        ask,
      );
      return JSON.stringify(ask.mock.calls);
    };
    expect(await told(false)).toContain("/pricing");
    expect(await told(false)).not.toContain("Springfield");
    expect(await told(true)).toContain("Springfield");
  });
});
