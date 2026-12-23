import { afterEach, describe, expect, it, vi } from "vitest";

import { type InsightFlareClient, loadInsightFlare } from "../src/index";

class FakeScript extends EventTarget {
  src = "";
  async = false;
  crossOrigin = "";
  nonce = "";
  remove = vi.fn();
}

function client(siteId = "demo"): InsightFlareClient {
  return {
    version: "7",
    siteId,
    track: vi.fn(() => true),
    trackOnce: vi.fn(() => true),
    page: vi.fn(),
    identify: vi.fn(),
    reset: vi.fn(),
    setGlobalProperties: vi.fn(),
    clearGlobalProperties: vi.fn(),
    debug: vi.fn(),
    flush: vi.fn(),
    getVisitId: vi.fn(() => null),
    setMode: vi.fn(),
    getMode: vi.fn(() => "active"),
  };
}

function browser() {
  const scripts: FakeScript[] = [];
  const window = Object.assign(new EventTarget(), {
    insightflare: undefined as InsightFlareClient | undefined,
  });
  const append = vi.fn((script: FakeScript) => {
    scripts.push(script);
    script.remove.mockImplementation(() => {
      scripts.splice(scripts.indexOf(script), 1);
    });
  });
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", {
    scripts,
    createElement: () => new FakeScript(),
    head: { append },
  });
  return { window, scripts, append };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const config = { host: "https://analytics.test", siteId: "demo" };

describe("typed InsightFlare loader", () => {
  it("imports and runs on the server without a document", async () => {
    vi.stubGlobal("window", undefined);
    expect(await loadInsightFlare(config)).toEqual({
      status: "disabled",
      reason: "server",
    });
  });

  it("coalesces equivalent calls until one script loads and never tracks itself", async () => {
    const { window, scripts, append } = browser();
    const pending = loadInsightFlare({ ...config, nonce: "policy-nonce" });
    expect(
      loadInsightFlare({ ...config, host: "https://analytics.test/" }),
    ).toBe(pending);
    expect(append).toHaveBeenCalledTimes(1);
    expect(scripts[0]?.src).toBe(
      "https://analytics.test/script.js?siteId=demo",
    );
    expect(scripts[0]?.nonce).toBe("policy-nonce");
    expect(scripts[0]?.crossOrigin).toBe("anonymous");
    window.insightflare = client();
    scripts[0]?.dispatchEvent(new Event("load"));
    expect(await pending).toEqual({
      status: "ready",
      client: window.insightflare,
    });
    expect(await loadInsightFlare(config)).toEqual({
      status: "ready",
      client: window.insightflare,
    });
    expect(window.insightflare.page).not.toHaveBeenCalled();
    expect(window.insightflare.track).not.toHaveBeenCalled();
  });

  it("reuses an externally inserted script, detects other collector hosts and sites", async () => {
    const { window, scripts, append } = browser();
    const element = new FakeScript();
    element.src = "https://analytics.test/script.js?siteId=demo";
    scripts.push(element);
    const pending = loadInsightFlare(config);
    expect(
      await loadInsightFlare({ ...config, host: "https://other.test" }),
    ).toEqual({
      status: "failed",
      reason: "conflict",
    });
    expect(await loadInsightFlare({ ...config, siteId: "other" })).toEqual({
      status: "failed",
      reason: "conflict",
    });
    expect(append).not.toHaveBeenCalled();
    window.insightflare = client();
    element.dispatchEvent(new Event("load"));
    expect(await pending).toEqual({
      status: "ready",
      client: window.insightflare,
    });
  });

  it("reports pending without denying callers the ability to grant consent", async () => {
    const { window, scripts } = browser();
    const pending = loadInsightFlare(config);
    window.insightflare = { ...client(), getMode: () => "pending" };
    scripts[0]?.dispatchEvent(new Event("load"));
    expect(await pending).toEqual({
      status: "disabled",
      reason: "pending",
      client: window.insightflare,
    });
    expect(await loadInsightFlare(config)).toEqual(await pending);
  });

  it("allows retry only after definitive network failure", async () => {
    const { scripts, append } = browser();
    const failed = loadInsightFlare(config);
    scripts[0]?.dispatchEvent(new Event("error"));
    expect(await failed).toEqual({ status: "failed", reason: "load_error" });
    expect(scripts).toHaveLength(0);
    const retry = loadInsightFlare(config);
    scripts[0]?.dispatchEvent(new Event("load"));
    expect(await retry).toEqual({ status: "failed", reason: "not_installed" });
    expect(append).toHaveBeenCalledTimes(2);
  });

  it("does not start a second script on timeout while the first may still execute", async () => {
    vi.useFakeTimers();
    const { scripts } = browser();
    const pending = loadInsightFlare(config);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await pending).toEqual({ status: "failed", reason: "timeout" });
    expect(loadInsightFlare(config)).toBe(pending);
    expect(scripts).toHaveLength(1);
  });

  it("rejects malformed input without starting a script", async () => {
    const { scripts } = browser();
    expect(
      await loadInsightFlare({ ...config, host: "javascript:alert(1)" }),
    ).toEqual({
      status: "failed",
      reason: "invalid_config",
    });
    expect(scripts).toHaveLength(0);
  });
});
