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
      collectToken: "token_test",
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
    const t = load([], { doNotTrack: "1", config: { ignoreDnt: false } });
    t.api().setMode("active");
    t.api().track("e");
    expect(t.api().getMode()).toBe("disabled");
    expect(await t.records()).toEqual([]);
  });

  it("ignores Do Not Track when the site is configured to", async () => {
    const t = load([], { doNotTrack: "1" });
    t.api().track("e");
    expect(await t.records()).toHaveLength(1);
  });

  // A request already handed to fetch cannot be recalled; revocation only
  // guarantees that nothing new (or retried) leaves the page afterwards.
  it("disabling stops all later delivery of earlier records", async () => {
    let finish!: (status: number) => void;
    const t = load([], {
      config: { policy: "p" },
      status: () => new Promise((resolve) => (finish = resolve)),
      refresh: () => new Response(null, { status: 500 }),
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
});

describe("developer hooks", () => {
  it("beforeSend runs once and may only edit context and properties", async () => {
    const beforeSend = vi.fn((record: Record<string, any>) => {
      record.properties.extra = true;
      record.context.title = "Edited";
      record.recordId = "forged";
      record.kind = "pageview";
      record.identity = { kind: "visit", visitId: "forged" };
      return record;
    });
    const t = load([], { options: { beforeSend } });
    t.api().track("e");
    const [record] = await t.records();
    expect(beforeSend).toHaveBeenCalledTimes(1);
    expect(record).toMatchObject({
      kind: "event",
      properties: { extra: true },
      context: { title: "Edited" },
      identity: { kind: "standalone" },
    });
    expect(record.recordId).not.toBe("forged");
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

  it("passes a cleaned page URL copy and prioritizes transformUrl once per accepted Visit", async () => {
    const legacy = vi.fn(() => "/legacy");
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
      options: { transformUrl: hook, transformPathname: legacy },
    });
    expect(t.api().page()).toBeUndefined();
    t.api().track("cta");
    const [page, event] = await t.records();
    expect(hook).toHaveBeenCalledTimes(1);
    expect(legacy).not.toHaveBeenCalled();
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
      const legacy = vi.fn(() => "/fallback");
      const t = load([], {
        config: { allowPageUrlHook: true },
        options: {
          transformUrl: hook,
          transformPathname: legacy,
          beforeSend: before,
        },
      });
      t.api().page();
      t.api().track("cta");
      expect(await t.records()).toEqual([]);
      expect(before).not.toHaveBeenCalled();
      expect(legacy).not.toHaveBeenCalled();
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

  it("without issued permission never calls the URL hook or sends the raw URL while legacy remains usable", async () => {
    const hook = vi.fn(() => "/allowed");
    const legacy = vi.fn(() => "/legacy");
    const options: {
      transformUrl?: typeof hook;
      transformPathname: typeof legacy;
    } = { transformUrl: hook, transformPathname: legacy };
    const t = load([], {
      url: "https://example.com/protected?private=42",
      options,
    });
    t.api().page();
    t.api().track("drop");
    expect(await t.records()).toEqual([]);
    expect(hook).not.toHaveBeenCalled();
    expect(legacy).not.toHaveBeenCalled();
    delete options.transformUrl;
    t.api().page();
    expect((await t.records())[0].context.pathname).toBe("/legacy");
  });

  it("transformPathname rewrites paths and fails closed on bad output", async () => {
    const options: Record<string, unknown> = {
      transformPathname: (path: string) => path.replace(/\/\d+/g, "/:id"),
    };
    const t = load([], { url: "https://example.com/users/42", options });
    t.api().track("a");
    options.transformPathname = () => "no-slash";
    t.api().track("b");
    options.transformPathname = () => {
      throw new Error("x");
    };
    t.api().track("c");
    const records = await t.records();
    expect(records).toHaveLength(1);
    expect(records[0].context.pathname).toBe("/users/:id");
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

  it("does not turn protected context or URL exclusions into hook inputs", async () => {
    const t = load([], {
      config: { query: false, hash: false },
      options: {
        beforeSend: (record: Record<string, any>) => {
          record.context.hostname = "fake.invalid";
          record.context.query = "?secret=1";
          record.context.hash = "#auth";
          return record;
        },
      },
    });
    t.api().track("e");
    expect((await t.records())[0].context).toMatchObject({
      hostname: "example.com",
      query: "",
      hash: "",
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
