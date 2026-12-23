// Regressions from the independent review of 4e360b1f (R01–R05) and the
// follow-up checks. Each case runs the real assembled script.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { validateCollectBatchV1 } from "@insightflare/sdk-core/collect-batch-v1";
import { load } from "./harness";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  vi.setSystemTime(new Date("2026-12-17T10:00:00Z"));
});
afterEach(() => {
  vi.useRealTimers();
});

const POLICY = "policy-v7";
const renewed = (token: string) =>
  new Response(null, {
    headers: {
      "x-insightflare-collect-token": token,
      "x-insightflare-tracker-policy": POLICY,
    },
  });
const utf8 = (text: string) => new TextEncoder().encode(text).length;
const kinds = (records: Array<Record<string, any>>) =>
  records.map((record) => record.name ?? record.kind);

describe("R01 consent generation fences page input", () => {
  it("does not keep global properties read across a revocation", async () => {
    const t = load([]);
    const api = t.api();
    api.setGlobalProperties({
      get prior() {
        api.setMode("disabled");
        api.setMode("active");
        return "old-generation";
      },
    });
    api.track("fresh");
    const [fresh] = await t.records();
    expect(fresh.name).toBe("fresh");
    expect(fresh.properties).toEqual({});
  });

  it("does not keep an identity read across a revocation", async () => {
    const t = load([]);
    const api = t.api();
    api.identify("old-user", {
      get name() {
        api.setMode("disabled");
        api.setMode("active");
        return "old-label";
      },
    });
    api.track("after-identify");
    const [event] = await t.records();
    expect(event.identity).toEqual({ kind: "standalone" });
  });

  it("does not finish an old reset in a new generation", async () => {
    const options: Record<string, unknown> = {};
    const t = load([], { options });
    const api = t.api();
    api.page();
    api.identify("u1");
    options.beforeSend = (record: { kind: string }) => {
      if (record.kind == "leave") {
        options.beforeSend = undefined;
        api.setMode("disabled");
        api.setMode("active");
      }
      return record;
    };
    api.reset();
    // The leave is voided by its own revocation; no new Visit is opened by
    // the old reset, and the new generation starts clean.
    expect(kinds(await t.records())).toEqual(["pageview", "identify"]);
    api.track("next");
    const records = await t.records();
    expect(records[2].identity).toEqual({ kind: "standalone" });
  });

  it("lets the new generation work normally", async () => {
    const t = load([]);
    const api = t.api();
    api.setGlobalProperties({ old: 1 });
    api.setMode("disabled");
    api.setMode("active");
    api.setGlobalProperties({ fresh: 1 });
    api.identify("new-user");
    expect(api.trackOnce("once")).toBe(true);
    const [event] = await t.records();
    expect(event.properties).toEqual({ fresh: 1 });
    expect(event.identity).toEqual({ kind: "standalone", userId: "new-user" });
  });
});

describe("R02 UA Client Hints follow the consent generation", () => {
  const ua = (get: () => Promise<object>) => (win: { navigator: object }) =>
    Object.defineProperty(win.navigator, "userAgentData", {
      value: { platform: "Test", mobile: false, getHighEntropyValues: get },
    });

  for (const via of ["setMode", "live options"] as const) {
    it(`never installs a late result from a revoked generation (${via})`, async () => {
      const resolvers: Array<(value: object) => void> = [];
      const get = vi.fn(
        () => new Promise<object>((resolve) => resolvers.push(resolve)),
      );
      const options: Record<string, unknown> = { mode: "active" };
      const t = load(["hints"], { options, before: ua(get) });
      // A live option change is observed at the SDK's next activity.
      const mode = (next: string) =>
        via == "setMode"
          ? t.api().setMode(next)
          : ((options.mode = next), t.api().getMode());
      mode("disabled");
      resolvers[0]({ platform: "Test", mobile: false, model: "late-old" });
      await t.settle();
      mode("active");
      expect(get).toHaveBeenCalledTimes(2);
      t.api().track("fresh");
      const [fresh] = await t.records();
      expect(fresh.context.uaClientHints).toEqual({
        platform: "Test",
        mobile: false,
      });
      resolvers[1]({ platform: "Test", mobile: false, model: "new" });
      await t.settle();
      t.api().track("later");
      expect((await t.records())[1].context.uaClientHints.model).toBe("new");
    });
  }

  it("does not block the initial pageview on a rejected request", async () => {
    const get = vi.fn(() => Promise.reject(new Error("blocked")));
    const t = load(["hints", "pageview"], { before: ua(get) });
    await t.settle();
    expect(kinds(await t.records())).toEqual(["pageview"]);
    expect(vi.getTimerCount()).toBeLessThanOrEqual(1);
  });
});

describe("R03 runtime-disabled Vitals do not observe", () => {
  it("creates no observer when disabled before the first Visit", async () => {
    const t = load(["vitals", "lifecycle"], {
      options: { disable: ["vitals"] },
    });
    t.api().page();
    t.pagehide();
    expect(t.observers).toEqual([]);
    expect(kinds(await t.records())).toEqual(["pageview", "leave"]);
  });

  it("never reports what was measured once Vitals are disabled", async () => {
    const options: Record<string, unknown> = {};
    const t = load(["pageview", "vitals", "lifecycle"], { options });
    t.observers
      .find(({ type }) => type == "paint")!
      .emit([{ name: "first-contentful-paint", startTime: 10 }]);
    options.disable = ["vitals"];
    t.hide();
    options.disable = [];
    t.show();
    t.pagehide();
    expect(kinds(await t.records())).not.toContain("performance");
  });
});

describe("R04 credential renewal belongs to one consent generation", () => {
  for (const via of ["setMode", "live options"] as const) {
    it(`renews again for a new generation (${via})`, async () => {
      const finishes: Array<(response: Response) => void> = [];
      const options: Record<string, unknown> = { mode: "active" };
      const t = load([], {
        options,
        config: { policy: POLICY },
        status: (call) => (call < 2 ? 401 : 204),
        refresh: () => new Promise((resolve) => finishes.push(resolve)),
      });
      // A live option change is observed at the SDK's next activity.
      const mode = (next: string) =>
        via == "setMode"
          ? t.api().setMode(next)
          : ((options.mode = next), t.api().getMode());
      t.api().track("old");
      await t.settle();
      mode("disabled");
      mode("active");
      t.api().track("fresh");
      await t.settle();
      expect(finishes).toHaveLength(2);
      finishes[0](renewed("late-old-token"));
      await t.settle();
      finishes[1](renewed("fresh-token"));
      await t.settle();
      expect(
        t.sent.map((entry) => [
          kinds(entry.body.records)[0],
          entry.body.collectToken,
        ]),
      ).toEqual([
        ["old", "token_test"],
        ["fresh", "token_test"],
        ["fresh", "fresh-token"],
      ]);
      expect(t.sent[2].body.records).toEqual(t.sent[1].body.records);
      t.api().track("next");
      expect(t.sent[3].body.collectToken).toBe("fresh-token");
    });
  }

  it("coalesces one generation and stops after a second 401", async () => {
    const refresh = vi.fn(() => renewed("t2"));
    const t = load([], {
      config: { policy: POLICY },
      status: () => 401,
      refresh,
    });
    t.api().track("a");
    t.api().track("b");
    await t.settle();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(t.sent).toHaveLength(4);
  });
});

describe("R05 hide-time Queue batches respect UTF-8 request limits", () => {
  const wide = (i: number) => ({
    a: "统".repeat(500),
    b: "计".repeat(500),
    c: "数".repeat(500),
    d: "据".repeat(499) + (i % 10),
  });
  const loadQueue = () => {
    const t = load(["queue"], {
      config: { queue: { batch: 10, wait: 1000, retries: 2, max: 50 } },
      // The first ordinary batch stays in flight.
      status: (call) => (call ? 204 : new Promise<number>(() => {})),
    });
    for (let i = 0; i < 19; i++) t.api().track("e" + i, wide(i));
    return t;
  };
  const inits = (t: ReturnType<typeof load>) =>
    t.fetch.mock.calls.map(([, init]) => init as RequestInit);
  const size = (init: RequestInit) => utf8(init.body as string);
  const valid = (init: RequestInit) =>
    validateCollectBatchV1(JSON.parse(init.body as string), Date.now()).ok;

  it("cuts ordinary batches at 48 KiB of UTF-8", () => {
    const [first] = inits(loadQueue());
    expect(size(first)).toBeLessThanOrEqual(48 * 1024);
    expect(valid(first)).toBe(true);
  });

  it("delivers everything while the page lives on hidden", async () => {
    const t = loadQueue();
    t.hide();
    const keepalive = inits(t).filter((init) => init.keepalive);
    expect(keepalive.length).toBeGreaterThan(0);
    expect(
      keepalive.reduce((sum, init) => sum + size(init), 0),
    ).toBeLessThanOrEqual(64 * 1024);
    await vi.advanceTimersByTimeAsync(5000);
    for (const init of inits(t).slice(1)) {
      expect(size(init)).toBeLessThanOrEqual(48 * 1024);
      expect(valid(init)).toBe(true);
    }
    const after = new Set(
      t.sent.slice(1).flatMap((entry) => kinds(entry.body.records)),
    );
    expect(after.size).toBe(19);
  });

  it("fills, but never exceeds, the keepalive budget at unload", () => {
    const t = loadQueue();
    t.pagehide();
    const unload = inits(t).slice(1);
    const total = unload.reduce((sum, init) => sum + size(init), 0);
    expect(unload.every((init) => init.keepalive && valid(init))).toBe(true);
    expect(total).toBeLessThanOrEqual(64 * 1024);
    expect(total).toBeGreaterThan(56 * 1024);
    // The oldest records leave first.
    const names = t.sent.slice(1).flatMap((entry) => kinds(entry.body.records));
    expect(names).toEqual(names.map((_, i) => "e" + i));
  });
});

describe("follow-up checks", () => {
  it("records real SPA routes when automatic pageviews are not installed", async () => {
    const t = load(["spa"]);
    t.win.history.pushState({}, "", "/next");
    vi.advanceTimersByTime(300);
    const [route] = await t.records();
    expect(route).toMatchObject({ kind: "pageview", navigation: "route" });
    expect(route.context.pathname).toBe("/next");
  });

  it("keeps a redirect made while the initial pageview waits for hints", async () => {
    const t = load(["hints", "pageview", "spa"], {
      before: (win) =>
        Object.defineProperty(win.navigator, "userAgentData", {
          value: {
            platform: "Test",
            getHighEntropyValues: () => new Promise(() => {}),
          },
        }),
    });
    // Keep the hash: happy-dom (unlike browsers) fires hashchange on
    // replaceState when the hash changes, which would mask the bug.
    t.win.history.replaceState({}, "", "/dashboard?x=1#top");
    await vi.advanceTimersByTimeAsync(600);
    const records = await t.records();
    expect(records.map((record) => record.context.pathname)).toEqual([
      "/start",
      "/dashboard",
    ]);
    expect(records[1].previousVisitId).toBe(records[0].visitId);
  });

  it("bounds the trackOnce memory", async () => {
    const t = load([]);
    for (let i = 0; i < 1000; i++) t.api().trackOnce("n" + i);
    expect(t.api().trackOnce("overflow")).toBe(false);
  });
});
