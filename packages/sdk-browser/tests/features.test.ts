import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  type CollectBatchV1,
  type CollectRecordV1,
  validateCollectBatchV1,
} from "@insightflare/sdk-core/collect-batch-v1";
import type { TrackerFeature } from "@insightflare/sdk-config/plugins";
import { toLegacyPayload } from "@/lib/edge/collector/submit";
import { HIDDEN_LEAVE_GRACE_MS } from "@/lib/edge/ingest/constants";
import { normalizeIngestRecord } from "@/lib/edge/ingest/record-normalize";
import { applyCoreLine } from "@/lib/edge/ingest/v2/reducer";
import { createReducerState } from "@/lib/edge/ingest/v2/state";
import { load } from "./harness";

const DEFAULT: TrackerFeature[] = [
  "visitor",
  "pageview",
  "spa",
  "lifecycle",
  "vitals",
  "click",
  "form",
];
const VISITOR_KEY = "__insightflare_visitor_site_test__";
const kinds = (records: Array<Record<string, any>>) =>
  records.map((record) => record.kind);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  vi.setSystemTime(new Date("2026-12-17T10:00:00Z"));
});
afterEach(() => {
  vi.useRealTimers();
});

async function allValid(t: ReturnType<typeof load>) {
  await t.settle();
  for (const entry of t.sent) {
    const result = validateCollectBatchV1(entry.body, Date.now());
    expect(result, JSON.stringify(entry.body)).toMatchObject({ ok: true });
  }
}

describe("automatic pageview + visitor identity", () => {
  it("records the initial pageview with a persistent visitor id", async () => {
    const t = load(["visitor", "pageview"]);
    const [pageview] = await t.records();
    expect(pageview).toMatchObject({
      kind: "pageview",
      navigation: "initial",
      visitorId: t.store.get(VISITOR_KEY),
    });
    expect(pageview.visitorId).toMatch(/^[0-9a-f-]{36}$/);
    await allValid(t);
  });

  it("keeps the v6 visitor id for continuity", async () => {
    const t = load(["visitor", "pageview"], {
      storage: { [VISITOR_KEY]: "legacy-visitor" },
    });
    expect((await t.records())[0].visitorId).toBe("legacy-visitor");
    expect(t.localStorage.setItem).not.toHaveBeenCalled();
  });

  it("waits for DOMContentLoaded while the document is loading", async () => {
    const t = load(["pageview"], { readyState: "loading" });
    expect(await t.records()).toEqual([]);
    t.doc.title = "Parsed";
    t.domReady();
    const [pageview] = await t.records();
    expect(pageview.context.title).toBe("Parsed");
  });

  it("does not create or read storage before consent", async () => {
    const pending = load(["visitor", "pageview"], {
      options: { mode: "pending" },
    });
    expect(pending.localStorage.getItem).not.toHaveBeenCalled();
    expect(pending.localStorage.setItem).not.toHaveBeenCalled();
  });

  it("survives unavailable storage", async () => {
    const t = load(["visitor", "pageview"], { storageThrows: true });
    const [pageview] = await t.records();
    expect(pageview.visitorId).toBeUndefined();
  });

  it("rotates the visitor id on reset", async () => {
    const t = load(["visitor", "pageview"], {
      storage: { [VISITOR_KEY]: "old" },
    });
    t.api().reset();
    const records = await t.records();
    expect(records[2]).toMatchObject({ kind: "pageview" });
    expect(records[2].visitorId).not.toBe("old");
    expect(t.store.get(VISITOR_KEY)).toBe(records[2].visitorId);
  });

  it("without the visitor feature no identity is persisted", async () => {
    const t = load(["pageview"]);
    expect((await t.records())[0].visitorId).toBeUndefined();
    expect(t.localStorage.getItem).not.toHaveBeenCalled();
  });

  it("a page may switch the automatic pageview off at runtime", async () => {
    const t = load(DEFAULT, { options: { disable: ["pageview"] } });
    expect(await t.records()).toEqual([]);
    t.api().page();
    expect(await t.records()).toHaveLength(1);
  });

  it("re-enabling collection starts a fresh visit without backfilling", async () => {
    const t = load(["pageview"], { options: { mode: "disabled" } });
    expect(await t.records()).toEqual([]);
    t.api().setMode("active");
    const [pageview] = await t.records();
    expect(pageview).toMatchObject({ kind: "pageview", navigation: "initial" });
    t.api().setMode("disabled");
    t.api().setMode("active");
    const records = await t.records();
    expect(records).toHaveLength(2);
    expect(records[1].previousVisitId).toBeUndefined();
  });
});

describe("SPA navigation", () => {
  it("records route changes after they settle", async () => {
    const t = load(["pageview", "spa"]);
    t.win.history.pushState({}, "", "/next");
    await t.settle();
    expect(await t.records()).toHaveLength(1);
    vi.advanceTimersByTime(300);
    const [first, second] = await t.records();
    expect(second).toMatchObject({
      kind: "pageview",
      navigation: "route",
      previousVisitId: first.visitId,
      context: {
        pathname: "/next",
        referrerUrl: "https://example.com/start?x=1#top",
      },
    });
    await allValid(t);
  });

  // Without automatic pageviews, SPA alone records real routes (it never
  // reports the initial page by itself).
  it("ignores navigation back to the same route; alone it records real routes", async () => {
    const t = load(["spa"]);
    expect(await t.records()).toEqual([]);
    t.win.history.pushState({}, "", "/elsewhere");
    await t.settle();
    vi.advanceTimersByTime(1000);
    expect(kinds(await t.records())).toEqual(["pageview"]);
    t.win.history.pushState({}, "", "/a");
    await t.settle();
    t.win.history.replaceState({}, "", "/elsewhere");
    await t.settle();
    vi.advanceTimersByTime(1000);
    expect(await t.records()).toHaveLength(1);
  });

  it("settles a pending route before an event is captured", async () => {
    const t = load(["pageview", "spa"]);
    t.win.history.pushState({}, "", "/checkout");
    await t.settle();
    t.api().track("buy");
    const [, pageview, event] = await t.records();
    expect(pageview.context.pathname).toBe("/checkout");
    expect(event.identity.visitId).toBe(pageview.visitId);
    expect(event.context.pathname).toBe("/checkout");
  });

  it("getVisitId settles a pending route first", async () => {
    const t = load(["pageview", "spa"]);
    const first = t.api().getVisitId();
    t.win.history.pushState({}, "", "/checkout");
    const second = t.api().getVisitId();
    expect(second).not.toBe(first);
    expect((await t.records()).map((record) => record.visitId)).toEqual([
      first,
      second,
    ]);
  });

  it("tracks hash routes only when hashes are tracked", async () => {
    const tracked = load(["pageview", "spa"]);
    tracked.win.location.hash = "#b";
    tracked.win.dispatchEvent(new tracked.win.Event("hashchange"));
    vi.advanceTimersByTime(300);
    expect(await tracked.records()).toHaveLength(2);
    const untracked = load(["pageview", "spa"], { config: { hash: false } });
    untracked.win.location.hash = "#b";
    untracked.win.dispatchEvent(new untracked.win.Event("hashchange"));
    vi.advanceTimersByTime(300);
    expect(await untracked.records()).toHaveLength(1);
  });
});

describe("visit lifecycle", () => {
  it("records hidden/visible and a leave on pagehide with keepalive", async () => {
    const t = load(["pageview", "lifecycle"]);
    vi.advanceTimersByTime(1000);
    t.hide();
    vi.advanceTimersByTime(2000);
    t.show();
    t.pagehide();
    const records = await t.records();
    expect(
      records.map((record) => [
        record.kind,
        record.state ?? record.reason,
        record.revision,
      ]),
    ).toEqual([
      ["pageview", undefined, undefined],
      ["visibility", "hidden", 1],
      ["visibility", "visible", 2],
      ["leave", "pagehide", 3],
    ]);
    expect(records[3].durationMs).toBe(3000);
    // The pageview and requests started while hiding must outlive the page.
    expect(t.sent.map((entry) => entry.init?.keepalive)).toEqual([
      true,
      true,
      false,
      true,
    ]);
    expect(t.sendBeacon).not.toHaveBeenCalled();
    await allValid(t);
  });

  it("starts a new visit after the session window", async () => {
    const t = load(["pageview", "lifecycle"], { config: { window: 1000 } });
    t.hide();
    vi.advanceTimersByTime(5000);
    t.show();
    const records = await t.records();
    expect(records.map((record) => record.kind)).toEqual([
      "pageview",
      "visibility",
      "pageview",
    ]);
    expect(records[2].previousVisitId).toBe(records[0].visitId);
  });

  it("restores a visit from the back/forward cache", async () => {
    const t = load(["pageview", "lifecycle"]);
    t.hide();
    t.pagehide();
    t.pageshow(true);
    t.show();
    const records = await t.records();
    expect(records.map((record) => record.kind)).toEqual([
      "pageview",
      "visibility",
      "leave",
      "pageview",
    ]);
    expect(records[3]).toMatchObject({
      navigation: "restore",
      previousVisitId: records[0].visitId,
    });
  });

  it("does not fabricate lifecycle records without a visit", async () => {
    const t = load(["lifecycle"]);
    t.hide();
    t.show();
    t.pagehide();
    expect(await t.records()).toEqual([]);
  });

  it("settles a pending SPA route before the page is hidden", async () => {
    const t = load(["pageview", "spa", "lifecycle"]);
    t.win.history.pushState({}, "", "/b");
    await t.settle();
    t.hide();
    const records = await t.records();
    expect(records.map((record) => record.kind)).toEqual([
      "pageview",
      "pageview",
      "visibility",
    ]);
    expect(records[2].visitId).toBe(records[1].visitId);
  });

  it("rotates a background-opened visit past the session window and reports active-only leave duration", async () => {
    const t = load(["pageview", "lifecycle"], {
      hidden: true,
      config: { window: 30 * 60 * 1000 },
    });
    const initial = await t.records();
    expect(
      initial.map((record) => [record.kind, record.state, record.revision]),
    ).toEqual([
      ["pageview", undefined, undefined],
      ["visibility", "hidden", 1],
    ]);
    expect(initial[1].visitId).toBe(initial[0].visitId);

    vi.advanceTimersByTime(31 * 60 * 1000);
    t.show();
    t.api().track("cta_click");
    vi.advanceTimersByTime(5000);
    t.pagehide();

    const records = await t.records();
    expect(
      records.map((record) => [
        record.kind,
        record.state ?? record.reason ?? record.name,
        record.revision,
      ]),
    ).toEqual([
      ["pageview", undefined, undefined],
      ["visibility", "hidden", 1],
      ["pageview", undefined, undefined],
      ["event", "cta_click", undefined],
      ["leave", "pagehide", 1],
    ]);
    expect(records[2].previousVisitId).toBe(records[0].visitId);
    expect(records[3].identity).toEqual({
      kind: "visit",
      visitId: records[2].visitId,
    });
    expect(records[4].visitId).toBe(records[2].visitId);
    expect(records[4].durationMs).toBe(5000);
    await allValid(t);
  });

  it("tracks pre-visit hide timing during UA Client Hints delay and rotates past the session window", async () => {
    let resolveHints!: (value: Record<string, unknown>) => void;
    const t = load(["pageview", "hints", "lifecycle"], {
      config: { window: 30 * 60 * 1000 },
      before: (win) => {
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
      },
    });

    vi.advanceTimersByTime(50);
    t.hide();
    expect(await t.records()).toEqual([]);

    vi.advanceTimersByTime(50);
    resolveHints({ mobile: false, platform: "macOS", platformVersion: "15.0" });
    await t.settle();

    const afterHints = await t.records();
    expect(
      afterHints.map((record) => [record.kind, record.state, record.revision]),
    ).toEqual([
      ["pageview", undefined, undefined],
      ["visibility", "hidden", 1],
    ]);
    expect(afterHints[1].visitId).toBe(afterHints[0].visitId);

    // Advance so elapsed time from the 50ms hide exceeds cfg.window (30m + 1ms),
    // while elapsed time from the 100ms hints flush would still be <= cfg.window.
    vi.advanceTimersByTime(30 * 60 * 1000 - 25);
    t.show();
    t.api().track("post_return");
    vi.advanceTimersByTime(5000);
    t.pagehide();

    const records = await t.records();
    expect(
      records.map((record) => [
        record.kind,
        record.state ?? record.reason ?? record.name,
        record.revision,
      ]),
    ).toEqual([
      ["pageview", undefined, undefined],
      ["visibility", "hidden", 1],
      ["pageview", undefined, undefined],
      ["event", "post_return", undefined],
      ["leave", "pagehide", 1],
    ]);
    expect(records[2].previousVisitId).toBe(records[0].visitId);
    expect(records[3].identity).toEqual({
      kind: "visit",
      visitId: records[2].visitId,
    });
    expect(records[4].visitId).toBe(records[2].visitId);
    expect(records[4].durationMs).toBe(5000);
    await allValid(t);
  });

  it("emits visible without rotating when a background-opened tab focuses within the session window", async () => {
    const t = load(["pageview", "lifecycle"], {
      hidden: true,
      config: { window: 30 * 60 * 1000 },
    });

    vi.advanceTimersByTime(2 * 60 * 1000);
    t.show();

    const records = await t.records();
    expect(
      records.map((record) => [record.kind, record.state, record.revision]),
    ).toEqual([
      ["pageview", undefined, undefined],
      ["visibility", "hidden", 1],
      ["visibility", "visible", 2],
    ]);
    expect(records[1].visitId).toBe(records[0].visitId);
    expect(records[2].visitId).toBe(records[0].visitId);
    await allValid(t);
  });

  it("tracks hidden state for api.page() and SPA routes started while hidden and rotates past the session window", async () => {
    const manual = load(["lifecycle"], {
      hidden: true,
      config: { window: 1000 },
    });
    manual.api().page();
    vi.advanceTimersByTime(1500);
    manual.show();
    const manualRecords = await manual.records();
    expect(
      manualRecords.map((record) => [
        record.kind,
        record.state,
        record.revision,
      ]),
    ).toEqual([
      ["pageview", undefined, undefined],
      ["visibility", "hidden", 1],
      ["pageview", undefined, undefined],
    ]);
    expect(manualRecords[2].previousVisitId).toBe(manualRecords[0].visitId);
    await allValid(manual);

    const spa = load(["pageview", "spa", "lifecycle"], {
      hidden: true,
      config: { window: 1000 },
    });
    spa.win.history.pushState({}, "", "/hidden-route");
    vi.advanceTimersByTime(300);
    await spa.settle();
    vi.advanceTimersByTime(1500);
    spa.show();

    const spaRecords = await spa.records();
    expect(
      spaRecords.map((record) => [record.kind, record.state, record.revision]),
    ).toEqual([
      ["pageview", undefined, undefined],
      ["visibility", "hidden", 1],
      ["pageview", undefined, undefined],
      ["visibility", "hidden", 1],
      ["pageview", undefined, undefined],
    ]);
    expect(spaRecords[3].visitId).toBe(spaRecords[2].visitId);
    expect(spaRecords[4].previousVisitId).toBe(spaRecords[2].visitId);
    await allValid(spa);
  });

  it("respects beforeSend drops, disabled lifecycle, and clears pre-visit hide on show or epoch change", async () => {
    const dropped = load(["pageview", "lifecycle"], {
      hidden: true,
      options: {
        beforeSend: (record: { kind: string }) =>
          record.kind === "pageview" ? null : record,
      },
    });
    expect(await dropped.records()).toEqual([]);

    const disabled = load(["pageview", "lifecycle"], {
      hidden: true,
      options: { disable: ["lifecycle"] },
    });
    expect((await disabled.records()).map((record) => record.kind)).toEqual([
      "pageview",
    ]);

    let resolveHints!: (value: Record<string, unknown>) => void;
    const shownBeforeStart = load(["pageview", "hints", "lifecycle"], {
      before: (win) => {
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
      },
    });
    vi.advanceTimersByTime(50);
    shownBeforeStart.hide();
    vi.advanceTimersByTime(20);
    shownBeforeStart.show();
    vi.advanceTimersByTime(30);
    resolveHints({ mobile: false, platform: "macOS", platformVersion: "15.0" });
    await shownBeforeStart.settle();
    expect(
      (await shownBeforeStart.records()).map((record) => record.kind),
    ).toEqual(["pageview"]);
    await allValid(shownBeforeStart);

    // Privacy revocation before visit start clears any pre-visit hide timestamp.
    const revoked = load(["pageview", "hints", "lifecycle"], {
      config: { window: 1000 },
      before: (win) => {
        Object.defineProperty(win.navigator, "userAgentData", {
          configurable: true,
          value: {
            mobile: false,
            platform: "macOS",
            getHighEntropyValues: () => new Promise(() => {}),
          },
        });
      },
    });
    vi.advanceTimersByTime(50);
    revoked.hide();
    vi.advanceTimersByTime(600);
    revoked.api().setMode("disabled");
    revoked.api().setMode("active");
    vi.advanceTimersByTime(200);
    await revoked.settle();
    // Elapsed since the post-revocation visit start (t=650) is 800ms <= 1000ms,
    // whereas elapsed since the stale pre-revocation hide (t=50) would be 1400ms > 1000ms.
    vi.advanceTimersByTime(600);
    revoked.show();
    expect(
      (await revoked.records()).map((record) => [
        record.kind,
        record.state,
        record.revision,
      ]),
    ).toEqual([
      ["pageview", undefined, undefined],
      ["visibility", "hidden", 1],
      ["visibility", "visible", 2],
    ]);
    await allValid(revoked);
  });

  it("preserves actual hidden occurredAt across async DOM boot through the LogDO reducer", async () => {
    async function reduceHiddenTimeout(t: ReturnType<typeof load>) {
      await allValid(t);
      const state = createReducerState();
      let seq = 1;
      const receivedAt = Date.now();
      for (const entry of t.sent) {
        const batch = entry.body as unknown as CollectBatchV1;
        for (const record of batch.records as CollectRecordV1[]) {
          const client = toLegacyPayload(batch, record);
          const normalized = await normalizeIngestRecord(
            {
              trace: { id: "trace", source: "submit", acceptedAt: receivedAt },
              request: {
                method: "POST",
                url: "https://collector.test/submit",
                headers: { "user-agent": "Mozilla/5.0" },
                body: "",
                receivedAt,
                cf: { country: "US" },
              },
              client,
            },
            {
              env: {
                MAIN_SECRET: "0123456789abcdef0123456789abcdef",
                SESSION_WINDOW_MINUTES: "30",
              },
              getVisitContext: async () => null,
              findRecentVisitorSession: async () => null,
              insertBufferedCustomEvent: () => true,
            },
          );
          expect(normalized.record).not.toBeNull();
          if (normalized.record?.kind === "pageview") {
            applyCoreLine(state, {
              s: seq++,
              t: receivedAt,
              k: "pv",
              r: normalized.record,
              w: 30 * 60_000,
              submitParent: true,
            });
          } else if (normalized.record?.kind === "visibility") {
            applyCoreLine(state, {
              s: seq++,
              t: receivedAt,
              k: "vis",
              r: normalized.record,
            });
          }
        }
      }
      const [visitId] = [...state.visits.keys()];
      expect(visitId).toBeTruthy();
      const visit = state.visits.get(visitId)!;
      expect(visit.status).toBe("hidden_pending");
      const fin = applyCoreLine(state, {
        s: seq++,
        t: receivedAt + HIDDEN_LEAVE_GRACE_MS,
        k: "fin",
        ids: [visitId],
        cold: [],
        sess: [],
      });
      return { visit, frozen: fin.frozen[0] };
    }

    // Case A: document already hidden at startup (T+0), DOM ready at T+20s.
    const startA = Date.now();
    const hiddenAtBoot = load(["visitor", "pageview", "lifecycle"], {
      hidden: true,
      readyState: "loading",
    });
    vi.advanceTimersByTime(20_000);
    hiddenAtBoot.domReady();
    const recordsA = await hiddenAtBoot.records();
    expect(recordsA.map((record) => record.kind)).toEqual([
      "pageview",
      "visibility",
    ]);
    expect(recordsA[0]).toMatchObject({
      kind: "pageview",
      startedAt: startA,
      occurredAt: startA,
    });
    expect(recordsA[1]).toMatchObject({
      kind: "visibility",
      state: "hidden",
      revision: 1,
      visitId: recordsA[0].visitId,
      occurredAt: startA,
    });
    const reducedA = await reduceHiddenTimeout(hiddenAtBoot);
    expect(reducedA.frozen).toMatchObject({
      visitId: recordsA[0].visitId,
      status: "complete",
      durationSource: "hidden",
      exitReason: "hidden_timeout",
      durationMs: 0,
    });
    await hiddenAtBoot.close();

    // Case B: starts visible at T+0, hides at T+2s, DOM ready at T+20s.
    const startB = Date.now();
    const hiddenBeforeDom = load(["visitor", "pageview", "lifecycle"], {
      readyState: "loading",
    });
    vi.advanceTimersByTime(2_000);
    hiddenBeforeDom.hide();
    vi.advanceTimersByTime(18_000);
    hiddenBeforeDom.domReady();
    const recordsB = await hiddenBeforeDom.records();
    expect(recordsB.map((record) => record.kind)).toEqual([
      "pageview",
      "visibility",
    ]);
    expect(recordsB[0]).toMatchObject({
      kind: "pageview",
      startedAt: startB,
      occurredAt: startB,
    });
    expect(recordsB[1]).toMatchObject({
      kind: "visibility",
      state: "hidden",
      revision: 1,
      visitId: recordsB[0].visitId,
      occurredAt: startB + 2_000,
    });
    const reducedB = await reduceHiddenTimeout(hiddenBeforeDom);
    expect(reducedB.frozen).toMatchObject({
      visitId: recordsB[0].visitId,
      status: "complete",
      durationSource: "hidden",
      exitReason: "hidden_timeout",
      durationMs: 2_000,
    });
    await hiddenBeforeDom.close();
  });
});

describe("web vitals", () => {
  it("reports a revisioned snapshot for the first visit", async () => {
    let now = 2000;
    const t = load(["pageview", "vitals", "lifecycle"], {
      monotonicNow: () => now,
    });
    const emit = (type: string, entries: object[]) =>
      t.observers.find((observer) => observer.type === type)!.emit(entries);
    emit("paint", [{ name: "first-contentful-paint", startTime: 800.12345 }]);
    emit("largest-contentful-paint", [{ startTime: 1500 }]);
    emit("layout-shift", [
      { startTime: 100, value: 0.05, hadRecentInput: false },
      { startTime: 200, value: 1, hadRecentInput: true },
    ]);
    t.hide();
    t.show();
    now = 2200;
    emit("event", [{ startTime: 2100, interactionId: 7, duration: 64 }]);
    t.pagehide();
    const records = await t.records();
    const performance = records.filter(
      (record) => record.kind === "performance",
    );
    expect(performance).toHaveLength(2);
    expect(performance[0]).toMatchObject({
      visitId: records[0].visitId,
      metrics: { ttfb: 120.5, fcp: 800.12345, lcp: 1500, cls: 0.05, inp: null },
    });
    expect(performance[1].metrics.inp).toBe(64);
    expect(performance[1].revision).toBeGreaterThan(performance[0].revision);
    await allValid(t);
  });

  it.each([
    [["pageview", "vitals"]],
    [["pageview", "vitals", "debug"]],
  ] satisfies [TrackerFeature[]][])(
    "excludes a multi-day Event Timing duration (%j)",
    async (features) => {
      const t = load(features, {
        config: { sdkBuild: "0123456789abcdef" },
        monotonicNow: () => 2000,
      });
      t.observers
        .find(({ type }) => type === "event")!
        .emit([
          {
            startTime: 90,
            interactionId: 7,
            duration: 1_998_593_992,
            name: "click",
          },
          { startTime: 100, interactionId: 14, duration: 80 },
          { startTime: 110, interactionId: 0, duration: 900 },
        ]);
      t.hide();
      const report = (await t.records()).find(
        ({ kind }) => kind === "performance",
      );
      expect(report?.metrics).toMatchObject({ inp: 80, cls: 0 });
      // Only the debug plugin adds a timing-only diagnostic.
      expect(report?.quality).toEqual({
        version: 2,
        documentAgeMs: 2000,
        ...(features.includes("debug")
          ? {
              sdkBuild: "0123456789abcdef",
              inpAnomaly: {
                startTimeMs: 90,
                durationMs: 1_998_593_992,
                documentAgeMs: 2000,
              },
            }
          : {}),
      });
      expect(t.code.includes("0123456789abcdef")).toBe(
        features.includes("debug"),
      );
      await allValid(t);
    },
  );

  it("reports nothing new for a refused interaction unless debugging", async () => {
    for (const debug of [false, true]) {
      const t = load(["pageview", "vitals", ...(debug ? ["debug"] : [])], {
        monotonicNow: () => 2000,
      });
      const performances = async () =>
        (await t.records()).filter(({ kind }) => kind === "performance").length;
      t.hide();
      expect(await performances()).toBe(1);
      t.show();
      t.observers
        .find(({ type }) => type === "event")!
        .emit([{ startTime: 2000, interactionId: 7, duration: 90_000 }]);
      t.hide();
      expect(await performances()).toBe(debug ? 2 : 1);
      await t.close();
    }
  });

  it("uses the first-input sample and selects INP by interaction group and count", async () => {
    let now = 2000;
    const t = load(["pageview", "vitals"], {
      monotonicNow: () => now,
      interactionCount: () => 50,
    });
    t.observers
      .find(({ type }) => type === "first-input")!
      .emit([{ startTime: 10, duration: 16 }]);
    t.hide();
    expect((await t.records())[1].metrics.inp).toBe(16);
    t.show();
    now = 2500;
    t.observers
      .find(({ type }) => type === "event")!
      .emit([
        { startTime: 2000, interactionId: 14, duration: 160 },
        { startTime: 2000, interactionId: 14, duration: 128 },
        { startTime: 2000, interactionId: 21, duration: 88 },
      ]);
    t.pagehide();
    expect((await t.records())[2].metrics.inp).toBe(88);
    await allValid(t);
  });

  it("uses the strongest CLS session window and ignores input-related shifts", async () => {
    const t = load(["pageview", "vitals"], { monotonicNow: () => 10_000 });
    t.observers
      .find(({ type }) => type === "layout-shift")!
      .emit([
        ...[100, 950, 1800, 2650, 3500, 4350, 5200].map((startTime) => ({
          startTime,
          value: 0.1,
          hadRecentInput: false,
        })),
        { startTime: 5400, value: 5, hadRecentInput: true },
        { startTime: 6400, value: 0.2, hadRecentInput: false },
      ]);
    t.hide();
    expect((await t.records())[1].metrics.cls).toBeCloseTo(0.6);
  });

  it("freezes paint at the first hide and measures BFCache restore as a new Visit", async () => {
    let now = 500;
    const t = load(["pageview", "vitals", "lifecycle"], {
      monotonicNow: () => now,
    });
    const oldEvent = t.observers.find(({ type }) => type === "event")!;
    const paint = t.observers.find(
      ({ type }) => type === "largest-contentful-paint",
    )!;
    paint.emit([{ startTime: 300 }]);
    t.hide();
    now = 1000;
    paint.emit([{ startTime: 550 }]);
    oldEvent.emit([{ startTime: 550, interactionId: 7, duration: 80 }]);
    t.pagehide();
    t.show();
    t.pageshow(true);
    now = 2000;
    oldEvent.emit([{ startTime: 1100, interactionId: 9, duration: 400 }]);
    t.observers
      .filter(({ type }) => type === "event")
      .at(-1)!
      .emit([
        { startTime: 800, interactionId: 7, duration: 200 },
        { startTime: 1100, interactionId: 14, duration: 96 },
      ]);
    t.pagehide();
    const records = await t.records();
    const performances = records.filter(({ kind }) => kind === "performance");
    const restoreVisit = records.find(
      ({ navigation }) => navigation === "restore",
    );
    expect(performances).toHaveLength(2);
    expect(performances[0]).toMatchObject({
      visitId: records[0].visitId,
      metrics: { ttfb: 120.5, lcp: 300, cls: 0, inp: null },
    });
    expect(restoreVisit).toBeDefined();
    expect(performances[1]).toMatchObject({
      visitId: restoreVisit.visitId,
      metrics: { ttfb: null, fcp: null, lcp: null, cls: 0, inp: 96 },
    });
    await allValid(t);
  });

  it.each([
    [150, 0, 0],
    [260, 60, 80],
  ])(
    "measures prerendered paints at %i ms against the activated timeline",
    async (paint, fcp, lcp) => {
      let prerendering = true;
      let activation = 0;
      let now = 100;
      const t = load(["pageview", "vitals"], {
        monotonicNow: () => now,
        activationStart: () => activation,
        before: (win) =>
          Object.defineProperty(win.document, "prerendering", {
            get: () => prerendering,
          }),
      });
      t.hide();
      expect(t.observers).toHaveLength(0);
      prerendering = false;
      activation = 200;
      now = 200;
      t.show();
      t.doc.dispatchEvent(new t.win.Event("prerenderingchange"));
      now = 1000;
      t.observers
        .find(({ type }) => type === "paint")!
        .emit([{ name: "first-contentful-paint", startTime: paint }]);
      t.observers
        .find(({ type }) => type === "largest-contentful-paint")!
        .emit([{ startTime: paint + 20 }]);
      t.observers
        .find(({ type }) => type === "layout-shift")!
        .emit([{ startTime: 175, value: 0.2 }]);
      t.observers
        .find(({ type }) => type === "event")!
        .emit([{ startTime: 176, interactionId: 7, duration: 100 }]);
      t.pagehide();
      expect((await t.records())[1]).toMatchObject({
        metrics: { ttfb: 0, fcp, lcp, cls: 0, inp: null },
        quality: { version: 2, documentAgeMs: 800 },
      });
      await allValid(t);
    },
  );

  it("keeps unsupported metrics null and works with an explicit page()", async () => {
    const t = load(["vitals"], { performance: "unsupported" });
    t.api().page();
    t.pagehide();
    const records = await t.records();
    expect(records[1]).toMatchObject({
      kind: "performance",
      metrics: { ttfb: null, fcp: null, lcp: null, cls: null, inp: null },
    });
  });

  it("leaves CLS null when PerformanceObserver supports paint but not layout shifts", async () => {
    const t = load(["pageview", "vitals"], {
      performanceEntryTypes: ["paint"],
    });
    t.observers[0].emit([{ name: "first-contentful-paint", startTime: 200 }]);
    t.hide();
    expect((await t.records())[1].metrics).toMatchObject({
      fcp: 200,
      cls: null,
    });
    await allValid(t);
  });

  it("reports nulls without a Performance Timeline", async () => {
    const t = load(["pageview", "lifecycle", "vitals"], {
      performance: "missing",
    });
    t.hide();
    t.pagehide();
    const records = await t.records();
    expect(records.map(({ kind }) => kind)).toEqual([
      "pageview",
      "visibility",
      "performance",
      "leave",
    ]);
    expect(records[2].metrics).toEqual({
      ttfb: null,
      fcp: null,
      lcp: null,
      cls: null,
      inp: null,
    });
    await allValid(t);
  });

  it("does not re-send an unchanged snapshot and stops after unload", async () => {
    const t = load(["pageview", "vitals"]);
    t.hide();
    t.pagehide();
    t.hide();
    const records = await t.records();
    expect(
      records.filter((record) => record.kind === "performance"),
    ).toHaveLength(1);
  });

  it("respects the sample rate", async () => {
    const t = load(["pageview", "vitals"], { config: { vitals: 0 } });
    t.pagehide();
    expect(t.observers).toEqual([]);
    expect((await t.records()).map((record) => record.kind)).toEqual([
      "pageview",
    ]);
  });
});

describe("declarative tracking", () => {
  it("tracks clicks on data-insightflare-event elements", async () => {
    const t = load(["click"]);
    t.doc.body.innerHTML = `<button data-insightflare-event="cta" data-insightflare-event-data='{"a":1}' data-insightflare-event-plan="pro"><span>Go</span></button><button data-insightflare-event="x" data-insightflare-event-trigger="submit">no</button>`;
    (t.doc.querySelector("span") as unknown as HTMLElement).click();
    (t.doc.querySelectorAll("button")[1] as unknown as HTMLElement).click();
    const records = await t.records();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      name: "cta",
      properties: { a: 1, plan: "pro" },
    });
  });

  it("tracks declared form submits without reading form values", async () => {
    const t = load(["form"]);
    t.doc.body.innerHTML = `<form data-insightflare-event="signup" data-insightflare-event-trigger="submit"><input name="email" value="secret@example.com"></form>`;
    t.doc
      .querySelector("form")!
      .dispatchEvent(new t.win.Event("submit", { bubbles: true }));
    const records = await t.records();
    expect(records).toHaveLength(1);
    expect(JSON.stringify(records[0])).not.toContain("secret");
  });
});

describe("debug", () => {
  it("logs sanitized summaries only after debug()", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const t = load(["pageview", "debug"]);
    expect(log).not.toHaveBeenCalled();
    t.api().debug();
    t.api().track("e", { secret: "value" });
    await t.settle();
    const output = JSON.stringify(log.mock.calls);
    expect(output).toContain("event");
    expect(log).toHaveBeenCalledWith("[InsightFlare]", "status", 204);
    expect(output).not.toContain("value");
    log.mockClear();
    const quiet = load(["debug"], { options: { debug: true } });
    quiet.api().track("x");
    expect(log).not.toHaveBeenCalled();
    log.mockRestore();
  });
});

describe("client hints and consent transitions", () => {
  it("requests precisely the v6 high entropy set and waits up to 200ms for the initial PV", async () => {
    const get = vi.fn(() => new Promise(() => {}));
    const t = load(["hints", "pageview"], {
      before: (win) =>
        Object.defineProperty(win.navigator, "userAgentData", {
          value: { mobile: false, platform: "Test", getHighEntropyValues: get },
        }),
    });
    expect(get).toHaveBeenCalledWith([
      "fullVersionList",
      "platformVersion",
      "model",
      "formFactors",
    ]);
    expect(await t.records()).toEqual([]);
    await vi.advanceTimersByTimeAsync(200);
    expect((await t.records())[0].context.uaClientHints).toEqual({
      mobile: false,
      platform: "Test",
    });
  });

  it("does not let pending browser probes from a revoked epoch start a visit", async () => {
    // Per UA-CH, high-entropy results also carry the low-entropy values.
    const get = vi.fn(() =>
      Promise.resolve({ platform: "Test", model: "test" }),
    );
    const t = load(["hints", "pageview"], {
      options: { mode: "disabled" },
      before: (win) =>
        Object.defineProperty(win.navigator, "userAgentData", {
          value: { platform: "Test", getHighEntropyValues: get },
        }),
    });
    expect(get).not.toHaveBeenCalled();
    t.api().setMode("active");
    t.api().setMode("disabled");
    await vi.runAllTimersAsync();
    expect(await t.records()).toEqual([]);
    t.api().setMode("active");
    await vi.runAllTimersAsync();
    expect((await t.records())[0].context.uaClientHints).toEqual({
      platform: "Test",
      model: "test",
    });
    await allValid(t);
  });

  it("clears owned identity on revoke without touching unrelated or initial disabled storage", async () => {
    const key = "__insightflare_visitor_site_test__";
    const t = load(["visitor"], {
      storage: { [key]: "legacy", unrelated: "1" },
    });
    t.api().setMode("pending");
    expect(t.store.has(key)).toBe(false);
    expect(t.store.get("unrelated")).toBe("1");
    t.api().setMode("active");
    expect(t.store.get(key)).not.toBe("legacy");
    const disabled = load(["visitor"], {
      options: { mode: "disabled" },
      storage: { [key]: "legacy" },
    });
    expect(disabled.store.get(key)).toBe("legacy");
    expect(disabled.localStorage.getItem).not.toHaveBeenCalled();
  });

  it("keeps excluded URL parts out of same-page route referrers", async () => {
    const t = load(["pageview", "spa"], {
      config: { query: false, hash: false },
    });
    t.win.history.pushState({}, "", "/new?private=1#hidden");
    t.api().track("settled");
    const records = await t.records();
    expect(records[1].context.referrerUrl).toBe("https://example.com/start");
  });
});

it("reports the initial Vitals at reset after SPA, without another unload snapshot", async () => {
  const t = load(["pageview", "spa", "lifecycle", "vitals"]);
  t.observers
    .find(({ type }) => type == "paint")!
    .emit([{ name: "first-contentful-paint", startTime: 144 }]);
  t.win.history.pushState({}, "", "/spa");
  vi.advanceTimersByTime(300);
  t.api().reset();
  const records = await t.records();
  const [initial, route, performance, leave, after] = records;
  expect(records.map(({ kind }) => kind)).toEqual([
    "pageview",
    "pageview",
    "performance",
    "leave",
    "pageview",
  ]);
  expect(performance).toMatchObject({
    visitId: initial.visitId,
    metrics: { ttfb: 120.5, fcp: 144 },
  });
  expect(leave.visitId).toBe(route.visitId);
  expect(after.visitId).not.toBe(route.visitId);
  t.pagehide();
  expect(
    (await t.records()).filter(({ kind }) => kind == "performance"),
  ).toHaveLength(1);
  await allValid(t);
});

it("does not double-count consent toggles and opens a new unlinked Visit on real SPA navigation", async () => {
  const t = load(["pageview", "spa", "deferred"]);
  const [before] = await t.records();
  t.api().setMode("pending");
  t.api().track("queued after withdrawing");
  t.api().setMode("active");
  expect((await t.records()).map(({ kind }) => kind)).toEqual([
    "pageview",
    "event",
  ]);
  expect((await t.records())[1].identity).toEqual({ kind: "standalone" });
  t.win.history.pushState({}, "", "/fresh");
  vi.advanceTimersByTime(300);
  const after = (await t.records())[2];
  expect(after.context.pathname).toBe("/fresh");
  expect(after.previousVisitId).toBeUndefined();
  expect(after.visitId).not.toBe(before.visitId);
  await allValid(t);
});

it("replaces an invalid restored visitor ID without poisoning the pageview", async () => {
  const t = load(["visitor", "pageview"], {
    storage: { [VISITOR_KEY]: "x".repeat(129) },
  });
  expect((await t.records())[0].visitorId).toMatch(/^[0-9a-f-]{36}$/);
  expect(t.store.get(VISITOR_KEY)).not.toBe("x".repeat(129));
  await allValid(t);
});

it("never carries a revoked visitor ID into a later grant", async () => {
  const t = load(["visitor", "pageview"]);
  const [first] = await t.records();
  expect(t.store.get(VISITOR_KEY)).toBe(first.visitorId);
  t.api().setMode("disabled");
  expect(t.store.has(VISITOR_KEY)).toBe(false);
  t.api().setMode("active");
  const [, second] = await t.records();
  expect(second.visitorId).toMatch(/^[0-9a-f-]{36}$/);
  expect(second.visitorId).not.toBe(first.visitorId);
  await allValid(t);
});

it("counts zero CLS without a layout shift when the browser supports observing it", async () => {
  const t = load(["pageview", "vitals"]);
  t.hide();
  expect((await t.records())[1].metrics).toMatchObject({ ttfb: 120.5, cls: 0 });
  await allValid(t);
});

// Vitals describe one page load: they are measured once, for the first Visit
// collected while active, and never restart after a revocation.
it("does not restart Vitals after consent is revoked and restored", async () => {
  const t = load(["vitals"]);
  t.api().page();
  t.observers
    .find(({ type }) => type == "paint")!
    .emit([{ name: "first-contentful-paint", startTime: 1 }]);
  const installed = t.observers.length;
  t.api().setMode("disabled");
  t.api().setMode("active");
  t.api().page();
  t.pagehide();
  expect(t.observers).toHaveLength(installed);
  expect((await t.records()).map(({ kind }) => kind)).toEqual([
    "pageview",
    "pageview",
  ]);
});

it("measures the Visit opened while pending once Deferred consent is granted", async () => {
  const t = load(["pageview", "vitals", "deferred"], {
    options: { mode: "pending" },
  });
  expect(t.observers).toEqual([]);
  t.api().setMode("active");
  t.observers
    .find(({ type }) => type == "paint")!
    .emit([{ name: "first-contentful-paint", startTime: 300 }]);
  t.pagehide();
  const [pageview, performance] = await t.records();
  expect(performance).toMatchObject({
    kind: "performance",
    visitId: pageview.visitId,
    metrics: { ttfb: 120.5, fcp: 300 },
  });
  await allValid(t);
});

it("initializes pageview with basic UA hints when the high-entropy call rejects", async () => {
  const get = vi.fn(() => Promise.reject(new TypeError("hints unavailable")));
  const t = load(["hints", "pageview"], {
    before: (win) =>
      Object.defineProperty(win.navigator, "userAgentData", {
        value: { mobile: false, platform: "Test", getHighEntropyValues: get },
      }),
  });
  expect(get).toHaveBeenCalledOnce();
  expect((await t.records())[0]).toMatchObject({
    kind: "pageview",
    context: { uaClientHints: { mobile: false, platform: "Test" } },
  });
  await allValid(t);
});

it("does not send an invalid negative lifecycle duration when the wall clock moves back", async () => {
  const t = load(["pageview", "lifecycle"]);
  vi.setSystemTime(Date.now() - 500);
  t.pagehide();
  expect((await t.records())[1]).toMatchObject({
    kind: "leave",
    durationMs: 0,
  });
  await allValid(t);
});

it("rechecks live consent before SPA timer captures a pending route", async () => {
  const options = { mode: "active", beforeSend: vi.fn((record) => record) };
  const t = load(["pageview", "spa"], { options });
  expect((await t.records())[0].kind).toBe("pageview");
  expect(options.beforeSend).toHaveBeenCalledOnce();
  t.win.history.pushState({}, "", "/never-capture");
  options.mode = "disabled";
  vi.advanceTimersByTime(300);
  expect(await t.records()).toHaveLength(1);
  expect(options.beforeSend).toHaveBeenCalledOnce();
  expect(t.api().getMode()).toBe("disabled");
});

describe("early SPA route preservation before initial visit opens", () => {
  it("REPRO 2: preserves pending /dashboard route across early track() before hints resolve and attributes later events", async () => {
    let resolveHints!: (value: Record<string, unknown>) => void;
    const t = load(["hints", "pageview", "spa"], {
      before: (win) => {
        Object.defineProperty(win.navigator, "userAgentData", {
          configurable: true,
          value: {
            brands: [{ brand: "Test", version: "1" }],
            mobile: false,
            platform: "Linux",
            getHighEntropyValues: () =>
              new Promise((resolve) => {
                resolveHints = resolve;
              }),
          },
        });
      },
    });

    vi.advanceTimersByTime(50);
    t.win.history.pushState({}, "", "/dashboard");

    vi.advanceTimersByTime(30); // t = 80ms
    t.api().track("dashboard_loaded");
    await t.settle();
    // Initial visit has not opened yet; /dashboard must not open before /start.
    expect(
      (await t.records()).filter((record) => record.kind === "pageview"),
    ).toEqual([]);

    vi.advanceTimersByTime(40); // t = 120ms (< 200ms hints timeout)
    resolveHints({
      brands: [{ brand: "Test", version: "1" }],
      mobile: false,
      platform: "Linux",
      platformVersion: "6.0",
      model: "",
      fullVersionList: [{ brand: "Test", version: "1.0.0" }],
      formFactors: ["Desktop"],
    });
    await t.settle();

    // Advance to t = 700ms so the preserved /dashboard route settles.
    vi.advanceTimersByTime(580);
    await t.settle();
    t.api().track("dashboard_cta");

    const records = await t.records();
    const pageviews = records.filter((record) => record.kind === "pageview");
    expect(pageviews).toHaveLength(2);
    expect(pageviews[0]).toMatchObject({
      kind: "pageview",
      navigation: "initial",
      context: {
        pathname: "/start",
        uaClientHints: { platformVersion: "6.0" },
      },
    });
    expect(pageviews[1]).toMatchObject({
      kind: "pageview",
      navigation: "route",
      previousVisitId: pageviews[0].visitId,
      context: { pathname: "/dashboard" },
    });

    const cta = records.find(
      (record) => record.kind === "event" && record.name === "dashboard_cta",
    );
    expect(cta).toMatchObject({
      kind: "event",
      name: "dashboard_cta",
      identity: { kind: "visit", visitId: pageviews[1].visitId },
      context: { pathname: "/dashboard" },
    });
    await allValid(t);
  });

  it("ignores A -> B -> A startup bounce before hints resolve without duplicate pageviews", async () => {
    let resolveHints!: (value: Record<string, unknown>) => void;
    const t = load(["hints", "pageview", "spa"], {
      before: (win) => {
        Object.defineProperty(win.navigator, "userAgentData", {
          configurable: true,
          value: {
            mobile: false,
            platform: "Linux",
            getHighEntropyValues: () =>
              new Promise((resolve) => {
                resolveHints = resolve;
              }),
          },
        });
      },
    });

    vi.advanceTimersByTime(40);
    t.win.history.pushState({}, "", "/temp");
    vi.advanceTimersByTime(40);
    t.win.history.pushState({}, "", "/start?x=1#top");

    resolveHints({ mobile: false, platform: "Linux", platformVersion: "6.0" });
    await t.settle();
    vi.advanceTimersByTime(500);
    await t.settle();

    const pageviews = (await t.records()).filter(
      (record) => record.kind === "pageview",
    );
    expect(pageviews).toHaveLength(1);
    expect(pageviews[0]).toMatchObject({
      navigation: "initial",
      context: { pathname: "/start" },
    });
    await allValid(t);
  });

  it("drops a pending startup route when consent is revoked before hints resolve", async () => {
    let resolveHints!: (value: Record<string, unknown>) => void;
    const t = load(["hints", "pageview", "spa"], {
      before: (win) => {
        Object.defineProperty(win.navigator, "userAgentData", {
          configurable: true,
          value: {
            mobile: false,
            platform: "Linux",
            getHighEntropyValues: () =>
              new Promise((resolve) => {
                resolveHints = resolve;
              }),
          },
        });
      },
    });

    vi.advanceTimersByTime(50);
    t.win.history.pushState({}, "", "/dashboard");
    vi.advanceTimersByTime(30);
    t.api().setMode("disabled");

    resolveHints({ mobile: false, platform: "Linux", platformVersion: "6.0" });
    await t.settle();
    vi.advanceTimersByTime(500);
    await t.settle();
    expect(await t.records()).toEqual([]);

    // Re-enabling starts a fresh initial visit for the current URL without replaying stale pending state.
    t.api().setMode("active");
    vi.advanceTimersByTime(500);
    await t.settle();
    const pageviews = (await t.records()).filter(
      (record) => record.kind === "pageview",
    );
    expect(pageviews).toHaveLength(1);
    expect(pageviews[0]).toMatchObject({
      navigation: "initial",
      context: { pathname: "/dashboard" },
    });
    await allValid(t);
  });

  it("commits an early route promptly when its 300ms settle window already elapsed before initial visit opens", async () => {
    let resolveHints!: (value: Record<string, unknown>) => void;
    const t = load(["hints", "pageview", "spa"], {
      before: (win) => {
        Object.defineProperty(win.navigator, "userAgentData", {
          configurable: true,
          value: {
            mobile: false,
            platform: "Linux",
            getHighEntropyValues: () =>
              new Promise((resolve) => {
                resolveHints = resolve;
              }),
          },
        });
      },
    });
    vi.advanceTimersByTime(20);
    t.win.history.pushState({}, "", "/early");
    // Simulate wall-clock jump > 300ms before hints resolve.
    vi.setSystemTime(Date.now() + 400);
    resolveHints({ mobile: false, platform: "Linux", platformVersion: "6.0" });
    await t.settle();

    const pageviews = (await t.records()).filter(
      (record) => record.kind === "pageview",
    );
    expect(pageviews).toHaveLength(2);
    expect(pageviews[0]).toMatchObject({
      navigation: "initial",
      context: { pathname: "/start" },
    });
    expect(pageviews[1]).toMatchObject({
      navigation: "route",
      previousVisitId: pageviews[0].visitId,
      context: { pathname: "/early" },
    });
    await allValid(t);
  });
});

describe("synchronous pagehide flush for pending initial pageview", () => {
  it("flushes pending initial pageview and leave synchronously with keepalive on early pagehide", async () => {
    let resolveHints!: (value: Record<string, unknown>) => void;
    const t = load(["hints", "pageview", "lifecycle"], {
      before: (win) => {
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
      },
    });

    vi.advanceTimersByTime(50);
    expect(await t.records()).toEqual([]);

    // visibilitychange(hidden) alone keeps waiting for high-entropy hints.
    t.hide();
    expect(await t.records()).toEqual([]);

    // pagehide synchronously flushes the initial pageview before lifecycle emits leave.
    t.pagehide();
    const records = await t.records();
    expect(records.map((record) => record.kind)).toEqual(["pageview", "leave"]);
    expect(records[0]).toMatchObject({
      kind: "pageview",
      navigation: "initial",
      context: { uaClientHints: { mobile: false, platform: "macOS" } },
    });
    expect(records[1]).toMatchObject({
      kind: "leave",
      reason: "pagehide",
      visitId: records[0].visitId,
      durationMs: 50,
    });
    expect(t.sent.every((entry) => entry.init?.keepalive === true)).toBe(true);

    // Late hints resolution after unload must not emit a duplicate pageview.
    resolveHints({
      mobile: false,
      platform: "macOS",
      platformVersion: "15.0",
    });
    vi.advanceTimersByTime(300);
    await t.settle();
    expect(await t.records()).toHaveLength(2);
    await allValid(t);
  });

  it("drains flushed initial pageview and leave together in queue order with keepalive", async () => {
    let resolveHints!: (value: Record<string, unknown>) => void;
    const t = load(["hints", "pageview", "lifecycle", "queue"], {
      before: (win) => {
        Object.defineProperty(win.navigator, "userAgentData", {
          configurable: true,
          value: {
            mobile: true,
            platform: "Android",
            getHighEntropyValues: () =>
              new Promise((resolve) => {
                resolveHints = resolve;
              }),
          },
        });
      },
    });

    vi.advanceTimersByTime(60);
    t.pagehide();
    await t.settle();

    expect(t.sent).toHaveLength(1);
    expect(t.sent[0].init?.keepalive).toBe(true);
    const records = await t.records();
    expect(records.map((record) => record.kind)).toEqual(["pageview", "leave"]);
    expect(records[1].visitId).toBe(records[0].visitId);
    expect(records[1].durationMs).toBe(60);

    resolveHints({ mobile: true, platform: "Android", platformVersion: "15" });
    vi.advanceTimersByTime(300);
    await t.settle();
    expect(await t.records()).toHaveLength(2);
    await allValid(t);
  });

  it("still waits up to 200ms for high-entropy hints on normal visits and works when hints are absent", async () => {
    const withHints = load(["hints", "pageview", "lifecycle"], {
      before: (win) => {
        Object.defineProperty(win.navigator, "userAgentData", {
          configurable: true,
          value: {
            mobile: false,
            platform: "Windows",
            getHighEntropyValues: () => new Promise(() => {}),
          },
        });
      },
    });

    vi.advanceTimersByTime(199);
    await withHints.settle();
    expect(await withHints.records()).toEqual([]);

    vi.advanceTimersByTime(1);
    await withHints.settle();
    expect((await withHints.records()).map((r) => r.kind)).toEqual([
      "pageview",
    ]);

    const withoutHints = load(["hints", "pageview", "lifecycle"]);
    expect((await withoutHints.records()).map((r) => r.kind)).toEqual([
      "pageview",
    ]);
    withoutHints.pagehide();
    expect((await withoutHints.records()).map((r) => r.kind)).toEqual([
      "pageview",
      "leave",
    ]);
  });
});
