import { expect, it, vi, afterEach } from "vitest";
import { load } from "./harness";
const DEFAULT_CMP = {
  provider: "explicit" as const,
  category: "analytics",
  timeoutMs: 10000,
};
const config = { cmp: DEFAULT_CMP };
afterEach(() => vi.useRealTimers());
it("unknown cannot observe, defer or replay; timeout is diagnostic only", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const t = load(["cmp", "deferred", "visitor", "pageview", "queue"], {
    config,
    options: { mode: "pending" },
  });
  const a = t.api();
  expect(a.getMode()).toBe("disabled");
  a.setMode("active");
  a.track("before");
  a.setAnalyticsConsent("marketing", "granted");
  expect(a.getMode()).toBe("disabled");
  expect(t.localStorage.getItem).not.toHaveBeenCalled();
  vi.advanceTimersByTime(DEFAULT_CMP.timeoutMs);
  expect(a.getAnalyticsConsent()).toEqual({ state: "unknown", timedOut: true });
  a.setAnalyticsConsent("analytics", "granted");
  a.track("after");
  a.flush();
  await t.settle();
  expect((await t.records()).map((x) => x.name ?? x.kind)).toEqual([
    "pageview",
    "after",
  ]);
  a.track("discard");
  a.setAnalyticsConsent("analytics", "denied");
  a.setMode("active");
  expect(a.getMode()).toBe("disabled");
  a.setAnalyticsConsent("analytics", "granted");
  a.flush();
  await t.settle();
  expect((await t.records()).map((x) => x.name)).not.toContain("discard");
});
it("grant cannot override an explicit or live site mode, DNT or GPC", () => {
  const opts = { mode: "disabled" };
  const a = load(["cmp"], { config, options: opts }).api();
  a.setAnalyticsConsent("analytics", "granted");
  expect(a.getMode()).toBe("disabled");
  opts.mode = "active";
  expect(a.getMode()).toBe("active");
  for (const t of [
    load(["cmp"], { config, doNotTrack: "1" }),
    load(["cmp"], {
      config,
      before: (w) =>
        Object.defineProperty(w.navigator, "globalPrivacyControl", {
          value: true,
        }),
    }),
  ]) {
    t.api().setAnalyticsConsent("analytics", "granted");
    expect(t.api().track("blocked")).toBe(false);
    expect(t.fetch).not.toHaveBeenCalled();
  }
});
it("revocation voids a pending 401 and regrant cannot authorize its retry", async () => {
  let settle!: (code: number) => void;
  const t = load(["cmp"], {
    config: { ...config, policy: "policy" },
    status: () => new Promise<number>((resolve) => (settle = resolve)),
  });
  const a = t.api();
  a.setAnalyticsConsent("analytics", "granted");
  a.track("before");
  expect(t.fetch).toHaveBeenCalledTimes(1);
  a.setAnalyticsConsent("analytics", "denied");
  a.setAnalyticsConsent("analytics", "granted");
  settle(401);
  await t.settle();
  expect(t.fetch).toHaveBeenCalledTimes(1);
});
it("absent means no adapter, category, timer or auto consent; never reads cookies or adds a listener", () => {
  const off = load([], { config });
  expect(off.code).not.toContain("setAnalyticsConsent");
  expect(off.code).not.toContain('"explicit"');
  const t = load(["cmp"], {
    config,
    before: (w) =>
      Object.defineProperty(w.document, "cookie", {
        get: () => {
          throw Error("no cookies");
        },
      }),
  });
  t.api().setAnalyticsConsent("analytics", "granted");
  expect(t.api().getMode()).toBe("active");
  expect(t.listeners).toEqual({ window: [], document: [] });
  expect(t.fetch).not.toHaveBeenCalled();
});
