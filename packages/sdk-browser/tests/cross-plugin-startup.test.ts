import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { validateCollectBatchV1 } from "@insightflare/sdk-core/collect-batch-v1";
import type { TrackerFeature } from "@insightflare/sdk-config/plugins";
import { DEFAULT_SITE_SEARCH } from "@insightflare/sdk-config/site-search";
import { checkLegacyPageCycles, load } from "./harness";

const DIRECT_COMBINED: TrackerFeature[] = [
  "hints",
  "pageview",
  "spa",
  "lifecycle",
  "vitals",
];

const QUEUE_COMBINED: TrackerFeature[] = [...DIRECT_COMBINED, "queue"];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  vi.setSystemTime(new Date("2026-12-24T12:00:00Z"));
});

afterEach(() => {
  vi.useRealTimers();
});

// Run the other half in assembly.test.ts to bound each worker's V8 session.
it("installs, exposes the API and survives a full page cycle (odd masks)", async () => {
  await checkLegacyPageCycles(1);
}, 120_000);

async function allValid(t: ReturnType<typeof load>) {
  await t.settle();
  for (const entry of t.sent) {
    const result = validateCollectBatchV1(entry.body, Date.now());
    expect(result, JSON.stringify(entry.body)).toMatchObject({ ok: true });
  }
}

function withDelayedHints() {
  let resolveHints!: (value: Record<string, unknown>) => void;
  const before = (win: ReturnType<typeof load>["win"]) => {
    Object.defineProperty(win.navigator, "userAgentData", {
      configurable: true,
      value: {
        mobile: false,
        platform: "macOS",
        getHighEntropyValues: () =>
          new Promise((resolve) => {
            resolveHints = resolve;
          }),
      },
    });
  };
  return { before, resolve: (v: Record<string, unknown>) => resolveHints(v) };
}

describe("combined cross-plugin startup, SPA, pagehide, and consent behavior", () => {
  it.each([
    [100, null],
    [150, 120.5],
  ])(
    "uses the first hide at %i ms to validate TTFB when hints delay the Visit until pagehide",
    async (hiddenAt, ttfb) => {
      let now = 90;
      const t = load(DIRECT_COMBINED, {
        before: withDelayedHints().before,
        monotonicNow: () => now,
      });
      now = hiddenAt;
      t.hide();
      expect(await t.records()).toEqual([]);

      now = 180;
      t.pagehide();
      const [pageview, performance, leave] = await t.records();
      expect(pageview).toMatchObject({
        kind: "pageview",
        navigation: "initial",
      });
      expect(performance).toMatchObject({
        kind: "performance",
        visitId: pageview.visitId,
        metrics: { ttfb },
      });
      expect(leave).toMatchObject({ kind: "leave", visitId: pageview.visitId });
      await allValid(t);
    },
  );

  it.each([
    ["Direct", DIRECT_COMBINED],
    ["Queue", QUEUE_COMBINED],
  ] as const)(
    "%s: preserves delayed SPA route past 300ms timer when Vitals is installed and attaches Vitals to initial visit",
    async (_mode, features) => {
      const hints = withDelayedHints();
      const t = load(features, { before: hints.before });

      // Navigate to /dashboard while initial visit is still waiting on hints.
      vi.advanceTimersByTime(20);
      t.win.history.pushState({}, "", "/dashboard");

      // Wall-clock advances past the 300ms SPA settle window before hints resolve.
      vi.setSystemTime(Date.now() + 400);
      hints.resolve({
        mobile: false,
        platform: "macOS",
        platformVersion: "15.0",
      });
      await t.settle();

      // Emit a web vital measurement (FCP) and unload to flush vitals & queue.
      t.observers
        .find((entry) => entry.type === "paint")
        ?.emit([{ name: "first-contentful-paint", startTime: 180 }]);
      t.pagehide();
      await t.settle();

      const records = await t.records();
      const pageviews = records.filter((r) => r.kind === "pageview");
      const leaves = records.filter((r) => r.kind === "leave");
      const perf = records.filter((r) => r.kind === "performance");

      expect(pageviews).toHaveLength(2);
      expect(pageviews[0]).toMatchObject({
        navigation: "initial",
        context: {
          pathname: "/start",
          uaClientHints: { platform: "macOS", platformVersion: "15.0" },
        },
      });
      expect(pageviews[1]).toMatchObject({
        navigation: "route",
        previousVisitId: pageviews[0].visitId,
        context: {
          pathname: "/dashboard",
          referrerUrl: "https://example.com/start?x=1#top",
        },
      });
      expect(leaves).toHaveLength(1);
      expect(leaves[0]).toMatchObject({
        reason: "pagehide",
        visitId: pageviews[1].visitId,
      });
      expect(perf).toHaveLength(1);
      expect(perf[0]).toMatchObject({
        visitId: pageviews[0].visitId,
        metrics: { ttfb: 120.5, fcp: 180 },
      });
      await allValid(t);
    },
  );

  it.each([
    ["Direct", DIRECT_COMBINED],
    ["Queue", QUEUE_COMBINED],
  ] as const)(
    "%s: A awaiting hints -> B navigation -> immediate pagehide emits A, B, leave(B), perf(A) in order with keepalive",
    async (_mode, features) => {
      const hints = withDelayedHints();
      const t = load(features, { before: hints.before });

      vi.advanceTimersByTime(30);
      t.win.history.pushState({}, "", "/checkout");
      vi.advanceTimersByTime(20);
      // Immediate pagehide at 50ms: before 200ms hints timeout and before 300ms SPA timer.
      t.pagehide();
      await t.settle();

      expect(t.sent.length).toBeGreaterThan(0);
      expect(t.sent.every((entry) => entry.init?.keepalive === true)).toBe(
        true,
      );

      const records = await t.records();
      expect(records.map((r) => r.kind)).toEqual([
        "pageview",
        "pageview",
        "leave",
        "performance",
      ]);
      expect(records[0]).toMatchObject({
        kind: "pageview",
        navigation: "initial",
        context: { pathname: "/start" },
      });
      expect(records[1]).toMatchObject({
        kind: "pageview",
        navigation: "route",
        previousVisitId: records[0].visitId,
        context: {
          pathname: "/checkout",
          referrerUrl: "https://example.com/start?x=1#top",
        },
      });
      expect(records[2]).toMatchObject({
        kind: "leave",
        reason: "pagehide",
        visitId: records[1].visitId,
        durationMs: 20,
      });
      expect(records[3]).toMatchObject({
        kind: "performance",
        visitId: records[0].visitId,
      });

      // Late hints resolution and timers must not duplicate any records.
      hints.resolve({
        mobile: false,
        platform: "macOS",
        platformVersion: "15.0",
      });
      vi.advanceTimersByTime(500);
      await t.settle();
      expect(await t.records()).toHaveLength(4);
      await allValid(t);
    },
  );

  it.each([
    ["Direct", DIRECT_COMBINED],
    ["Queue", QUEUE_COMBINED],
  ] as const)(
    "%s: before DOMContentLoaded -> B navigation -> immediate pagehide emits A, B, leave(B) with keepalive and no later duplicates",
    async (_mode, features) => {
      const hints = withDelayedHints();
      const t = load(features, {
        readyState: "loading",
        before: hints.before,
      });

      vi.advanceTimersByTime(15);
      t.win.history.pushState({}, "", "/pricing");
      vi.advanceTimersByTime(25);
      t.pagehide();
      await t.settle();

      expect(t.sent.length).toBeGreaterThan(0);
      expect(t.sent.every((entry) => entry.init?.keepalive === true)).toBe(
        true,
      );

      const records = await t.records();
      expect(records.map((r) => r.kind)).toEqual([
        "pageview",
        "pageview",
        "leave",
        "performance",
      ]);
      expect(records[0]).toMatchObject({
        navigation: "initial",
        context: { pathname: "/start" },
      });
      expect(records[1]).toMatchObject({
        navigation: "route",
        previousVisitId: records[0].visitId,
        context: { pathname: "/pricing" },
      });
      expect(records[2]).toMatchObject({
        kind: "leave",
        reason: "pagehide",
        visitId: records[1].visitId,
        durationMs: 25,
      });

      // Late DOMContentLoaded and hints resolution must not emit duplicates.
      t.domReady();
      hints.resolve({
        mobile: false,
        platform: "macOS",
        platformVersion: "15.0",
      });
      vi.advanceTimersByTime(500);
      await t.settle();
      expect(await t.records()).toHaveLength(4);
      await allValid(t);
    },
  );

  it("before DOMContentLoaded normal flow: preserves initial URL, reads parsed title, waits for hints, then settles SPA route", async () => {
    const hints = withDelayedHints();
    const t = load(DIRECT_COMBINED, {
      readyState: "loading",
      before: hints.before,
    });

    vi.advanceTimersByTime(20);
    t.win.history.pushState({}, "", "/app");
    t.doc.title = "Parsed Title";
    t.domReady();
    await t.settle();
    // Still waiting on high-entropy hints.
    expect(await t.records()).toEqual([]);

    vi.advanceTimersByTime(50);
    hints.resolve({
      mobile: false,
      platform: "macOS",
      platformVersion: "15.0",
    });
    await t.settle();
    vi.advanceTimersByTime(300);
    await t.settle();

    const pageviews = (await t.records()).filter((r) => r.kind === "pageview");
    expect(pageviews).toHaveLength(2);
    expect(pageviews[0]).toMatchObject({
      navigation: "initial",
      context: {
        pathname: "/start",
        title: "Parsed Title",
        uaClientHints: { platformVersion: "15.0" },
      },
    });
    expect(pageviews[1]).toMatchObject({
      navigation: "route",
      previousVisitId: pageviews[0].visitId,
      context: { pathname: "/app" },
    });
    await allValid(t);
  });

  it("handles excluded initial route with eligible pending SPA route on immediate pagehide", async () => {
    const hints = withDelayedHints();
    const t = load(QUEUE_COMBINED, {
      config: { allowPageUrlHook: true },
      options: {
        transformUrl: (url: URL) =>
          url.pathname === "/start" ? null : url.pathname,
      },
      before: hints.before,
    });

    vi.advanceTimersByTime(25);
    t.win.history.pushState({}, "", "/public");
    vi.advanceTimersByTime(15);
    t.pagehide();
    await t.settle();

    expect(t.sent).toHaveLength(1);
    expect(t.sent[0].init?.keepalive).toBe(true);
    const records = await t.records();
    expect(records.map((r) => r.kind)).toEqual([
      "pageview",
      "performance",
      "leave",
    ]);
    expect(records[0]).toMatchObject({
      navigation: "route",
      context: { pathname: "/public" },
    });
    expect(records[1]).toMatchObject({
      kind: "performance",
      visitId: records[0].visitId,
    });
    expect(records[2]).toMatchObject({
      reason: "pagehide",
      visitId: records[0].visitId,
      durationMs: 15,
    });
    await allValid(t);
  });

  it.each([
    ["Direct", DIRECT_COMBINED],
    ["Queue", QUEUE_COMBINED],
  ] as const)(
    "%s: excluded A at startup -> B at 20ms -> SPA timer at 320ms -> DCL at 500ms sends B normally without extra event or pagehide (with Hints/SPA/Vitals)",
    async (mode, features) => {
      const hints = withDelayedHints();
      const t = load(features, {
        readyState: "loading",
        config: { allowPageUrlHook: true },
        options: {
          transformUrl: (url: URL) =>
            url.pathname === "/start" ? null : url.pathname,
        },
        before: hints.before,
      });

      // Navigate to eligible B at 20ms while document is still loading.
      vi.advanceTimersByTime(20);
      t.win.history.pushState({}, "", "/public");

      // High-entropy UA Client Hints resolve at 100ms (within the 200ms cap)
      // while document is still loading.
      vi.advanceTimersByTime(80);
      hints.resolve({
        mobile: false,
        platform: "macOS",
        platformVersion: "15.0",
      });
      await t.settle();
      expect(t.sent).toEqual([]);

      // SPA 300ms debounce timer fires at 320ms while initial pageview is still pending.
      vi.advanceTimersByTime(220);
      await t.settle();
      expect(t.sent).toEqual([]);

      // DOMContentLoaded arrives at 500ms (after the 300ms SPA debounce window);
      // initial A is excluded, so B must settle automatically with no extra event
      // and no pagehide.
      vi.advanceTimersByTime(180);
      t.domReady();
      await t.settle();

      if (mode === "Queue") {
        // Queue flushes on its normal wait timer without needing pagehide.
        vi.advanceTimersByTime(1000);
        await t.settle();
      }

      // Advance to 2s total to confirm no duplicate sends occur.
      vi.advanceTimersByTime(500);
      await t.settle();

      expect(t.sent).toHaveLength(1);
      expect(t.sent[0].init?.keepalive).toBe(mode === "Direct");
      const records = await t.records();
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        kind: "pageview",
        navigation: "route",
        context: {
          pathname: "/public",
          uaClientHints: { platform: "macOS", platformVersion: "15.0" },
        },
      });
      expect(records[0]).not.toHaveProperty("previousVisitId");

      // Confirm Vitals attached to B (the first collected visit).
      t.observers
        .find((entry) => entry.type === "paint")
        ?.emit([{ name: "first-contentful-paint", startTime: 210 }]);
      t.hide();
      await t.settle();
      const perf = (await t.records()).filter((r) => r.kind === "performance");
      expect(perf).toHaveLength(1);
      expect(perf[0]).toMatchObject({
        visitId: records[0].visitId,
        metrics: { ttfb: 120.5, fcp: 210 },
      });
      await allValid(t);
    },
  );

  it("excluded A at startup with DCL before 300ms debounce rearms remaining delay instead of prematurely committing B", async () => {
    const t = load(["pageview", "spa", "lifecycle", "vitals"], {
      readyState: "loading",
      config: { allowPageUrlHook: true },
      options: {
        transformUrl: (url: URL) =>
          url.pathname === "/start" ? null : url.pathname,
      },
    });

    vi.advanceTimersByTime(20);
    t.win.history.pushState({}, "", "/intermediate");

    // DCL arrives at 100ms (220ms remaining in the 300ms SPA debounce window).
    vi.advanceTimersByTime(80);
    t.domReady();
    await t.settle();
    expect(t.sent).toEqual([]);

    // Navigating to /final at 180ms debounces /intermediate away.
    vi.advanceTimersByTime(80);
    t.win.history.pushState({}, "", "/final");
    vi.advanceTimersByTime(300);
    await t.settle();

    expect(t.sent).toHaveLength(1);
    expect(t.sent[0].init?.keepalive).toBe(true);
    const records = await t.records();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      kind: "pageview",
      navigation: "route",
      context: { pathname: "/final" },
    });
    await allValid(t);
  });

  it("privacy/consent: revoking before DOMContentLoaded or refusing deferred consent emits zero records on pagehide", async () => {
    const hints = withDelayedHints();
    const revoked = load([...QUEUE_COMBINED, "deferred"], {
      readyState: "loading",
      before: hints.before,
    });
    revoked.win.history.pushState({}, "", "/secret");
    revoked.api().setMode("disabled");
    revoked.pagehide();
    revoked.domReady();
    hints.resolve({ mobile: false, platform: "macOS" });
    vi.advanceTimersByTime(500);
    await revoked.settle();
    expect(revoked.sent).toEqual([]);

    // Deferred pending mode: buffers rewritten routes without transmitting,
    // drops everything if refused, or replays in order when granted.
    const deferredRefused = load([...QUEUE_COMBINED, "deferred"], {
      readyState: "loading",
      config: { allowPageUrlHook: true },
      options: {
        mode: "pending",
        transformUrl: (url: URL) =>
          url.pathname.replace(/\/users\/\d+/, "/users/:id"),
      },
    });
    deferredRefused.win.history.pushState({}, "", "/users/42");
    deferredRefused.pagehide();
    await deferredRefused.settle();
    expect(deferredRefused.sent).toEqual([]);
    deferredRefused.api().setMode("disabled");
    await deferredRefused.settle();
    expect(deferredRefused.sent).toEqual([]);

    const deferredGranted = load([...QUEUE_COMBINED, "deferred"], {
      readyState: "loading",
      config: { allowPageUrlHook: true },
      options: {
        mode: "pending",
        transformUrl: (url: URL) =>
          url.pathname.replace(/\/users\/\d+/, "/users/:id"),
      },
    });
    deferredGranted.win.history.pushState({}, "", "/users/99");
    deferredGranted.domReady();
    vi.advanceTimersByTime(350);
    await deferredGranted.settle();
    // Still pending consent: zero network requests.
    expect(deferredGranted.sent).toEqual([]);

    deferredGranted.api().setMode("active");
    deferredGranted.api().flush();
    await deferredGranted.settle();
    const records = await deferredGranted.records();
    const pageviews = records.filter((r) => r.kind === "pageview");
    expect(pageviews.map((r) => r.context.pathname)).toEqual([
      "/start",
      "/users/:id",
    ]);
    await allValid(deferredGranted);
  });

  it.each([
    ["Direct", [...DIRECT_COMBINED, "siteSearch"] as TrackerFeature[]],
    ["Queue", [...QUEUE_COMBINED, "siteSearch"] as TrackerFeature[]],
  ] as const)(
    "%s: Hints+SPA+Vitals+SiteSearch with A ?q=alpha -> B ?q=beta at 20ms before DCL >320ms links both terms to their own Visit in order",
    async (_mode, features) => {
      const hints = withDelayedHints();
      const t = load(features, {
        url: "https://example.com/search?q=alpha",
        readyState: "loading",
        before: hints.before,
        config: {
          siteSearch: { ...DEFAULT_SITE_SEARCH, recordQuery: true },
        },
      });

      // Navigate to B ?q=beta at 20ms while document is still loading.
      vi.advanceTimersByTime(20);
      t.win.history.pushState({}, "", "/search?q=beta");

      // High-entropy hints resolve at 50ms (within the 200ms wait window).
      vi.advanceTimersByTime(30);
      hints.resolve({
        mobile: false,
        platform: "macOS",
        platformVersion: "15.0",
      });
      await t.settle();

      // SPA 300ms timer fires at 320ms while initial visit A has not opened yet.
      vi.advanceTimersByTime(270);
      await t.settle();
      expect(t.sent).toEqual([]);

      // DOMContentLoaded arrives at 500ms (>320ms).
      vi.advanceTimersByTime(180);
      t.domReady();
      await t.settle();

      // Emit FCP vital and advance past SiteSearch's 3000ms hold window + queue flush.
      t.observers
        .find((entry) => entry.type === "paint")
        ?.emit([{ name: "first-contentful-paint", startTime: 210 }]);
      vi.advanceTimersByTime(3100);
      await t.settle();
      vi.advanceTimersByTime(1100);
      await t.settle();
      t.pagehide();
      await t.settle();

      const records = await t.records();
      const pageviews = records.filter((r) => r.kind === "pageview");
      const searches = records.filter(
        (r) => r.kind === "event" && r.name === "#site_search",
      );
      const perf = records.filter((r) => r.kind === "performance");
      const leaves = records.filter((r) => r.kind === "leave");

      expect(pageviews).toHaveLength(2);
      expect(pageviews[0]).toMatchObject({
        navigation: "initial",
        context: {
          pathname: "/search",
          query: "?q=alpha",
          uaClientHints: { platform: "macOS", platformVersion: "15.0" },
        },
      });
      expect(pageviews[1]).toMatchObject({
        navigation: "route",
        previousVisitId: pageviews[0].visitId,
        context: {
          pathname: "/search",
          query: "?q=beta",
        },
      });

      expect(searches).toHaveLength(2);
      expect(searches[0]).toMatchObject({
        name: "#site_search",
        identity: { kind: "visit", visitId: pageviews[0].visitId },
        properties: { query: "alpha", method: "url" },
      });
      expect(searches[1]).toMatchObject({
        name: "#site_search",
        identity: { kind: "visit", visitId: pageviews[1].visitId },
        properties: { query: "beta", method: "url" },
      });

      expect(perf).toHaveLength(1);
      expect(perf[0]).toMatchObject({
        visitId: pageviews[0].visitId,
        metrics: { ttfb: 120.5, fcp: 210 },
      });
      expect(leaves).toHaveLength(1);
      expect(leaves[0]).toMatchObject({
        reason: "pagehide",
        visitId: pageviews[1].visitId,
      });
      await allValid(t);
    },
  );

  it.each([
    ["Direct", [...DIRECT_COMBINED, "siteSearch"] as TrackerFeature[]],
    ["Queue", [...QUEUE_COMBINED, "siteSearch"] as TrackerFeature[]],
  ] as const)(
    "%s: Hints+SPA+Vitals+SiteSearch immediate pagehide preserves keepalive and links both terms to their own Visit in order",
    async (_mode, features) => {
      const hints = withDelayedHints();
      const t = load(features, {
        url: "https://example.com/search?q=alpha",
        readyState: "loading",
        before: hints.before,
        config: {
          siteSearch: { ...DEFAULT_SITE_SEARCH, recordQuery: true },
        },
      });

      vi.advanceTimersByTime(20);
      t.win.history.pushState({}, "", "/search?q=beta");
      vi.advanceTimersByTime(20);
      t.pagehide();
      await t.settle();

      expect(t.sent.length).toBeGreaterThan(0);
      expect(t.sent.every((entry) => entry.init?.keepalive === true)).toBe(
        true,
      );

      const records = await t.records();
      const pageviews = records.filter((r) => r.kind === "pageview");
      const searches = records.filter(
        (r) => r.kind === "event" && r.name === "#site_search",
      );
      const leaves = records.filter((r) => r.kind === "leave");
      const perf = records.filter((r) => r.kind === "performance");

      expect(pageviews).toHaveLength(2);
      expect(pageviews[0]).toMatchObject({
        navigation: "initial",
        context: { pathname: "/search", query: "?q=alpha" },
      });
      expect(pageviews[1]).toMatchObject({
        navigation: "route",
        previousVisitId: pageviews[0].visitId,
        context: { pathname: "/search", query: "?q=beta" },
      });
      expect(searches).toHaveLength(2);
      expect(searches[0]).toMatchObject({
        name: "#site_search",
        identity: { kind: "visit", visitId: pageviews[0].visitId },
        properties: { query: "alpha", method: "url" },
      });
      expect(searches[1]).toMatchObject({
        name: "#site_search",
        identity: { kind: "visit", visitId: pageviews[1].visitId },
        properties: { query: "beta", method: "url" },
      });
      expect(leaves).toHaveLength(1);
      expect(leaves[0]).toMatchObject({
        reason: "pagehide",
        visitId: pageviews[1].visitId,
      });
      expect(perf).toHaveLength(1);
      expect(perf[0]).toMatchObject({
        visitId: pageviews[0].visitId,
      });
      await allValid(t);
    },
  );

  it.each([
    ["Direct", [...DIRECT_COMBINED, "siteSearch"] as TrackerFeature[]],
    ["Queue", [...QUEUE_COMBINED, "siteSearch"] as TrackerFeature[]],
  ] as const)(
    "%s: reportSiteSearch('gamma') before DCL + pushState B?q=beta + DCL emits gamma->A, alpha->A, beta->B without reentrancy",
    async (_mode, features) => {
      const hints = withDelayedHints();
      const t = load(features, {
        url: "https://example.com/a?q=alpha",
        readyState: "loading",
        before: hints.before,
        config: {
          siteSearch: { ...DEFAULT_SITE_SEARCH, recordQuery: true },
        },
      });

      vi.advanceTimersByTime(10);
      expect(t.api().reportSiteSearch?.({ query: "gamma" })).toBe(true);

      vi.advanceTimersByTime(10);
      t.win.history.pushState({}, "", "/b?q=beta");

      // Advance past the 300 ms SPA debounce before DCL arrives.
      vi.advanceTimersByTime(480);
      t.domReady();
      hints.resolve({
        mobile: false,
        platform: "macOS",
        platformVersion: "15.0",
      });
      await t.settle();

      // Advance past SiteSearch's 3000 ms hold window + queue flush to emit beta->B.
      vi.advanceTimersByTime(3500);
      await t.settle();
      vi.advanceTimersByTime(1100);
      await t.settle();

      const records = await t.records();
      const pageviews = records.filter((r) => r.kind === "pageview");
      const searches = records.filter(
        (r) => r.kind === "event" && r.name === "#site_search",
      );

      expect(pageviews).toHaveLength(2);
      expect(pageviews[0]).toMatchObject({
        navigation: "initial",
        context: { pathname: "/a", query: "?q=alpha" },
      });
      expect(pageviews[1]).toMatchObject({
        navigation: "route",
        previousVisitId: pageviews[0].visitId,
        context: { pathname: "/b", query: "?q=beta" },
      });

      expect(searches).toHaveLength(3);
      expect(searches[0]).toMatchObject({
        name: "#site_search",
        identity: { kind: "visit", visitId: pageviews[0].visitId },
        properties: { query: "gamma", method: "app" },
      });
      expect(searches[1]).toMatchObject({
        name: "#site_search",
        identity: { kind: "visit", visitId: pageviews[0].visitId },
        properties: { query: "alpha", method: "url" },
      });
      expect(searches[2]).toMatchObject({
        name: "#site_search",
        identity: { kind: "visit", visitId: pageviews[1].visitId },
        properties: { query: "beta", method: "url" },
      });
      await allValid(t);
    },
  );

  it.each([
    [
      "Direct",
      [...DIRECT_COMBINED, "deferred", "siteSearch"] as TrackerFeature[],
    ],
    [
      "Queue",
      [...QUEUE_COMBINED, "deferred", "siteSearch"] as TrackerFeature[],
    ],
  ] as const)(
    "%s: deferred mode buffers gamma->A, alpha->A, beta->B across DCL with zero pre-consent sends, then delivers cleanly on grant + pagehide",
    async (_mode, features) => {
      const hints = withDelayedHints();
      const t = load(features, {
        url: "https://example.com/a?q=alpha",
        readyState: "loading",
        before: hints.before,
        options: { mode: "pending" },
        config: {
          siteSearch: { ...DEFAULT_SITE_SEARCH, recordQuery: true },
        },
      });

      vi.advanceTimersByTime(10);
      expect(t.api().reportSiteSearch?.({ query: "gamma" })).toBe(true);

      vi.advanceTimersByTime(10);
      t.win.history.pushState({}, "", "/b?q=beta");

      vi.advanceTimersByTime(480);
      t.domReady();
      await t.settle();

      // Still pending: zero network requests must leave the page.
      expect(t.sent).toHaveLength(0);

      // Authorize deferred records, then immediately unload on pagehide.
      t.api().setMode("active");
      hints.resolve({
        mobile: false,
        platform: "macOS",
        platformVersion: "15.0",
      });
      const beforeHideCount = t.sent.length;
      t.pagehide();
      await t.settle();

      const hideRequests = t.sent.slice(beforeHideCount);
      expect(hideRequests.length).toBeGreaterThan(0);
      expect(
        hideRequests.every((entry) => entry.init?.keepalive === true),
      ).toBe(true);

      const records = await t.records();
      const pageviews = records.filter((r) => r.kind === "pageview");
      const searches = records.filter(
        (r) => r.kind === "event" && r.name === "#site_search",
      );
      const leaves = records.filter((r) => r.kind === "leave");

      expect(pageviews).toHaveLength(2);
      expect(pageviews[0]).toMatchObject({
        navigation: "initial",
        context: { pathname: "/a", query: "?q=alpha" },
      });
      expect(pageviews[1]).toMatchObject({
        navigation: "route",
        previousVisitId: pageviews[0].visitId,
        context: { pathname: "/b", query: "?q=beta" },
      });
      expect(searches).toHaveLength(3);
      expect(searches[0]).toMatchObject({
        name: "#site_search",
        identity: { kind: "visit", visitId: pageviews[0].visitId },
        properties: { query: "gamma", method: "app" },
      });
      expect(searches[1]).toMatchObject({
        name: "#site_search",
        identity: { kind: "visit", visitId: pageviews[0].visitId },
        properties: { query: "alpha", method: "url" },
      });
      expect(searches[2]).toMatchObject({
        name: "#site_search",
        identity: { kind: "visit", visitId: pageviews[1].visitId },
        properties: { query: "beta", method: "url" },
      });
      expect(leaves).toHaveLength(1);
      expect(leaves[0]).toMatchObject({
        reason: "pagehide",
        visitId: pageviews[1].visitId,
      });
      await allValid(t);
    },
  );

  it.each([
    ["Direct", [...DIRECT_COMBINED, "pwa"] as TrackerFeature[]],
    ["Queue", [...QUEUE_COMBINED, "pwa"] as TrackerFeature[]],
  ] as const)(
    "%s: Hints+SPA+Vitals+PWA before DOMContentLoaded -> B navigation -> immediate pagehide attaches #pwa_launch to initial visit A with keepalive",
    async (_mode, features) => {
      const hints = withDelayedHints();
      const t = load(features, {
        readyState: "loading",
        before(win) {
          Object.defineProperty(win.navigator, "standalone", { value: true });
          hints.before(win);
        },
      });

      expect(t.sent).toEqual([]);

      vi.advanceTimersByTime(15);
      t.win.history.pushState({}, "", "/pricing");
      vi.advanceTimersByTime(25);
      t.pagehide();
      await t.settle();

      expect(t.sent.length).toBeGreaterThan(0);
      expect(t.sent.every((entry) => entry.init?.keepalive === true)).toBe(
        true,
      );

      const records = await t.records();
      const pageviews = records.filter((r) => r.kind === "pageview");
      const launches = records.filter(
        (r) => r.kind === "event" && r.name === "#pwa_launch",
      );
      const leaves = records.filter((r) => r.kind === "leave");
      const perf = records.filter((r) => r.kind === "performance");

      expect(pageviews).toHaveLength(2);
      expect(pageviews[0]).toMatchObject({
        navigation: "initial",
        context: { pathname: "/start" },
      });
      expect(pageviews[1]).toMatchObject({
        navigation: "route",
        previousVisitId: pageviews[0].visitId,
        context: { pathname: "/pricing" },
      });
      expect(launches).toHaveLength(1);
      expect(launches[0]).toMatchObject({
        name: "#pwa_launch",
        identity: { kind: "visit", visitId: pageviews[0].visitId },
        context: { pathname: "/start" },
        properties: { displayMode: "standalone", detection: "platform" },
      });
      expect(leaves).toHaveLength(1);
      expect(leaves[0]).toMatchObject({
        reason: "pagehide",
        visitId: pageviews[1].visitId,
      });
      expect(perf).toHaveLength(1);
      expect(perf[0]).toMatchObject({
        visitId: pageviews[0].visitId,
      });

      // Late DOMContentLoaded and hints resolution must not duplicate #pwa_launch.
      t.domReady();
      hints.resolve({
        mobile: false,
        platform: "macOS",
        platformVersion: "15.0",
      });
      vi.advanceTimersByTime(500);
      await t.settle();
      expect(await t.records()).toHaveLength(records.length);
      await allValid(t);
    },
  );

  it.each([
    ["Direct", [...DIRECT_COMBINED, "deferred", "pwa"] as TrackerFeature[]],
    ["Queue", [...QUEUE_COMBINED, "deferred", "pwa"] as TrackerFeature[]],
  ] as const)(
    "%s: deferred consent mode with PWA buffers #pwa_launch on initial visit with zero pre-consent sends and delivers on grant",
    async (_mode, features) => {
      const refusedHints = withDelayedHints();
      const refused = load(features, {
        readyState: "loading",
        options: { mode: "pending" },
        before(win) {
          Object.defineProperty(win.navigator, "standalone", { value: true });
          refusedHints.before(win);
        },
      });
      refused.domReady();
      await refused.settle();
      expect(refused.sent).toEqual([]);
      refused.api().setMode("disabled");
      await refused.settle();
      expect(refused.sent).toEqual([]);

      const grantedHints = withDelayedHints();
      const granted = load(features, {
        readyState: "loading",
        options: { mode: "pending" },
        before(win) {
          Object.defineProperty(win.navigator, "standalone", { value: true });
          grantedHints.before(win);
        },
      });
      granted.domReady();
      await granted.settle();
      expect(granted.sent).toEqual([]);

      granted.api().setMode("active");
      grantedHints.resolve({
        mobile: false,
        platform: "macOS",
        platformVersion: "15.0",
      });
      granted.api().flush();
      await granted.settle();

      const records = await granted.records();
      const pageviews = records.filter((r) => r.kind === "pageview");
      const launches = records.filter(
        (r) => r.kind === "event" && r.name === "#pwa_launch",
      );
      expect(pageviews).toHaveLength(1);
      expect(pageviews[0]).toMatchObject({
        navigation: "initial",
        context: { pathname: "/start" },
      });
      expect(launches).toHaveLength(1);
      expect(launches[0]).toMatchObject({
        name: "#pwa_launch",
        identity: { kind: "visit", visitId: pageviews[0].visitId },
        context: { pathname: "/start" },
        properties: { displayMode: "standalone", detection: "platform" },
      });
      await allValid(granted);
    },
  );
});
