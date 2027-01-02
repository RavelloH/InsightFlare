import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { validateCollectBatchV1 } from "@insightflare/sdk-core/collect-batch-v1";
import { TRACKER_FRAGMENTS } from "../src/fragments.generated";
import { load } from "./harness";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  vi.setSystemTime(new Date("2026-12-17T10:00:00Z"));
});
afterEach(() => {
  vi.useRealTimers();
});

describe("minimal manual SDK", () => {
  it("does nothing on its own: no records, storage, listeners or timers", async () => {
    const t = load([]);
    await vi.runAllTimersAsync();
    expect(await t.records()).toEqual([]);
    expect(t.fetch).not.toHaveBeenCalled();
    expect(t.localStorage.getItem).not.toHaveBeenCalled();
    expect(t.localStorage.setItem).not.toHaveBeenCalled();
    expect(t.listeners).toEqual({ window: [], document: [] });
    expect(t.code).not.toContain("addEventListener");
    expect(t.code).not.toContain("userAgentData");
    expect(vi.getTimerCount()).toBe(0);
    expect(t.api()).toMatchObject({ version: "7", siteId: "site_test" });
  });

  it("sends a standalone event immediately without a visit", async () => {
    const t = load([]);
    t.api().track("signup", { plan: "pro" });
    expect(t.fetch).toHaveBeenCalledTimes(1);
    const [{ body, init }] = t.sent;
    expect(init).toMatchObject({
      method: "POST",
      keepalive: false,
      credentials: "omit",
    });
    // No custom headers: a CORS-safelisted simple request, no preflight.
    expect(init).not.toHaveProperty("headers");
    expect(body).toMatchObject({
      version: 1,
      siteId: "site_test",
    });
    expect(body.records).toHaveLength(1);
    expect(body.records[0]).toMatchObject({
      kind: "event",
      name: "signup",
      properties: { plan: "pro" },
      identity: { kind: "standalone" },
      occurredAt: Date.now(),
      context: {
        hostname: "example.com",
        pathname: "/start",
        query: "?x=1",
        hash: "#top",
        title: "Start",
      },
    });
    expect(validateCollectBatchV1(body, Date.now())).toMatchObject({
      ok: true,
    });
  });

  it("explicit page() creates a visit that later events attach to", async () => {
    const t = load([]);
    t.api().page();
    t.api().track("cta");
    const [pageview, event] = await t.records();
    expect(pageview).toMatchObject({
      kind: "pageview",
      startedAt: Date.now(),
    });
    expect(pageview.navigation).toBeUndefined();
    expect(pageview.visitorId).toBeUndefined();
    expect(event.identity).toEqual({
      kind: "visit",
      visitId: pageview.visitId,
    });
    t.api().page();
    const third = (await t.records())[2];
    expect(third).toMatchObject({
      kind: "pageview",
      navigation: "route",
      previousVisitId: pageview.visitId,
    });
    for (const entry of t.sent) {
      expect(validateCollectBatchV1(entry.body, Date.now()).ok).toBe(true);
    }
  });

  it("getVisitId returns the visit that events attach to", async () => {
    const t = load([]);
    const api = t.api();
    expect(api.getVisitId()).toBeNull();
    api.page();
    const first = api.getVisitId();
    api.page();
    const second = api.getVisitId();
    expect(second).not.toBe(first);
    api.setMode("disabled");
    expect(api.getVisitId()).toBeNull();
    api.setMode("active");
    expect(api.getVisitId()).toBeNull();
    // Reading the ID reports nothing by itself.
    expect((await t.records()).map((record) => record.visitId)).toEqual([
      first,
      second,
    ]);
  });

  it("getVisitId withholds a pending visit until consent", () => {
    const options: Record<string, unknown> = { mode: "pending" };
    const t = load(["deferred"], { options });
    t.api().page();
    expect(t.api().getVisitId()).toBeNull();
    options.mode = "active";
    expect(t.api().getVisitId()).toMatch(/^[\da-f-]{36}$/);
    options.mode = "disabled";
    expect(t.api().getVisitId()).toBeNull();
  });

  it("keeps v6 track/trackOnce/global property semantics", async () => {
    const t = load([]);
    const api = t.api();
    api.setGlobalProperties({ app: "web", plan: "free" });
    api.track("  a  ", { plan: "pro" });
    api.trackOnce("once");
    api.trackOnce("once");
    api.track("");
    api.track("x".repeat(200));
    api.clearGlobalProperties();
    api.track("b");
    const records = await t.records();
    expect(records.map((record) => record.name)).toEqual([
      "a",
      "once",
      "x".repeat(200),
      "b",
    ]);
    expect(records[0].properties).toEqual({ app: "web", plan: "pro" });
    expect(records[3].properties).toEqual({});
    expect(validateCollectBatchV1(t.sent[2].body, Date.now()).ok).toBe(false);
    expect(validateCollectBatchV1(t.sent[3].body, Date.now()).ok).toBe(true);
  });

  it("snapshots event data at capture time", async () => {
    const t = load([]);
    const data = { n: 1 };
    t.api().track("e", data);
    data.n = 2;
    expect((await t.records())[0].properties).toEqual({ n: 1 });
  });

  it("drops events whose data cannot be serialized", async () => {
    const t = load([]);
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    t.api().track("bad", cyclic);
    expect(await t.records()).toEqual([]);
  });

  it("identify without a visit only changes future identity", async () => {
    const t = load([]);
    t.api().identify(" user-1 ", { name: "Ada" });
    t.api().track("e");
    const records = await t.records();
    expect(records).toHaveLength(1);
    expect(records[0].identity).toEqual({
      kind: "standalone",
      userId: "user-1",
    });
  });

  it("identify with a visit records a revisioned identify", async () => {
    const t = load([]);
    t.api().page();
    t.api().identify("user-1", { name: "Ada" });
    t.api().identify("user-2");
    const [, first, second] = await t.records();
    expect(first).toMatchObject({
      kind: "identify",
      revision: 1,
      userId: "user-1",
      userName: "Ada",
    });
    expect(second).toMatchObject({
      revision: 2,
      userId: "user-2",
      userName: "",
    });
  });

  it("reset preserves a valid leave when the wall clock moves backward", async () => {
    const t = load([]);
    t.api().page();
    vi.setSystemTime(Date.now() - 1000);
    t.api().reset();
    expect((await t.records()).map(({ kind }) => kind)).toEqual([
      "pageview",
      "leave",
      "pageview",
    ]);
    expect((await t.records())[1].durationMs).toBe(0);
  });

  it("reset ends the visit and starts a fresh one", async () => {
    const t = load([]);
    t.api().page();
    t.api().identify("u");
    vi.advanceTimersByTime(5000);
    t.api().reset();
    const records = await t.records();
    expect(records.map((record) => record.kind)).toEqual([
      "pageview",
      "identify",
      "leave",
      "pageview",
    ]);
    expect(records[2]).toMatchObject({ reason: "manual", durationMs: 5000 });
    // A reset unlinks identities: the new visit is not chained to the old one.
    expect(records[3].userId).toBeUndefined();
    expect(records[3].previousVisitId).toBeUndefined();
    expect(records[3].context.referrerUrl).toBe("");
  });

  it("refuses a second installation", () => {
    const t = load([]);
    expect(() => t.run()).toThrow("already installed");
    expect(() =>
      load([], {
        before: (win) => {
          (win as unknown as Record<string, unknown>)[
            "__insightflare_tracker_v6__"
          ] = {};
        },
      }),
    ).toThrow("already installed");
  });

  it("flush and debug exist as harmless no-ops without their features", async () => {
    const t = load([]);
    expect(t.api().flush()).toBeUndefined();
    t.api().debug();
    expect(await t.records()).toEqual([]);
  });
});

describe("privacy mode", () => {
  it("disabled collects nothing until activated", async () => {
    const t = load([], { options: { mode: "disabled" } });
    t.api().track("before");
    t.api().page();
    expect(await t.records()).toEqual([]);
    t.api().setMode("active");
    t.api().track("after");
    const records = await t.records();
    expect(records.map((record) => record.name)).toEqual(["after"]);
    expect(records[0].identity.kind).toBe("standalone");
  });

  it("pending without deferred reporting stops safely and keeps nothing", async () => {
    const t = load([], { options: { mode: "pending" } });
    expect(t.api().getMode()).toBe("pending");
    t.api().track("waiting");
    t.api().setMode("active");
    expect(await t.records()).toEqual([]);
  });

  it("Do Not Track locks the SDK to disabled", async () => {
    const t = load([], {
      doNotTrack: "1",
      config: { respectPrivacySignals: true },
    });
    t.api().setMode("active");
    t.api().track("e");
    expect(t.api().getMode()).toBe("disabled");
    expect(await t.records()).toEqual([]);
  });

  it("ignores Do Not Track when the site is configured to", async () => {
    const t = load([], {
      doNotTrack: "1",
      config: { respectPrivacySignals: false },
    });
    t.api().track("e");
    expect(await t.records()).toHaveLength(1);
  });

  // A request already handed to fetch cannot be recalled; revocation only
  // guarantees that nothing new (or retried) leaves the page afterwards.
  it("disabling stops all later delivery of earlier records", async () => {
    let finish!: (status: number) => void;
    const t = load([], {
      status: () => new Promise((resolve) => (finish = resolve)),
    });
    t.api().track("e");
    t.api().setMode("disabled");
    finish(401);
    await t.settle();
    t.api().track("ignored");
    expect(t.fetch).toHaveBeenCalledTimes(1);
  });

  it("fails closed on unknown modes", async () => {
    const t = load(["deferred"]);
    t.api().track("before");
    t.api().setMode("bogus");
    t.api().track("ignored");
    t.api().setMode("active");
    t.api().track("after");
    expect((await t.records()).map((record) => record.name)).toEqual([
      "before",
      "after",
    ]);
  });

  it("skips DNT and GPC reads while disabled and rechecks on live re-grant", async () => {
    let dntReads = 0;
    let gpcReads = 0;
    const options: Record<string, unknown> = { mode: "active" };
    const t = load(["click"], {
      options,
      before: (w) => {
        Object.defineProperty(w.navigator, "doNotTrack", {
          configurable: true,
          get: () => {
            dntReads++;
            return null;
          },
        });
        Object.defineProperty(w.navigator, "globalPrivacyControl", {
          configurable: true,
          get: () => {
            gpcReads++;
            return false;
          },
        });
      },
    });
    const button = t.doc.createElement("button");
    button.setAttribute("data-insightflare-event", "cta");
    t.doc.body.appendChild(button);

    t.api().setMode("disabled");
    dntReads = 0;
    gpcReads = 0;
    button.click();
    expect(t.api().track("ignored")).toBe(false);
    expect(t.api().getMode()).toBe("disabled");
    expect(dntReads).toBe(0);
    expect(gpcReads).toBe(0);

    options.mode = "disabled";
    button.click();
    expect(t.api().track("ignored-live")).toBe(false);
    expect(dntReads).toBe(0);
    expect(gpcReads).toBe(0);

    options.mode = "active";
    button.click();
    expect(dntReads).toBeGreaterThan(0);
    expect(gpcReads).toBeGreaterThan(0);
    expect((await t.records()).map((record) => record.name)).toEqual(["cta"]);
  });

  it("runs syncMode once per settle() when spa is enabled", async () => {
    let dntReads = 0;
    let gpcReads = 0;
    const t = load(["pageview", "spa"], {
      before: (w) => {
        Object.defineProperty(w.navigator, "doNotTrack", {
          configurable: true,
          get: () => {
            dntReads++;
            return null;
          },
        });
        Object.defineProperty(w.navigator, "globalPrivacyControl", {
          configurable: true,
          get: () => {
            gpcReads++;
            return false;
          },
        });
      },
    });

    // Empty event name executes input() -> settle() and returns before capture().
    dntReads = 0;
    gpcReads = 0;
    expect(t.api().track("")).toBe(false);
    expect(dntReads).toBe(1);
    expect(gpcReads).toBe(1);

    // Pending SPA route still commits before the next tracked event.
    t.win.history.pushState({}, "", "/next");
    expect(t.api().track("after-route")).toBe(true);
    const records = await t.records();
    const routeView = records.find(
      (record) =>
        record.kind === "pageview" && record.context.pathname === "/next",
    );
    const afterRoute = records.find((record) => record.name === "after-route");
    expect(routeView).toBeDefined();
    expect(afterRoute?.identity).toEqual({
      kind: "visit",
      visitId: routeView?.visitId,
    });
  });
});

describe("developer hooks", () => {
  it("beforeSend runs once and may edit the title, name and properties", async () => {
    const beforeSend = vi.fn((record: Record<string, any>) => ({
      // A rebuilt record is fine: key order does not matter.
      context: { ...record.context, title: "Edited" },
      properties: { extra: true },
      name: "renamed",
      identity: record.identity,
      kind: record.kind,
      occurredAt: record.occurredAt,
      recordId: record.recordId,
    }));
    const t = load([], { options: { beforeSend } });
    expect(t.api().track("e", { secret: 1 })).toBe(true);
    const [record] = await t.records();
    expect(beforeSend).toHaveBeenCalledTimes(1);
    expect(record).toMatchObject({
      kind: "event",
      name: "renamed",
      context: { title: "Edited" },
      identity: { kind: "standalone" },
    });
    expect(record.properties).toEqual({ extra: true });
  });

  it.each([
    ["recordId", "forged"],
    ["kind", "pageview"],
    ["occurredAt", 1],
    ["identity", { kind: "visit", visitId: "forged" }],
    ["bridge", "commerce"],
    ["name", "#404"],
    ["name", "@purchase"],
    ["name", ""],
    ["name", " padded"],
    ["name", "x".repeat(121)],
    ["name", 1],
    ["name", undefined],
  ])("drops the record when beforeSend sets %s to %j", async (key, value) => {
    const t = load([], {
      options: {
        beforeSend: (record: Record<string, any>) => ({
          ...record,
          [key]: value,
        }),
      },
    });
    expect(t.api().track("e")).toBe(false);
    expect(await t.records()).toEqual([]);
  });

  it("lets transformUrl remove query parameters, but never add or change them", async () => {
    const edits: Record<string, (url: URL) => void> = {
      remove: (url) => url.searchParams.delete("token"),
      hash: (url) => void (url.hash = ""),
      add: (url) => url.searchParams.append("token", "2"),
      change: (url) => url.searchParams.set("token", "2"),
      repeat: (url) => url.searchParams.append("q", "a b"),
    };
    const run = async (edit: string, config = {}) => {
      const t = load([], {
        url: "https://example.com/s?q=a%20b&token=1&q=c#part",
        config: { allowPageUrlHook: true, ...config },
        options: {
          transformUrl: (url: URL) => {
            edits[edit](url);
            return url;
          },
        },
      });
      t.api().page();
      return (await t.records()).map(({ context }) => [
        context.query,
        context.hash,
      ]);
    };
    expect(await run("remove")).toEqual([["?q=a+b&q=c", "#part"]]);
    expect(await run("hash")).toEqual([["?q=a%20b&token=1&q=c", ""]]);
    for (const edit of ["add", "change", "repeat"])
      expect(await run(edit), edit).toEqual([]);
    // The site setting is the upper limit: removed parts cannot come back.
    expect(await run("add", { query: false })).toEqual([["", "#part"]]);
  });

  it("runs beforeSend only for sites that allow it, and records nothing with one otherwise", async () => {
    const beforeSend = vi.fn((record: Record<string, any>) => record);
    const options: Record<string, unknown> = { beforeSend };
    const t = load(["pageview"], { config: { beforeSend: false }, options });
    expect(t.code).toContain("beforeSend"); // only the guard
    expect(t.code).not.toContain("Cc"); // the check of its edits is not there
    expect(t.code).not.toContain(TRACKER_FRAGMENTS.beforeSend);
    expect(t.api().track("a")).toBe(false);
    await vi.runAllTimersAsync();
    expect(beforeSend).not.toHaveBeenCalled();
    expect(t.fetch).not.toHaveBeenCalled();
    options.beforeSend = undefined;
    expect(t.api().track("b")).toBe(true);

    // Anything but false, a missing setting included, keeps the hook working.
    for (const allowed of [true, undefined]) {
      const own = load([], {
        config: { beforeSend: allowed },
        options: { beforeSend },
      });
      expect(own.api().track("a")).toBe(true);
    }
    expect(beforeSend).toHaveBeenCalledTimes(2);
  });

  it("beforeSend can drop records and fails closed on errors", async () => {
    const t = load([], {
      options: {
        beforeSend: (record: Record<string, any>) => {
          if (record.name === "drop") return null;
          if (record.name === "boom") throw new Error("x");
          return record;
        },
      },
    });
    t.api().track("drop");
    t.api().track("boom");
    t.api().track("keep");
    expect((await t.records()).map((record) => record.name)).toEqual(["keep"]);
  });

  it("beforeSend dropping a pageview means no visit exists", async () => {
    const t = load([], {
      options: {
        beforeSend: (record: Record<string, any>) =>
          record.kind === "pageview" ? false : record,
      },
    });
    t.api().page();
    t.api().track("e");
    const records = await t.records();
    expect(records).toHaveLength(1);
    expect(records[0].identity.kind).toBe("standalone");
  });

  it.each([
    ["null", () => null],
    ["false", () => false],
    ["undefined", () => undefined],
    [
      "unpermitted edit",
      (record: Record<string, any>) => ({
        ...record,
        context: { ...record.context, pathname: "/tampered" },
      }),
    ],
    [
      "thrown error",
      () => {
        throw new Error("veto");
      },
    ],
  ] as const)(
    "beforeSend vetoing an initial pageview (%s) still allows subsequent SPA route pageviews",
    async (_label, veto) => {
      for (const allowPageUrlHook of [false, true]) {
        const t = load(["pageview", "spa"], {
          url: "https://example.com/admin",
          config: { allowPageUrlHook },
          options: {
            beforeSend: (record: Record<string, any>) =>
              record.kind === "pageview" && record.context.pathname === "/admin"
                ? veto(record)
                : record,
          },
        });
        expect(t.api().getVisitId()).toBeNull();
        expect(await t.records()).toEqual([]);

        t.win.history.pushState({}, "", "/dashboard");
        vi.advanceTimersByTime(300);
        t.win.history.pushState({}, "", "/pricing");
        vi.advanceTimersByTime(300);

        const records = await t.records();
        expect(records.map((r) => [r.kind, r.context.pathname])).toEqual([
          ["pageview", "/dashboard"],
          ["pageview", "/pricing"],
        ]);
        expect(records[0].visitId).toMatch(/^[\da-f-]{36}$/);
        expect(records[1].visitId).toMatch(/^[\da-f-]{36}$/);
        expect(records[1].visitId).not.toBe(records[0].visitId);
        expect(records[0].previousVisitId).toBeUndefined();
        expect(records[1].previousVisitId).toBe(records[0].visitId);
        for (const entry of t.sent) {
          expect(validateCollectBatchV1(entry.body, Date.now()).ok).toBe(true);
        }
      }
    },
  );

  it("beforeSend vetoing a later SPA route clears S.visit_ so events emit standalone with the current pathname", async () => {
    const t = load(["pageview", "spa"], {
      url: "https://example.com/public",
      options: {
        beforeSend: (record: Record<string, any>) =>
          record.kind === "pageview" &&
          record.context.pathname === "/private/secret"
            ? null
            : record,
      },
    });
    const publicVisitId = t.api().getVisitId();
    expect(publicVisitId).toMatch(/^[\da-f-]{36}$/);

    t.win.history.pushState({}, "", "/private/secret");
    // track() immediately settles the pending SPA route before capturing.
    expect(t.api().track("secret_action")).toBe(true);
    expect(t.api().getVisitId()).toBeNull();

    t.win.history.pushState({}, "", "/after");
    vi.advanceTimersByTime(300);

    const records = await t.records();
    expect(records.map((r) => [r.kind, r.context.pathname])).toEqual([
      ["pageview", "/public"],
      ["event", "/private/secret"],
      ["pageview", "/after"],
    ]);
    expect(records[1]).toMatchObject({
      kind: "event",
      name: "secret_action",
      identity: { kind: "standalone" },
      context: { pathname: "/private/secret" },
    });
    expect(records[2].previousVisitId).toBeUndefined();
    for (const entry of t.sent) {
      expect(validateCollectBatchV1(entry.body, Date.now()).ok).toBe(true);
    }
  });

  it("revoking consent inside beforeSend keeps S.hadVisit_ false and blocks SPA routes until consent returns", async () => {
    let revokeOnce = true;
    const options: Record<string, unknown> = {
      mode: "active",
      beforeSend: (record: Record<string, any>) => {
        if (record.kind === "pageview" && revokeOnce) {
          revokeOnce = false;
          options.mode = "disabled";
          return null;
        }
        return record;
      },
    };
    const t = load(["pageview", "spa"], {
      url: "https://example.com/admin",
      options,
    });
    expect(t.api().getMode()).toBe("disabled");
    expect(await t.records()).toEqual([]);

    t.win.history.pushState({}, "", "/dashboard");
    vi.advanceTimersByTime(300);
    expect(await t.records()).toEqual([]);

    options.mode = "active";
    t.api().setMode("active");
    const records = await t.records();
    expect(
      records.map((r) => [r.kind, r.navigation, r.context.pathname]),
    ).toEqual([["pageview", "initial", "/dashboard"]]);
  });

  it("re-entrant api.page() inside beforeSend does not clear the active visit", async () => {
    let recurse = true;
    const t = load(["pageview", "spa"], {
      url: "https://example.com/public",
      options: {
        beforeSend: (record: Record<string, any>) => {
          if (record.kind === "event" && recurse) {
            recurse = false;
            t.api().page();
          }
          return record;
        },
      },
    });
    const visitId = t.api().getVisitId();
    expect(visitId).toMatch(/^[\da-f-]{36}$/);
    expect(t.api().track("first")).toBe(true);
    expect(t.api().getVisitId()).toBe(visitId);
    expect(t.api().track("second")).toBe(true);
    const records = await t.records();
    expect(records.map((r) => [r.kind, r.name ?? null])).toEqual([
      ["pageview", null],
      ["event", "first"],
      ["event", "second"],
    ]);
    expect(records[2].identity).toEqual({ kind: "visit", visitId });
  });

  it("passes a cleaned page URL copy to transformUrl once per accepted Visit", async () => {
    const hook = vi.fn((url: URL, ctx: Readonly<{ type: string }>) => {
      expect(Object.isFrozen(ctx)).toBe(true);
      expect(ctx).toEqual({ type: "page" });
      expect(url.href).toBe("https://example.com/account");
      url.pathname = "/account/:id";
      url.search = "?private=injected";
      url.hash = "#never";
      return url;
    });
    const t = load([], {
      url: "https://credentials:secret@example.com/account?secret=42#secret",
      config: { query: false, hash: false, allowPageUrlHook: true },
      options: { transformUrl: hook },
    });
    expect(t.api().page()).toBeUndefined();
    t.api().track("cta");
    const [page, event] = await t.records();
    expect(hook).toHaveBeenCalledTimes(1);
    expect(page.context).toMatchObject({
      pathname: "/account/:id",
      query: "",
      hash: "",
    });
    expect(event.context).toMatchObject({
      pathname: "/account/:id",
      query: "",
      hash: "",
    });
    expect(t.win.location.href).toContain("/account?secret=42#secret");
    expect(t.sent.map((x) => x.init?.referrerPolicy)).toEqual([
      "no-referrer",
      "no-referrer",
    ]);
  });

  it.each([
    null,
    undefined,
    1,
    "",
    "relative",
    "//evil.test/x",
    "javascript:alert(1)",
    "https://evil.test/x",
    "https://someuser@example.com/path",
    "/prefix\\evil",
    "/" + "x".repeat(2049),
    "/start?added=secret",
    "/start#new",
  ] as const)(
    "fails closed for unsafe transformUrl output %s",
    async (value) => {
      const hook = vi.fn(() => value);
      const before = vi.fn((r) => r);
      const t = load([], {
        config: { allowPageUrlHook: true },
        options: {
          transformUrl: hook,
          beforeSend: before,
        },
      });
      t.api().page();
      t.api().track("cta");
      expect(await t.records()).toEqual([]);
      expect(before).not.toHaveBeenCalled();
    },
  );

  it("drops stale visits on SPA exclusions and can later record a new accepted route without a fake previous visit", async () => {
    const hook = vi.fn((url: URL) =>
      url.pathname === "/excluded" ? null : "/bucket" + url.pathname,
    );
    const t = load(["pageview", "spa"], {
      config: { allowPageUrlHook: true },
      options: { transformUrl: hook },
    });
    t.win.history.pushState({}, "", "/excluded");
    t.api().track("should-not-be-on-start");
    t.win.history.pushState({}, "", "/allowed");
    t.api().track("allowed");
    const records = await t.records();
    expect(records.map((r) => [r.kind, r.context.pathname])).toEqual([
      ["pageview", "/bucket/start"],
      ["pageview", "/bucket/allowed"],
      ["event", "/bucket/allowed"],
    ]);
    expect(records[1].previousVisitId).toBeUndefined();
    expect(records[2].identity).toMatchObject({
      kind: "visit",
      visitId: records[1].visitId,
    });
    expect(t.win.location.pathname).toBe("/allowed");
  });

  it("operates synchronously under consent, and capture cannot re-enter from transformUrl", async () => {
    const options = {
      mode: "active",
      transformUrl: vi.fn(),
      beforeSend: vi.fn((r) => r),
    };
    const t = load([], { options, config: { allowPageUrlHook: true } });
    options.transformUrl.mockImplementationOnce(() => {
      t.api().track("reentrant");
      options.mode = "disabled";
      return "/approved";
    });
    t.api().page();
    expect(options.transformUrl).toHaveBeenCalledTimes(1);
    expect(options.beforeSend).not.toHaveBeenCalled();
    expect(await t.records()).toEqual([]);
  });

  it("does not disclose URL to a hook after a page options getter revoked consent", async () => {
    const hook = vi.fn(() => "/new");
    const options = {
      mode: "active",
      get transformUrl() {
        this.mode = "disabled";
        return hook;
      },
    };
    const t = load([], { options, config: { allowPageUrlHook: true } });
    t.api().page();
    expect(hook).not.toHaveBeenCalled();
    expect(await t.records()).toEqual([]);
  });

  it("uses the accepted rewritten internal referrer, never a raw previous Visit URL", async () => {
    const t = load(["pageview", "spa"], {
      config: { allowPageUrlHook: true },
      options: {
        transformUrl: (url: URL) =>
          "/b" + (url.pathname === "/start" ? "/alias" : url.pathname),
      },
    });
    t.win.history.pushState({}, "", "/next");
    t.api().track("settle");
    const [, next] = await t.records();
    expect(next.context.referrerUrl).toBe("https://example.com/b/alias");
  });

  it("without issued permission never calls the URL hook or sends the raw URL", async () => {
    const hook = vi.fn(() => "/allowed");
    const options: { transformUrl?: typeof hook } = { transformUrl: hook };
    const t = load([], {
      url: "https://example.com/protected?private=42",
      options,
    });
    t.api().page();
    t.api().track("drop");
    expect(await t.records()).toEqual([]);
    expect(hook).not.toHaveBeenCalled();
    delete options.transformUrl;
    t.api().page();
    expect((await t.records())[0].context.pathname).toBe("/protected");
  });

  it("hooks are read live from insightflareOptions", async () => {
    const options: Record<string, unknown> = {};
    const t = load([], { options });
    t.api().track("a");
    options.beforeSend = () => null;
    t.api().track("b");
    expect((await t.records()).map((record) => record.name)).toEqual(["a"]);
  });
});

describe("context limits", () => {
  it("clips context fields to the collector limits", async () => {
    const long = "/" + "p".repeat(3000);
    const t = load([], {
      url: `https://example.com${long}?${"q".repeat(3000)}`,
    });
    t.doc.title = "t".repeat(2000);
    t.api().track("e");
    const [{ body }] = t.sent;
    const [record] = body.records;
    expect(record.context.pathname).toHaveLength(2048);
    expect(record.context.query).toHaveLength(2048);
    expect(record.context.title).toHaveLength(1024);
    expect(validateCollectBatchV1(body, Date.now()).ok).toBe(true);
  });

  it("omits query and hash when the site does not track them", async () => {
    const t = load([], { config: { query: false, hash: false } });
    t.api().track("e");
    const [record] = await t.records();
    expect(record.context).toMatchObject({ query: "", hash: "" });
  });
});

describe("capture-time privacy", () => {
  it("does not send a fact revoked or regranted inside beforeSend", async () => {
    const calls: string[] = [];
    const t = load([], {
      options: {
        beforeSend: (record: { name: string }) => {
          calls.push(record.name);
          if (record.name == "old") {
            t.api().setMode("disabled");
            t.api().setMode("active");
          }
          return record;
        },
      },
    });
    expect(t.api().track("old")).toBe(false);
    expect(t.api().track("new")).toBe(true);
    expect(calls).toEqual(["old", "new"]);
    expect((await t.records()).map((record) => record.name)).toEqual(["new"]);
  });

  it("fails closed on event, global property and identify getters", async () => {
    const t = load([]);
    const poison = {
      get name(): string {
        throw new Error("read failed");
      },
    };
    t.api().setGlobalProperties({ kept: 1 });
    expect(() => t.api().setGlobalProperties(poison)).not.toThrow();
    expect(() => t.api().identify("id", poison)).not.toThrow();
    expect(t.api().track("drop", poison)).toBe(false);
    t.api().track("keep");
    const [record] = await t.records();
    expect(record.properties).toEqual({ kept: 1 });
    expect(record.identity.userId).toBeUndefined();
  });

  it.each([
    ["hostname", "fake.invalid"],
    ["pathname", "/rewritten"],
    ["query", "?secret=1"],
    ["hash", "#auth"],
    ["referrerUrl", "https://fake.invalid/"],
  ])("drops the record when beforeSend changes %s", async (key, value) => {
    const t = load([], {
      config: { query: false, hash: false },
      options: {
        beforeSend: (record: Record<string, any>) => {
          if (record.name === "edited") record.context[key] = value;
          else record.context.title = "Edited title";
          return record;
        },
      },
    });
    expect(t.api().track("edited")).toBe(false);
    expect(t.api().track("kept")).toBe(true);
    const records = await t.records();
    expect(records.map(({ name }) => name)).toEqual(["kept"]);
    expect(records[0].context).toMatchObject({
      hostname: "example.com",
      pathname: "/start",
      query: "",
      hash: "",
      title: "Edited title",
    });
  });

  it("respects live options mutation while explicit consent is authoritative until it changes", async () => {
    const options: Record<string, unknown> = { mode: "pending" };
    const t = load([], { options });
    t.api().track("pending");
    t.api().setMode("active");
    t.api().track("granted");
    options.mode = "disabled";
    t.api().track("revoked");
    expect((await t.records()).map((record) => record.name)).toEqual([
      "granted",
    ]);
  });

  it("does not consume trackOnce until local admission", async () => {
    const options: Record<string, unknown> = { beforeSend: () => null };
    const t = load([], { options });
    expect(t.api().trackOnce("e")).toBe(false);
    options.beforeSend = undefined;
    expect(t.api().trackOnce("e")).toBe(true);
    expect(t.api().trackOnce("e")).toBe(false);
    expect(await t.records()).toHaveLength(1);
  });
});

// Calls made from a getter run normally; the generation fence keeps the
// outer, now revoked event and its Visit link from being sent.
it("does not let a property getter complete an old event", async () => {
  const t = load([]);
  const data = {
    get open() {
      t.api().page();
      t.api().setMode("disabled");
      t.api().setMode("active");
      return "old";
    },
  };
  expect(t.api().track("old", data)).toBe(false);
  expect(t.api().track("fresh")).toBe(true);
  const records = await t.records();
  expect(records.map(({ kind, name }) => name ?? kind)).toEqual([
    "pageview",
    "fresh",
  ]);
  expect(records[1]).toMatchObject({
    kind: "event",
    name: "fresh",
    identity: { kind: "standalone" },
  });
});

describe("deferred consent with page URL rewriting", () => {
  it("rewrites and buffers deferred records in pending mode without pre-consent transmission, preserving timestamps on grant", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      vi.setSystemTime(new Date("2026-12-17T10:00:00Z"));
      const t0 = Date.now();
      const hook = vi.fn((url: URL) => `/redacted${url.pathname}`);
      const t = load(["pageview", "deferred"], {
        config: { allowPageUrlHook: true },
        options: { mode: "pending", transformUrl: hook },
      });

      vi.advanceTimersByTime(5_000);
      const t1 = Date.now();
      expect(t.api().track("before_grant")).toBe(true);
      expect(t.fetch).not.toHaveBeenCalled();
      expect(await t.records()).toEqual([]);

      vi.advanceTimersByTime(10_000);
      t.api().setMode("active");
      const records = await t.records();
      expect(records.map((r) => r.kind)).toEqual(["pageview", "event"]);
      expect(records[0]).toMatchObject({
        kind: "pageview",
        occurredAt: t0,
        startedAt: t0,
        context: { pathname: "/redacted/start" },
      });
      expect(records[1]).toMatchObject({
        kind: "event",
        name: "before_grant",
        occurredAt: t1,
        identity: { kind: "visit", visitId: records[0].visitId },
        context: { pathname: "/redacted/start" },
      });
      expect(
        t.sent.every((entry) => entry.init?.referrerPolicy === "no-referrer"),
      ).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("discards deferred rewritten records when consent is refused", async () => {
    const t = load(["pageview", "deferred"], {
      config: { allowPageUrlHook: true },
      options: {
        mode: "pending",
        transformUrl: (url: URL) => `/redacted${url.pathname}`,
      },
    });
    expect(t.api().track("dropped")).toBe(true);
    t.api().setMode("disabled");
    expect(t.fetch).not.toHaveBeenCalled();
    expect(await t.records()).toEqual([]);
  });

  it("clears visit state when transformUrl excludes a route in deferred pending mode", async () => {
    const t = load(["pageview", "spa", "deferred"], {
      config: { allowPageUrlHook: true },
      options: {
        mode: "pending",
        transformUrl: (url: URL) =>
          url.pathname === "/secret" ? null : `/public${url.pathname}`,
      },
    });

    t.win.history.pushState({}, "", "/secret");
    // Event on excluded route settles SPA; excluded route must clear S.visit_ so this event is not attached to /start.
    expect(t.api().track("on_secret")).toBe(false);
    t.win.history.pushState({}, "", "/after");
    expect(t.api().track("on_after")).toBe(true);
    expect(t.fetch).not.toHaveBeenCalled();

    t.api().setMode("active");
    const records = await t.records();
    expect(records.map((r) => [r.kind, r.context.pathname])).toEqual([
      ["pageview", "/public/start"],
      ["pageview", "/public/after"],
      ["event", "/public/after"],
    ]);
    expect(records[1].previousVisitId).toBeUndefined();
    expect(records[2].identity).toMatchObject({
      kind: "visit",
      visitId: records[1].visitId,
    });
  });

  it("keeps target URL hooks strictly active-only even when deferred mode is enabled", async () => {
    const hook = vi.fn((url: URL) => url.pathname);
    const t = load(["outbound", "deferred"], {
      config: {
        allowPageUrlHook: true,
        outboundUrlHookTargets: ["https://other.example/docs"],
      },
      options: { mode: "pending", transformUrl: hook },
    });
    t.doc.body.innerHTML = '<a href="https://other.example/docs">docs</a>';
    const anchor = t.doc.querySelector("a")!;
    anchor.addEventListener("click", (event) => event.preventDefault());
    (anchor as unknown as HTMLElement).click();
    expect(hook).not.toHaveBeenCalled();
    t.api().setMode("active");
    expect(await t.records()).toEqual([]);
  });
});

describe("safe submit endpoint resolution", () => {
  it("prefers document.currentScript.src over embedded runtime endpoint", async () => {
    const t = load([], {
      config: { endpoint: "https://fallback.test/submit" },
    });
    expect(t.api().track("primary")).toBe(true);
    await t.settle();
    expect(t.fetch).toHaveBeenCalledTimes(1);
    expect(t.fetch.mock.calls[0]?.[0]).toBe("https://collector.test/submit");
  });

  it("falls back to embedded runtime endpoint when document.currentScript is null, inline, or non-http(s)", async () => {
    for (const mode of ["null", "inline", "blob"] as const) {
      const t = load(["pageview"], {
        config: { endpoint: "https://collector.test/submit" },
        before: (win) => {
          if (mode === "null") {
            Object.defineProperty(win.document, "currentScript", {
              configurable: true,
              get: () => null,
            });
          } else {
            const script = win.document.createElement("script");
            script.src =
              mode === "inline" ? "" : "blob:https://example.com/1234";
            Object.defineProperty(win.document, "currentScript", {
              configurable: true,
              get: () => script,
            });
          }
        },
      });
      const records = await t.records();
      expect(records).toHaveLength(1);
      expect(t.fetch.mock.calls[0]?.[0]).toBe("https://collector.test/submit");
    }
  });

  it("no-ops safely without inferring page origin when neither currentScript nor embedded endpoint is valid", async () => {
    for (const badEndpoint of [
      undefined,
      "",
      "/submit",
      "javascript:alert(1)",
      "data:text/plain,hi",
    ]) {
      const t = load(["pageview", "queue"], {
        config: { endpoint: badEndpoint },
        before: (win) => {
          Object.defineProperty(win.document, "currentScript", {
            configurable: true,
            get: () => null,
          });
        },
      });
      expect(t.api().version).toBe("7");
      expect(t.api().track("noop")).toBe(true);
      t.api().flush();
      t.pagehide();
      await t.settle();
      expect(t.fetch).not.toHaveBeenCalled();
    }
  });
});
