import { describe, expect, it } from "vitest";

import {
  HIDDEN_LEAVE_GRACE_MS,
  VISIT_TIMEOUT_MS,
  WS_PRESENCE_LEAVE_EVENT,
} from "@/lib/edge/ingest/constants";
import { MemoryIndexes } from "@/lib/edge/ingest/v2/indexes";
import type { CoreLine } from "@/lib/edge/ingest/v2/lines";
import { RealtimeIndex } from "@/lib/edge/ingest/v2/realtime-index";
import { LogDoRealtimeView } from "@/lib/edge/ingest/v2/realtime-view";
import { applyCoreLine } from "@/lib/edge/ingest/v2/reducer";
import {
  createReducerState,
  restoreReducerState,
  serializeReducerState,
} from "@/lib/edge/ingest/v2/state";
import {
  findVisitorCandidate,
  pruneVisitorCandidates,
  type VisitorCandidate,
} from "@/lib/edge/ingest/v2/visitor-index";
import type { NormalizedPageview } from "@/lib/edge/types";

const T = 1_000_000;

function pageview(
  visitId: string,
  overrides: Partial<NormalizedPageview> = {},
): NormalizedPageview {
  return {
    kind: "pageview",
    siteId: "site-1",
    visitId,
    visitorId: "visitor-1",
    sessionId: "session-1",
    previousVisitId: "",
    previousVisitStartedAt: null,
    startedAt: T,
    receivedAt: T,
    pathname: "/one",
    queryString: "",
    hashFragment: "",
    hostname: "example.com",
    title: "One",
    referrerUrl: "",
    referrerHost: "",
    utmSource: "",
    utmMedium: "",
    utmCampaign: "",
    utmTerm: "",
    utmContent: "",
    isEU: false,
    country: "US",
    region: "",
    regionCode: "",
    city: "",
    continent: "NA",
    latitude: null,
    longitude: null,
    postalCode: "",
    metroCode: "",
    timezone: "",
    asOrganization: "",
    uaRaw: "",
    browser: "",
    browserVersion: "",
    os: "",
    osVersion: "",
    deviceType: "desktop",
    screenWidth: null,
    screenHeight: null,
    language: "en",
    ...overrides,
  };
}

function pvLine(s: number, record: NormalizedPageview): CoreLine {
  return { s, t: record.receivedAt, k: "pv", r: record, w: 30 * 60_000 };
}

describe("LogDO deterministic reducer", () => {
  it("ignores duplicate pageviews before closing a route predecessor", () => {
    const state = createReducerState();
    applyCoreLine(state, pvLine(1, pageview("old")));
    const next = pageview("new", {
      startedAt: T + 1000,
      receivedAt: T + 1000,
      previousVisitId: "old",
      previousVisitStartedAt: T,
    });
    const first = applyCoreLine(state, pvLine(2, next));
    expect(first.frozen[0]).toMatchObject({
      visitId: "old",
      status: "complete",
      durationMs: 1000,
      durationSource: "server",
      exitReason: "route_change",
    });
    expect(first.effects.map((effect) => effect.kind)).toEqual([
      "visit_finalized",
      "duration_finalized",
      "pageview",
    ]);
    const duplicate = applyCoreLine(state, pvLine(3, next));
    expect(duplicate.changed).toBe(false);
    expect(duplicate.effects).toEqual([]);
    expect(state.sessions.get("session-1")?.pageCount).toBe(2);
  });

  it("keeps the newest session path when a pageview arrives late", () => {
    const state = createReducerState();
    applyCoreLine(
      state,
      pvLine(1, pageview("late", { startedAt: T + 200, pathname: "/new" })),
    );
    applyCoreLine(
      state,
      pvLine(2, pageview("early", { startedAt: T, pathname: "/old" })),
    );
    expect(state.sessions.get("session-1")).toMatchObject({
      pageCount: 2,
      lastPath: "/new",
      lastVisitId: "late",
      lastActivityAt: T + 200,
    });
  });

  it("rejects stale visibility and finishes hidden Visits at hiddenAt", () => {
    const state = createReducerState();
    applyCoreLine(state, pvLine(1, pageview("one")));
    applyCoreLine(state, {
      s: 2,
      t: T + 100,
      k: "vis",
      r: {
        kind: "visibility",
        siteId: "site-1",
        visitId: "one",
        visibilityState: "hidden",
        eventAt: T + 100,
        receivedAt: T + 100,
      },
    });
    const stale = applyCoreLine(state, {
      s: 3,
      t: T + 150,
      k: "vis",
      r: {
        kind: "visibility",
        siteId: "site-1",
        visitId: "one",
        visibilityState: "visible",
        eventAt: T + 50,
        receivedAt: T + 150,
      },
    });
    expect(stale.changed).toBe(false);
    expect(state.visits.get("one")?.status).toBe("hidden_pending");
    const fin: CoreLine = {
      s: 4,
      t: T + 100 + HIDDEN_LEAVE_GRACE_MS,
      k: "fin",
      ids: ["one"],
      cold: [],
      sess: [],
    };
    expect(applyCoreLine(state, fin).frozen[0]).toMatchObject({
      endedAt: T + 100,
      durationMs: 100,
      durationSource: "hidden",
      exitReason: "hidden_timeout",
    });
    expect(fin.fz).toHaveLength(1);
  });

  it("returns hidden Visits to open only within the grace window", () => {
    const state = createReducerState();
    applyCoreLine(state, pvLine(1, pageview("one")));
    applyCoreLine(state, {
      s: 2,
      t: T + 100,
      k: "vis",
      r: {
        kind: "visibility",
        siteId: "site-1",
        visitId: "one",
        visibilityState: "hidden",
        eventAt: T + 100,
        receivedAt: T + 100,
      },
    });
    const visible = applyCoreLine(state, {
      s: 3,
      t: T + 200,
      k: "vis",
      r: {
        kind: "visibility",
        siteId: "site-1",
        visitId: "one",
        visibilityState: "visible",
        eventAt: T + 200,
        receivedAt: T + 200,
      },
    });
    expect(visible.changed).toBe(true);
    expect(state.visits.get("one")?.status).toBe("open");
    const repeatedVisible = applyCoreLine(state, {
      s: 4,
      t: T + 300,
      k: "vis",
      r: {
        kind: "visibility",
        siteId: "site-1",
        visitId: "one",
        visibilityState: "visible",
        eventAt: T + 300,
        receivedAt: T + 300,
      },
    });
    expect(repeatedVisible.changed).toBe(true);
    expect(repeatedVisible.effects).toEqual([]);
    expect(state.visits.get("one")).toMatchObject({
      status: "open",
      visibilityAt: T + 300,
      lastSeq: 3,
    });
    expect(state.dirtyWatermark.get("one")).toBe(3);
    expect(state.openByVisitor.get("site-1\u0000visitor-1")).toBe(1);
    const duplicateVisible = applyCoreLine(state, {
      s: 5,
      t: T + 300,
      k: "vis",
      r: {
        kind: "visibility",
        siteId: "site-1",
        visitId: "one",
        visibilityState: "visible",
        eventAt: T + 300,
        receivedAt: T + 300,
      },
    });
    expect(duplicateVisible.changed).toBe(false);
    expect(duplicateVisible.effects).toEqual([]);
  });

  it("records legacy visible watermarks on open visits to block delayed hidden beacons", () => {
    const state = createReducerState();
    applyCoreLine(state, pvLine(1, pageview("one")));
    const visible = applyCoreLine(state, {
      s: 2,
      t: T + 300,
      k: "vis",
      r: {
        kind: "visibility",
        siteId: "site-1",
        visitId: "one",
        visibilityState: "visible",
        eventAt: T + 300,
        receivedAt: T + 300,
      },
    });
    expect(visible.changed).toBe(true);
    expect(visible.effects).toEqual([]);
    expect(state.visits.get("one")).toMatchObject({
      status: "open",
      visibilityAt: T + 300,
      lastSeq: 1,
    });
    expect(state.dirtyWatermark.get("one")).toBe(1);
    expect(state.openByVisitor.get("site-1\u0000visitor-1")).toBe(1);

    const staleHidden = applyCoreLine(state, {
      s: 3,
      t: T + 350,
      k: "vis",
      r: {
        kind: "visibility",
        siteId: "site-1",
        visitId: "one",
        visibilityState: "hidden",
        eventAt: T + 200,
        receivedAt: T + 350,
      },
    });
    expect(staleHidden.changed).toBe(false);
    expect(staleHidden.effects).toEqual([]);
    expect(state.visits.get("one")?.status).toBe("open");
    expect(state.visits.get("one")?.hiddenAt).toBeNull();
  });

  it("records revisioned visible watermarks on open visits, handles clock skew, and preserves presence counts", () => {
    const state = createReducerState();
    applyCoreLine(state, pvLine(1, pageview("one")));

    const visibleRev2 = applyCoreLine(state, {
      s: 2,
      t: T + 300,
      k: "vis",
      r: {
        kind: "visibility",
        siteId: "site-1",
        visitId: "one",
        revision: 2,
        visibilityState: "visible",
        eventAt: T + 300,
        receivedAt: T + 300,
      },
    });
    expect(visibleRev2.changed).toBe(true);
    expect(visibleRev2.effects).toEqual([]);
    expect(state.visits.get("one")).toMatchObject({
      status: "open",
      visibilityAt: T + 300,
      lastSeq: 1,
      revisions: { vis: 2 },
    });
    expect(state.dirtyWatermark.get("one")).toBe(1);
    expect(state.openByVisitor.get("site-1\u0000visitor-1")).toBe(1);

    // Higher revision with earlier eventAt (clock skew) advances revision and keeps visibilityAt monotonic.
    const skewedRev3 = applyCoreLine(state, {
      s: 3,
      t: T + 320,
      k: "vis",
      r: {
        kind: "visibility",
        siteId: "site-1",
        visitId: "one",
        revision: 3,
        visibilityState: "visible",
        eventAt: T + 250,
        receivedAt: T + 320,
      },
    });
    expect(skewedRev3.changed).toBe(true);
    expect(skewedRev3.effects).toEqual([]);
    expect(state.visits.get("one")).toMatchObject({
      status: "open",
      visibilityAt: T + 300,
      lastSeq: 1,
      revisions: { vis: 3 },
    });

    // Delayed older hidden revision is blocked even with a newer timestamp.
    const delayedHiddenRev1 = applyCoreLine(state, {
      s: 4,
      t: T + 400,
      k: "vis",
      r: {
        kind: "visibility",
        siteId: "site-1",
        visitId: "one",
        revision: 1,
        visibilityState: "hidden",
        eventAt: T + 400,
        receivedAt: T + 400,
      },
    });
    expect(delayedHiddenRev1.changed).toBe(false);
    expect(state.visits.get("one")?.status).toBe("open");

    // Duplicate revision is rejected even with a newer timestamp.
    const dupRev3 = applyCoreLine(state, {
      s: 5,
      t: T + 500,
      k: "vis",
      r: {
        kind: "visibility",
        siteId: "site-1",
        visitId: "one",
        revision: 3,
        visibilityState: "visible",
        eventAt: T + 500,
        receivedAt: T + 500,
      },
    });
    expect(dupRev3.changed).toBe(false);

    // Finalizing the open visit still emits presence_leave (openByVisitor was never double-counted).
    const leave = applyCoreLine(state, {
      s: 6,
      t: T + 600,
      k: "leave",
      r: {
        kind: "leave",
        siteId: "site-1",
        visitId: "one",
        performanceVisitId: "one",
        receivedAt: T + 600,
        leaveAt: T + 600,
        durationMs: null,
        exitReason: "pagehide",
        performance: null,
      },
    });
    expect(leave.effects.map((effect) => effect.kind)).toContain(
      "presence_leave",
    );
    expect(state.openByVisitor.size).toBe(0);
  });

  it("allows higher-revision state transitions under backward clock skew while enforcing legacy, stale, duplicate, and grace controls", () => {
    const state = createReducerState();
    applyCoreLine(state, pvLine(1, pageview("one")));

    // Open visit receives visible revision 2 at T+300 (watermark-only).
    const visibleRev2 = applyCoreLine(state, {
      s: 2,
      t: T + 300,
      k: "vis",
      r: {
        kind: "visibility",
        siteId: "site-1",
        visitId: "one",
        revision: 2,
        visibilityState: "visible",
        eventAt: T + 300,
        receivedAt: T + 300,
      },
    });
    expect(visibleRev2.changed).toBe(true);
    expect(visibleRev2.effects).toEqual([]);
    expect(state.visits.get("one")).toMatchObject({
      status: "open",
      visibilityAt: T + 300,
      hiddenAt: null,
      lastSeq: 1,
      revisions: { vis: 2 },
    });
    expect(state.openByVisitor.get("site-1\u0000visitor-1")).toBe(1);

    // Clock moves backward: hidden revision 3 arrives at T+250 (received later at T+350).
    // Higher revision must override backward clock skew for genuine open -> hidden_pending transition.
    const hiddenRev3 = applyCoreLine(state, {
      s: 3,
      t: T + 350,
      k: "vis",
      r: {
        kind: "visibility",
        siteId: "site-1",
        visitId: "one",
        revision: 3,
        visibilityState: "hidden",
        eventAt: T + 250,
        receivedAt: T + 350,
      },
    });
    expect(hiddenRev3.changed).toBe(true);
    expect(hiddenRev3.effects).toEqual([
      {
        kind: "visibility",
        visitId: "one",
        eventAt: T + 250,
        state: "hidden",
      },
    ]);
    expect(state.visits.get("one")).toMatchObject({
      status: "hidden_pending",
      hiddenAt: T + 250,
      visibilityAt: T + 300,
      lastSeq: 3,
      revisions: { vis: 3 },
    });
    expect(state.openByVisitor.size).toBe(0);

    // Controls: stale revision, duplicate revision, and stale legacy (no revision) are all rejected.
    const staleRev2 = applyCoreLine(state, {
      s: 4,
      t: T + 360,
      k: "vis",
      r: {
        kind: "visibility",
        siteId: "site-1",
        visitId: "one",
        revision: 2,
        visibilityState: "visible",
        eventAt: T + 310,
        receivedAt: T + 360,
      },
    });
    expect(staleRev2.changed).toBe(false);

    const dupRev3 = applyCoreLine(state, {
      s: 5,
      t: T + 370,
      k: "vis",
      r: {
        kind: "visibility",
        siteId: "site-1",
        visitId: "one",
        revision: 3,
        visibilityState: "hidden",
        eventAt: T + 400,
        receivedAt: T + 370,
      },
    });
    expect(dupRev3.changed).toBe(false);

    const staleLegacy = applyCoreLine(state, {
      s: 6,
      t: T + 380,
      k: "vis",
      r: {
        kind: "visibility",
        siteId: "site-1",
        visitId: "one",
        visibilityState: "visible",
        eventAt: T + 275,
        receivedAt: T + 380,
      },
    });
    expect(staleLegacy.changed).toBe(false);

    // Grace window is still enforced even when revision advances.
    const pastGraceRev4 = applyCoreLine(state, {
      s: 7,
      t: T + 250 + HIDDEN_LEAVE_GRACE_MS + 100,
      k: "vis",
      r: {
        kind: "visibility",
        siteId: "site-1",
        visitId: "one",
        revision: 4,
        visibilityState: "visible",
        eventAt: T + 250 + HIDDEN_LEAVE_GRACE_MS + 1,
        receivedAt: T + 250 + HIDDEN_LEAVE_GRACE_MS + 100,
      },
    });
    expect(pastGraceRev4.changed).toBe(false);
    expect(state.visits.get("one")?.status).toBe("hidden_pending");

    // Higher revision returning to visible within grace (even with backward clock skew) succeeds.
    const visibleRev4 = applyCoreLine(state, {
      s: 8,
      t: T + 390,
      k: "vis",
      r: {
        kind: "visibility",
        siteId: "site-1",
        visitId: "one",
        revision: 4,
        visibilityState: "visible",
        eventAt: T + 240,
        receivedAt: T + 390,
      },
    });
    expect(visibleRev4.changed).toBe(true);
    expect(state.visits.get("one")).toMatchObject({
      status: "open",
      hiddenAt: null,
      visibilityAt: T + 300,
      revisions: { vis: 4 },
    });
    expect(state.openByVisitor.get("site-1\u0000visitor-1")).toBe(1);

    // Legacy control: without revisions, visible at T+300 still rejects hidden at T+250.
    applyCoreLine(state, pvLine(9, pageview("legacy", { visitorId: "v-leg" })));
    const legacyVisible = applyCoreLine(state, {
      s: 10,
      t: T + 300,
      k: "vis",
      r: {
        kind: "visibility",
        siteId: "site-1",
        visitId: "legacy",
        visibilityState: "visible",
        eventAt: T + 300,
        receivedAt: T + 300,
      },
    });
    expect(legacyVisible.changed).toBe(true);
    const legacyHiddenSkew = applyCoreLine(state, {
      s: 11,
      t: T + 350,
      k: "vis",
      r: {
        kind: "visibility",
        siteId: "site-1",
        visitId: "legacy",
        visibilityState: "hidden",
        eventAt: T + 250,
        receivedAt: T + 350,
      },
    });
    expect(legacyHiddenSkew.changed).toBe(false);
    expect(state.visits.get("legacy")?.status).toBe("open");
  });

  it("persists newer same-state hidden watermarks without resetting hiddenAt, duration, or presence side effects", () => {
    const state = createReducerState();
    applyCoreLine(state, pvLine(1, pageview("one")));

    // Arrive hidden r2 @ T+300.
    const hiddenRev2 = applyCoreLine(state, {
      s: 2,
      t: T + 300,
      k: "vis",
      r: {
        kind: "visibility",
        siteId: "site-1",
        visitId: "one",
        revision: 2,
        visibilityState: "hidden",
        eventAt: T + 300,
        receivedAt: T + 300,
      },
    });
    expect(hiddenRev2.changed).toBe(true);
    expect(state.visits.get("one")).toMatchObject({
      status: "hidden_pending",
      hiddenAt: T + 300,
      lastActivityAt: T + 300,
      visibilityAt: T + 300,
      lastSeq: 2,
      revisions: { vis: 2 },
    });
    expect(state.dirtyWatermark.get("one")).toBe(2);
    expect(state.openByVisitor.size).toBe(0);

    // Arrive same-state hidden r4 @ T+250 (clock skew / eventAt <= lastActivityAt).
    // Must persist revisions.vis = 4 without resetting hiddenAt, lastActivityAt, lastSeq, or emitting effects.
    const hiddenRev4 = applyCoreLine(state, {
      s: 3,
      t: T + 350,
      k: "vis",
      r: {
        kind: "visibility",
        siteId: "site-1",
        visitId: "one",
        revision: 4,
        visibilityState: "hidden",
        eventAt: T + 250,
        receivedAt: T + 350,
      },
    });
    expect(hiddenRev4.changed).toBe(true);
    expect(hiddenRev4.effects).toEqual([]);
    expect(state.visits.get("one")).toMatchObject({
      status: "hidden_pending",
      hiddenAt: T + 300,
      lastActivityAt: T + 300,
      visibilityAt: T + 300,
      lastSeq: 2,
      revisions: { vis: 4 },
    });
    expect(state.dirtyWatermark.get("one")).toBe(2);
    expect(state.openByVisitor.size).toBe(0);

    // Delayed visible r3 @ T+240 must be rejected because r3 < stored r4.
    const delayedVisibleRev3 = applyCoreLine(state, {
      s: 4,
      t: T + 400,
      k: "vis",
      r: {
        kind: "visibility",
        siteId: "site-1",
        visitId: "one",
        revision: 3,
        visibilityState: "visible",
        eventAt: T + 240,
        receivedAt: T + 400,
      },
    });
    expect(delayedVisibleRev3.changed).toBe(false);
    expect(delayedVisibleRev3.effects).toEqual([]);
    expect(state.visits.get("one")).toMatchObject({
      status: "hidden_pending",
      hiddenAt: T + 300,
      lastActivityAt: T + 300,
      visibilityAt: T + 300,
      revisions: { vis: 4 },
    });
    expect(state.openByVisitor.size).toBe(0);

    // Duplicate hidden r4 is rejected.
    const dupHiddenRev4 = applyCoreLine(state, {
      s: 5,
      t: T + 410,
      k: "vis",
      r: {
        kind: "visibility",
        siteId: "site-1",
        visitId: "one",
        revision: 4,
        visibilityState: "hidden",
        eventAt: T + 500,
        receivedAt: T + 410,
      },
    });
    expect(dupHiddenRev4.changed).toBe(false);

    // Grace window remains anchored at original hiddenAt (T+300), not r4's T+250.
    const pastGraceRev5 = applyCoreLine(state, {
      s: 6,
      t: T + 300 + HIDDEN_LEAVE_GRACE_MS + 10,
      k: "vis",
      r: {
        kind: "visibility",
        siteId: "site-1",
        visitId: "one",
        revision: 5,
        visibilityState: "visible",
        eventAt: T + 300 + HIDDEN_LEAVE_GRACE_MS + 1,
        receivedAt: T + 300 + HIDDEN_LEAVE_GRACE_MS + 10,
      },
    });
    expect(pastGraceRev5.changed).toBe(false);
    expect(state.visits.get("one")?.status).toBe("hidden_pending");

    // Late leave beyond grace finalizes at original hiddenAt (T+300), preserving duration = 300ms.
    const leave = applyCoreLine(state, {
      s: 7,
      t: T + 300 + HIDDEN_LEAVE_GRACE_MS + 1_000,
      k: "leave",
      r: {
        kind: "leave",
        siteId: "site-1",
        visitId: "one",
        performanceVisitId: "one",
        receivedAt: T + 300 + HIDDEN_LEAVE_GRACE_MS + 1_000,
        leaveAt: T + 300 + HIDDEN_LEAVE_GRACE_MS + 1_000,
        durationMs: null,
        exitReason: "pagehide",
        performance: null,
      },
    });
    expect(leave.changed).toBe(true);
    expect(state.visits.get("one")).toMatchObject({
      status: "complete",
      endedAt: T + 300,
      durationMs: 300,
      durationSource: "hidden",
      exitReason: "hidden_timeout",
    });
    expect(state.openByVisitor.size).toBe(0);

    // Legacy controls: duplicate and older same-state hidden are rejected; newer forward hidden preserves hiddenAt.
    applyCoreLine(state, pvLine(8, pageview("legacy", { visitorId: "v-leg" })));
    applyCoreLine(state, {
      s: 9,
      t: T + 300,
      k: "vis",
      r: {
        kind: "visibility",
        siteId: "site-1",
        visitId: "legacy",
        visibilityState: "hidden",
        eventAt: T + 300,
        receivedAt: T + 300,
      },
    });
    const legacyDupHidden = applyCoreLine(state, {
      s: 10,
      t: T + 310,
      k: "vis",
      r: {
        kind: "visibility",
        siteId: "site-1",
        visitId: "legacy",
        visibilityState: "hidden",
        eventAt: T + 300,
        receivedAt: T + 310,
      },
    });
    expect(legacyDupHidden.changed).toBe(false);
    const legacyOlderHidden = applyCoreLine(state, {
      s: 11,
      t: T + 320,
      k: "vis",
      r: {
        kind: "visibility",
        siteId: "site-1",
        visitId: "legacy",
        visibilityState: "hidden",
        eventAt: T + 250,
        receivedAt: T + 320,
      },
    });
    expect(legacyOlderHidden.changed).toBe(false);
    const legacyForwardHidden = applyCoreLine(state, {
      s: 12,
      t: T + 400,
      k: "vis",
      r: {
        kind: "visibility",
        siteId: "site-1",
        visitId: "legacy",
        visibilityState: "hidden",
        eventAt: T + 400,
        receivedAt: T + 400,
      },
    });
    expect(legacyForwardHidden.changed).toBe(true);
    expect(state.visits.get("legacy")).toMatchObject({
      status: "hidden_pending",
      hiddenAt: T + 300,
      lastActivityAt: T + 400,
      visibilityAt: T + 400,
    });
  });

  it("uses hiddenAt for a late leave beyond the hidden grace window", () => {
    const state = createReducerState();
    applyCoreLine(state, pvLine(1, pageview("one")));
    applyCoreLine(state, {
      s: 2,
      t: T + 100,
      k: "vis",
      r: {
        kind: "visibility",
        siteId: "site-1",
        visitId: "one",
        visibilityState: "hidden",
        eventAt: T + 100,
        receivedAt: T + 100,
      },
    });
    const result = applyCoreLine(state, {
      s: 3,
      t: T + HIDDEN_LEAVE_GRACE_MS + 200,
      k: "leave",
      r: {
        kind: "leave",
        siteId: "site-1",
        visitId: "one",
        performanceVisitId: "one",
        receivedAt: T + HIDDEN_LEAVE_GRACE_MS + 200,
        leaveAt: T + HIDDEN_LEAVE_GRACE_MS + 200,
        durationMs: 999,
        exitReason: "pagehide",
        performance: null,
      },
    });
    expect(result.frozen[0]).toMatchObject({
      endedAt: T + 100,
      durationMs: 100,
      durationSource: "hidden",
      exitReason: "hidden_timeout",
    });
  });

  it("ignores client duration and replaces the complete performance group", () => {
    const state = createReducerState();
    applyCoreLine(state, pvLine(1, pageview("one")));
    applyCoreLine(
      state,
      pvLine(2, pageview("perf-target", { sessionId: "session-2" })),
    );
    const result = applyCoreLine(state, {
      s: 3,
      t: T + 500,
      k: "leave",
      r: {
        kind: "leave",
        siteId: "site-1",
        visitId: "one",
        performanceVisitId: "perf-target",
        receivedAt: T + 500,
        leaveAt: T + 500,
        durationMs: 999_999,
        exitReason: "pagehide",
        performance: { ttfb: 1, fcp: 2, lcp: 3, cls: 4, inp: 5 },
      },
    });
    expect(result.frozen[0]?.durationMs).toBe(500);
    expect(state.visits.get("perf-target")).toMatchObject({
      perfTtfbMs: 1,
      perfFcpMs: 2,
      perfLcpMs: 3,
      perfCls: 4,
      perfInpMs: 5,
    });
    const partial = applyCoreLine(state, {
      s: 4,
      t: T + 600,
      k: "leave",
      r: {
        kind: "leave",
        siteId: "site-1",
        visitId: "missing",
        performanceVisitId: "perf-target",
        receivedAt: T + 600,
        leaveAt: T + 600,
        durationMs: null,
        exitReason: "pagehide",
        performance: { lcp: 123 },
      },
    });
    expect(partial.changed).toBe(true);
    expect(state.visits.get("perf-target")).toMatchObject({
      perfTtfbMs: null,
      perfFcpMs: null,
      perfLcpMs: 123,
      perfCls: null,
      perfInpMs: null,
    });
    expect(result.effects.map((effect) => effect.kind)).toContain(
      "duration_finalized",
    );
  });

  it("keeps multi-tab presence counts through checkpoint restore", () => {
    const state = createReducerState();
    applyCoreLine(state, pvLine(1, pageview("one")));
    applyCoreLine(
      state,
      pvLine(2, pageview("two", { sessionId: "session-2" })),
    );
    const recovered = restoreReducerState(serializeReducerState(state));
    expect(recovered.openByVisitor.get("site-1\u0000visitor-1")).toBe(2);
    const leave = (s: number, visitId: string): CoreLine => ({
      s,
      t: T + s,
      k: "leave",
      r: {
        kind: "leave",
        siteId: "site-1",
        visitId,
        performanceVisitId: visitId,
        receivedAt: T + s,
        leaveAt: T + s,
        durationMs: null,
        exitReason: "pagehide",
        performance: null,
      },
    });
    expect(
      applyCoreLine(recovered, leave(3, "one")).effects.map(
        (effect) => effect.kind,
      ),
    ).not.toContain("presence_leave");
    expect(recovered.openByVisitor.get("site-1\u0000visitor-1")).toBe(1);
    expect(
      applyCoreLine(recovered, leave(4, "two")).effects.map(
        (effect) => effect.kind,
      ),
    ).toContain("presence_leave");
    expect(recovered.openByVisitor.size).toBe(0);
  });

  it("times out at detection time with a null duration and ends sessions", () => {
    const state = createReducerState();
    applyCoreLine(state, pvLine(1, pageview("one")));
    const now = T + VISIT_TIMEOUT_MS + 1;
    const result = applyCoreLine(state, {
      s: 2,
      t: now,
      k: "fin",
      ids: ["one"],
      cold: [],
      sess: ["session-1"],
    });
    expect(result.frozen[0]).toMatchObject({
      status: "timeout",
      endedAt: now,
      durationMs: null,
      durationSource: "timeout",
      exitReason: "timeout",
    });
    expect(result.effects.map((effect) => effect.kind)).toEqual([
      "visit_finalized",
      "presence_leave",
      "session_ended",
    ]);
    expect(state.sessions.size).toBe(0);
  });

  it("retains unknown identify and event dependencies and emits deferred event on pageview", () => {
    const state = createReducerState();
    const identify = applyCoreLine(state, {
      s: 1,
      t: T,
      k: "id",
      r: {
        kind: "identify",
        siteId: "site-1",
        visitId: "late",
        userId: "u1",
        userName: "",
        receivedAt: T,
      },
    });
    expect(identify.effects).toEqual([
      { kind: "identify", visitId: "late", known: false },
    ]);
    const event = applyCoreLine(state, {
      s: 2,
      t: T,
      k: "ev",
      r: {
        siteId: "site-1",
        visitId: "late",
        eventId: "event-1",
        eventName: "signup",
        eventDataJson: "{}",
        sequence: 0,
        occurredAt: T,
        receivedAt: T,
        userId: "",
        source: "browser",
        sessionId: null,
        visitorId: null,
      },
    });
    expect(event.waitingForVisit).toBe(true);
    expect(event.effects).toEqual([]);
    const arrival = applyCoreLine(state, pvLine(3, pageview("late")));
    expect(arrival.effects.map((effect) => effect.kind)).toEqual(["pageview"]);
    expect(state.events.get("event-1")?.waitingForVisit).toBe(false);
    expect(state.visits.get("late")?.userId).toBe("u1");
    expect(state.pendingIdentitiesByVisit.has("late")).toBe(false);
    expect(
      [...state.dependencies.values()].map(
        (dependency) => dependency.nextDueAt,
      ),
    ).toEqual([T, T]);
  });

  it("retains only the latest pending performance group when its Visit arrives", () => {
    const state = createReducerState();
    applyCoreLine(state, {
      s: 1,
      t: T,
      k: "leave",
      r: {
        kind: "leave",
        siteId: "site-1",
        visitId: "missing",
        performanceVisitId: "late",
        receivedAt: T,
        leaveAt: T,
        durationMs: null,
        exitReason: "pagehide",
        performance: { lcp: 123 },
      },
    });
    applyCoreLine(state, {
      s: 2,
      t: T + 1,
      k: "leave",
      r: {
        kind: "leave",
        siteId: "site-1",
        visitId: "missing",
        performanceVisitId: "late",
        receivedAt: T + 1,
        leaveAt: T + 1,
        durationMs: null,
        exitReason: "pagehide",
        performance: { fcp: 456 },
      },
    });
    expect(state.dependencies.get("performance\u0000late")?.seq).toBe(2);
    applyCoreLine(state, pvLine(3, pageview("late")));
    expect(state.visits.get("late")).toMatchObject({
      perfLcpMs: null,
      perfFcpMs: 456,
    });
    expect(state.pendingPerformanceByVisit.has("late")).toBe(false);
    expect(state.dependencies.get("performance\u0000late")?.nextDueAt).toBe(T);
  });

  it("orders equal-time realtime candidates like V1 special-event and source priority", () => {
    const state = createReducerState();
    const lines: CoreLine[] = [];
    const append = (line: CoreLine) => {
      lines.push(line);
      applyCoreLine(state, line);
    };
    const first = pageview("page-z", { startedAt: T, receivedAt: T });
    const second = pageview("page-a", {
      startedAt: T,
      receivedAt: T,
      sessionId: "session-a",
    });
    const leaving = pageview("page-leave", {
      startedAt: T,
      receivedAt: T,
      sessionId: "session-leave",
    });
    append(pvLine(1, first));
    append(pvLine(2, second));
    append(pvLine(3, leaving));
    const record = (eventId: string, eventName: string) => ({
      siteId: "site-1",
      visitId: "page-z",
      eventId,
      eventName,
      eventDataJson: "{}",
      occurredAt: T,
      receivedAt: T,
      sequence: 0,
      userId: "",
      source: "browser" as const,
      sessionId: null,
      visitorId: null,
    });
    append({ s: 4, t: T, k: "ev", r: record("z-normal", "purchase") });
    append({ s: 5, t: T, k: "ev", r: record("a-normal", "signup") });
    append({
      s: 6,
      t: T,
      k: "ev",
      r: record("a-special", WS_PRESENCE_LEAVE_EVENT),
    });
    append({
      s: 7,
      t: T,
      k: "leave",
      r: {
        kind: "leave",
        siteId: "site-1",
        visitId: "page-leave",
        performanceVisitId: "page-leave",
        receivedAt: T,
        leaveAt: T,
        durationMs: null,
        exitReason: "pagehide",
        performance: null,
      },
    });

    const index = new RealtimeIndex(state);
    const storage = {} as ConstructorParameters<typeof LogDoRealtimeView>[0];
    const view = new LogDoRealtimeView(storage, state, index);
    for (const line of lines) view.context.remember(line);

    expect(view.events(T, T).map((entry) => entry.id)).toEqual([
      "page-z",
      "page-a",
      "page-leave",
      "z-normal",
      "a-normal",
      "a-special",
      "leave:page-leave",
    ]);
  });

  it("deduplicates events, advances only open Visits, and never extends the session", () => {
    const state = createReducerState();
    applyCoreLine(state, pvLine(1, pageview("one")));
    const eventRecord = {
      siteId: "site-1",
      visitId: "one",
      eventId: "event-1",
      eventName: "click",
      eventDataJson: "{}",
      sequence: 0,
      occurredAt: T + 100,
      receivedAt: T + 100,
      userId: "",
      source: "browser" as const,
      sessionId: null,
      visitorId: null,
    };
    const first = applyCoreLine(state, {
      s: 2,
      t: T + 100,
      k: "ev",
      r: eventRecord,
    });
    expect(first.effects.map((effect) => effect.kind)).toEqual(["event"]);
    expect(state.visits.get("one")?.lastActivityAt).toBe(T + 100);
    expect(state.sessions.get("session-1")?.lastActivityAt).toBe(T);
    const repeated = applyCoreLine(state, {
      s: 3,
      t: T + 101,
      k: "ev",
      r: eventRecord,
    });
    expect(repeated.changed).toBe(false);
    applyCoreLine(state, {
      s: 4,
      t: T + 200,
      k: "vis",
      r: {
        kind: "visibility",
        siteId: "site-1",
        visitId: "one",
        visibilityState: "hidden",
        eventAt: T + 200,
        receivedAt: T + 200,
      },
    });
    applyCoreLine(state, {
      s: 5,
      t: T + 300,
      k: "ev",
      r: { ...eventRecord, eventId: "event-2", occurredAt: T + 300 },
    });
    expect(state.visits.get("one")?.lastActivityAt).toBe(T + 200);
    expect(state.sessions.get("session-1")?.lastActivityAt).toBe(T);
  });

  it("replays to identical state and rejects a changed frozen terminal row", () => {
    const first = createReducerState();
    const lines: CoreLine[] = [
      pvLine(1, pageview("one")),
      {
        s: 2,
        t: T + 200,
        k: "leave",
        r: {
          kind: "leave",
          siteId: "site-1",
          visitId: "one",
          performanceVisitId: "one",
          receivedAt: T + 200,
          leaveAt: T + 200,
          durationMs: null,
          exitReason: "pagehide",
          performance: null,
        },
      },
    ];
    for (const line of lines) applyCoreLine(first, line);
    const second = createReducerState();
    for (const line of structuredClone(lines)) applyCoreLine(second, line);
    expect(serializeReducerState(second)).toEqual(serializeReducerState(first));
    expect(restoreReducerState(serializeReducerState(first))).toEqual(first);
    const corrupted = structuredClone(lines);
    corrupted[1]!.fz![0]!.durationMs = 999;
    const third = createReducerState();
    applyCoreLine(third, corrupted[0]!);
    expect(() => applyCoreLine(third, corrupted[1]!)).toThrow(
      "Frozen Visit mismatch",
    );
  });
});

describe("LogDO visitor index", () => {
  const base: VisitorCandidate = {
    siteId: "site-1",
    visitorId: "visitor-1",
    visitId: "old",
    sessionId: "session-local",
    status: "open",
    lastActivityAt: T,
    startedAt: T - 100,
    hostname: "example.com",
    pathname: "/one",
    queryString: "",
    hashFragment: "",
    source: "local",
  };

  it("checkpoints imported D1-only candidates through a restart", () => {
    const state = createReducerState();
    new MemoryIndexes(state, [{ ...base, source: "persisted" }]);
    expect(state.detachedVisitorCandidates.size).toBe(1);
    const recovered = restoreReducerState(serializeReducerState(state));
    const indexes = new MemoryIndexes(recovered);
    expect(
      indexes.findVisitor({
        siteId: "site-1",
        visitorId: "visitor-1",
        visitId: "new",
        startedAt: T + 23 * 60 * 60_000,
        sessionWindowMs: 1440 * 60_000,
      })?.candidate.visitId,
    ).toBe("old");
    indexes.apply({
      s: 1,
      t: T + 25 * 60 * 60_000,
      k: "fin",
      ids: [],
      cold: [],
      sess: [],
    });
    expect(recovered.detachedVisitorCandidates.size).toBe(0);
  });

  it("retains an acknowledged Visit candidate as persisted after hot cleanup", () => {
    const state = createReducerState();
    const indexes = new MemoryIndexes(state);
    indexes.apply(pvLine(1, pageview("one")));
    state.visits.delete("one");
    indexes.syncVisit("one");
    expect(state.detachedVisitorCandidates.get("one")?.source).toBe(
      "persisted",
    );
    const recovered = restoreReducerState(serializeReducerState(state));
    expect(
      new MemoryIndexes(recovered).findVisitor({
        siteId: "site-1",
        visitorId: "visitor-1",
        visitId: "next",
        startedAt: T + 23 * 60 * 60_000,
        sessionWindowMs: 1440 * 60_000,
      })?.candidate.visitId,
    ).toBe("one");
  });

  it("keeps the newest candidate through repeated migration and heap rebuild", () => {
    const state = createReducerState();
    const imported = Array.from({ length: 40 }, (_, index) => ({
      ...base,
      lastActivityAt: T + index * 1000,
      source: "persisted" as const,
    }));
    const indexes = new MemoryIndexes(state, imported);
    indexes.apply({
      s: 1,
      t: T + 40_000,
      k: "fin",
      ids: [],
      cold: [],
      sess: [],
    });
    expect(state.detachedVisitorCandidates.get("old")?.lastActivityAt).toBe(
      T + 39_000,
    );
    indexes.apply({
      s: 2,
      t: T + 25 * 60 * 60_000,
      k: "fin",
      ids: [],
      cold: [],
      sess: [],
    });
    expect(state.detachedVisitorCandidates.size).toBe(0);
  });

  it("preserves V1 local-first matching even when a D1 candidate scores better", () => {
    const match = findVisitorCandidate(
      [
        base,
        {
          ...base,
          source: "persisted",
          visitId: "persisted",
          sessionId: "session-persisted",
          pathname: "/best",
          lastActivityAt: T + 100,
        },
      ],
      {
        siteId: "site-1",
        visitorId: "visitor-1",
        visitId: "new",
        startedAt: T + 200,
        sessionWindowMs: 30 * 60_000,
        routePreviousHostname: "example.com",
        routePreviousPathname: "/best",
      },
    );
    expect(match?.candidate.visitId).toBe("old");
  });

  it("keeps a 1440-minute candidate for a legitimately late pageview", () => {
    const window = 1440 * 60_000;
    const receivedAt = T + window + 10_000;
    const state = createReducerState();
    const indexes = new MemoryIndexes(state, [
      { ...base, source: "persisted" },
    ]);
    indexes.apply({
      k: "fin",
      s: 1,
      t: receivedAt,
      ids: [],
      cold: [],
      sess: [],
    });
    const query = {
      siteId: base.siteId,
      visitorId: base.visitorId,
      visitId: "late",
      startedAt: receivedAt - 20_000,
      sessionWindowMs: window,
    };
    expect(indexes.findVisitor(query)?.candidate.sessionId).toBe(
      base.sessionId,
    );
    indexes.apply({
      k: "fin",
      s: 2,
      t: receivedAt + 30_000,
      ids: [],
      cold: [],
      sess: [],
    });
    expect(state.detachedVisitorCandidates.size).toBe(0);
  });

  it("scores exact route, compatible partial route and preserves a 1440-minute window", () => {
    const query = {
      siteId: "site-1",
      visitorId: "visitor-1",
      visitId: "new",
      startedAt: T + 23 * 60 * 60_000,
      sessionWindowMs: 1440 * 60_000,
      routePreviousHostname: "example.com",
      routePreviousPathname: "/one",
      routePreviousQueryString: "?a=1",
    };
    expect(findVisitorCandidate([base], query)?.routeMatch).toBe(1);
    expect(
      findVisitorCandidate([{ ...base, queryString: "?a=1" }], query)
        ?.routeMatch,
    ).toBe(2);
    expect(
      pruneVisitorCandidates(
        [base],
        T + 23 * 60 * 60_000,
        query.sessionWindowMs,
      ),
    ).toHaveLength(1);
    expect(
      pruneVisitorCandidates(
        [base],
        T + 25 * 60 * 60_000,
        query.sessionWindowMs,
      ),
    ).toHaveLength(0);
  });
});

describe("LogDO memory indexes", () => {
  it("promotes and collapses singleton visitor groups while preserving tie order and exclusion", () => {
    const state = createReducerState();
    const indexes = new MemoryIndexes(state);
    indexes.apply(pvLine(1, pageview("one")));
    const query = {
      siteId: "site-1",
      visitorId: "visitor-1",
      visitId: "next",
      startedAt: T + 1000,
      sessionWindowMs: 30 * 60_000,
    };
    expect(indexes.findVisitor(query)?.candidate.visitId).toBe("one");
    indexes.apply(pvLine(2, pageview("two")));
    expect(indexes.diagnostics().visitorGroups).toBe(1);
    expect(indexes.findVisitor(query)?.candidate.visitId).toBe("one");
    expect(
      indexes.findVisitor({ ...query, visitId: "one" })?.candidate.visitId,
    ).toBe("two");
    // Normal Visit removal leaves a detached candidate. Reclaim it through
    // the same index method used by durable retention.
    state.visits.delete("one");
    indexes.syncVisit("one");
    expect(indexes.findVisitor(query)?.candidate.visitId).toBe("two");
    indexes.removeDetachedCandidate("one");
    expect(indexes.diagnostics().visitorGroups).toBe(1);
    expect(indexes.findVisitor(query)?.candidate.visitId).toBe("two");
    state.visits.delete("two");
    indexes.syncVisit("two");
    indexes.removeDetachedCandidate("two");
    expect(indexes.diagnostics()).toMatchObject({
      visitorGroups: 0,
      detachedVersions: 0,
      detachedHeap: 0,
      visitVersions: 0,
      visitHeap: 0,
      idleHeap: 0,
      overflowIdleHeap: 0,
    });
    expect(indexes.findVisitor(query)).toBeNull();
    // Reuse an ID after the last candidate was reclaimed.
    indexes.apply(pvLine(3, pageview("one")));
    expect(indexes.findVisitor(query)?.candidate.visitId).toBe("one");
    expect(indexes.diagnostics().visitHeap).toBe(1);
  });

  it("rebuilds stale lifecycle and idle heaps after repeated activity", () => {
    const state = createReducerState();
    const indexes = new MemoryIndexes(state);
    indexes.apply(pvLine(1, pageview("one")));
    for (let s = 2; s <= 80; s += 1) {
      indexes.apply({
        s,
        t: T + s * 1000,
        k: "ev",
        r: {
          siteId: "site-1",
          visitId: "one",
          eventId: `event-${s}`,
          eventName: "click",
          eventDataJson: "{}",
          sequence: s,
          occurredAt: T + s * 1000,
          receivedAt: T + s * 1000,
          userId: "",
          source: "browser",
          sessionId: null,
          visitorId: null,
        },
      });
    }
    expect(indexes.nextIdleDeadline()).toBe(T + 80_000 + 30 * 60_000);
    expect(indexes.dueVisits(T + VISIT_TIMEOUT_MS, 1)).toEqual([]);
    expect(indexes.dueVisits(T + 80_000 + VISIT_TIMEOUT_MS, 1)).toEqual([
      "one",
    ]);
  });

  it("rebuilds stale session deadlines after repeated pageviews", () => {
    const state = createReducerState();
    const indexes = new MemoryIndexes(state);
    for (let s = 1; s <= 45; s += 1) {
      indexes.apply(
        pvLine(
          s,
          pageview(`visit-${s}`, {
            startedAt: T + s * 1000,
            receivedAt: T + s * 1000,
          }),
        ),
      );
    }
    expect(indexes.dueSessions(T + 45_000 + 30 * 60_000, 1)).toEqual([
      "session-1",
    ]);
  });

  it("tracks active visitors and lifecycle deadlines without scanning SQLite", () => {
    const state = createReducerState();
    const indexes = new MemoryIndexes(state);
    expect(indexes.nextDeadline()).toBeNull();
    indexes.apply(pvLine(1, pageview("one")));
    indexes.apply(
      pvLine(
        2,
        pageview("two", { visitorId: "visitor-2", sessionId: "session-2" }),
      ),
    );
    expect(indexes.activeNow(T)).toBe(2);
    expect(indexes.nextDeadline()).toBe(T + 30 * 60_000);
    expect(indexes.dueSessions(T + 30 * 60_000, 10)).toEqual([
      "session-1",
      "session-2",
    ]);
    indexes.apply({
      s: 3,
      t: T + 100,
      k: "vis",
      r: {
        kind: "visibility",
        siteId: "site-1",
        visitId: "one",
        visibilityState: "hidden",
        receivedAt: T + 100,
        eventAt: T + 100,
      },
    });
    expect(indexes.activeNow(T + 100)).toBe(1);
    expect(indexes.dueVisits(T + 100 + HIDDEN_LEAVE_GRACE_MS, 10)).toEqual([
      "one",
    ]);
    expect(
      indexes.findVisitor({
        siteId: "site-1",
        visitorId: "visitor-1",
        visitId: "next",
        startedAt: T + 200,
        sessionWindowMs: 30 * 60_000,
      })?.candidate.status,
    ).toBe("hidden_pending");
  });
});

describe("LogDO index generation retention", () => {
  it("releases obsolete index keys without validating stale heap entries when an ID is reused", () => {
    const state = createReducerState();
    const indexes = new MemoryIndexes(state);
    indexes.apply(pvLine(1, pageview("reused")));
    state.visits.delete("reused");
    state.sessions.delete("session-1");
    indexes.syncVisit("reused");
    indexes.syncSession("session-1");
    indexes.removeDetachedCandidate("reused");
    expect(indexes.diagnostics()).toMatchObject({
      visitVersions: 0,
      sessionVersions: 0,
      detachedVersions: 0,
      visitorGroups: 0,
    });
    indexes.apply(
      pvLine(
        2,
        pageview("reused", { startedAt: T + 1000, receivedAt: T + 1000 }),
      ),
    );
    expect(indexes.dueSessions(T + 30 * 60_000, 10)).toEqual([]);
    expect(indexes.dueVisits(T + VISIT_TIMEOUT_MS, 10)).toEqual([]);
    expect(indexes.dueSessions(T + 1000 + 30 * 60_000, 10)).toEqual([
      "session-1",
    ]);
    expect(indexes.dueVisits(T + 1000 + VISIT_TIMEOUT_MS, 10)).toEqual([
      "reused",
    ]);
    expect(indexes.diagnostics()).toMatchObject({
      visitVersions: 1,
      sessionVersions: 1,
      detachedVersions: 0,
    });
  });
});
