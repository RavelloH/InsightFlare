import { expect, it, vi, afterEach } from "vitest";
import { load } from "./harness";
import type { TrackerFeature } from "@insightflare/sdk-config/plugins";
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
it.each(["globalPrivacyControl", "doNotTrack"] as const)(
  "rechecks %s without a change to the requested mode",
  async (key) => {
    let blocked = false;
    const t = load(["cmp", "visitor", "pageview", "queue"], {
      config,
      options: { mode: "active" },
      before: (w) =>
        Object.defineProperty(w.navigator, key, {
          configurable: true,
          get: () =>
            key === "doNotTrack" ? (blocked ? "yes" : null) : blocked,
        }),
    });
    const a = t.api();
    a.setAnalyticsConsent("analytics", "granted");
    a.flush();
    const [first] = await t.records();
    a.track("previous");
    blocked = true;
    expect(a.getMode()).toBe("disabled");
    expect(t.localStorage.removeItem).toHaveBeenCalledTimes(1);
    expect(a.track("during")).toBe(false);
    blocked = false;
    expect(a.getMode()).toBe("active");
    a.track("fresh");
    a.flush();
    const [, second, fresh] = await t.records();
    expect(second.kind).toBe("pageview");
    expect(second.previousVisitId).toBeUndefined();
    expect(second.visitorId).not.toBe(first.visitorId);
    expect(fresh.name).toBe("fresh");
    expect((await t.records()).map((r) => r.name)).not.toContain("previous");
  },
);

const deliveryModes: [string, TrackerFeature[]][] = [
  ["direct", []],
  ["deferred", ["deferred"]],
  ["queue", ["queue"]],
  ["deferred and queue", ["deferred", "queue"]],
];
it.each(deliveryModes)(
  "keeps only authorized captures in %s through an opt-out and regrant",
  async (_, features) => {
    let gpc = false;
    const options = { mode: "pending" };
    const t = load(["cmp", "lifecycle", ...features], {
      config,
      options,
      before: (w) =>
        Object.defineProperty(w.navigator, "globalPrivacyControl", {
          get: () => gpc,
        }),
    });
    const a = t.api();
    expect(a.track("unknown")).toBe(false);
    a.setAnalyticsConsent("analytics", "granted");
    expect(a.track("prior")).toBe(features.includes("deferred"));
    gpc = true;
    t.pagehide();
    expect(a.getMode()).toBe("disabled");
    expect(await t.records()).toEqual([]);
    gpc = false;
    options.mode = "active";
    a.track("fresh");
    a.flush();
    expect((await t.records()).map(({ name }) => name)).toEqual(["fresh"]);
  },
);

it("does not read hints until consent or carry an old asynchronous result across regrant", async () => {
  let first!: (value: object) => void;
  let fresh!: (value: object) => void;
  const read = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise<object>((resolve) => {
          first = resolve;
        }),
    )
    .mockImplementationOnce(
      () =>
        new Promise<object>((resolve) => {
          fresh = resolve;
        }),
    );
  const access = vi.fn(() => ({
    platform: "Test",
    getHighEntropyValues: read,
  }));
  const t = load(["cmp", "hints", "pageview"], {
    config,
    before: (w) =>
      Object.defineProperty(w.navigator, "userAgentData", { get: access }),
  });
  const a = t.api();
  expect(access).not.toHaveBeenCalled();
  a.setAnalyticsConsent("analytics", "granted");
  a.setAnalyticsConsent("analytics", "denied");
  a.setAnalyticsConsent("analytics", "granted");
  first({ platform: "Test", model: "old" });
  await t.settle();
  expect(await t.records()).toEqual([]);
  fresh({ platform: "Test", model: "fresh" });
  const [record] = await t.records();
  expect(record.context.uaClientHints.model).toBe("fresh");
  expect(access).toHaveBeenCalledTimes(2);
});

it("explicit CMP cannot import earlier performance measurements into a fresh grant", async () => {
  const t = load(["cmp", "pageview", "vitals"], {
    config,
    monotonicNow: () => 1000,
  });
  const a = t.api();
  expect(t.observers).toEqual([]);
  a.setAnalyticsConsent("analytics", "granted");
  t.observers
    .find(({ type }) => type === "paint")
    ?.emit([{ name: "first-contentful-paint", startTime: 500 }]);
  t.observers
    .find(({ type }) => type === "largest-contentful-paint")
    ?.emit([{ startTime: 1250 }]);
  t.hide();
  const report = (await t.records()).find(({ kind }) => kind === "performance");
  expect(report?.metrics).toMatchObject({ fcp: null, lcp: 1250, ttfb: null });
  const installed = t.observers.length;
  a.setAnalyticsConsent("analytics", "denied");
  a.setAnalyticsConsent("analytics", "granted");
  expect(t.observers).toHaveLength(installed);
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
