import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  RealtimeListActivity,
  useRealtimeChannelSelector,
  useRealtimeListActivity,
} from "@/hooks/use-realtime-channel";
import {
  acquireRealtimeChannel,
  getRealtimeChannelSnapshot,
  retainRealtimeVisitProjection,
  subscribeRealtimeActivity,
  subscribeRealtimeChannel,
} from "@/lib/realtime/client";
import type { RealtimeChannelState, RealtimeEvent } from "@/lib/realtime/types";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

vi.mock("@/lib/realtime/client", () => ({
  acquireRealtimeChannel: vi.fn(),
  getRealtimeChannelSnapshot: vi.fn(),
  retainRealtimeVisitProjection: vi.fn(),
  subscribeRealtimeChannel: vi.fn(),
  subscribeRealtimeActivity: vi.fn(),
}));

const acquireRealtimeChannelMock = vi.mocked(acquireRealtimeChannel);
const getRealtimeChannelSnapshotMock = vi.mocked(getRealtimeChannelSnapshot);
const subscribeRealtimeChannelMock = vi.mocked(subscribeRealtimeChannel);

function channelState(
  status: RealtimeChannelState["status"],
  activeNow = 0,
): RealtimeChannelState {
  return {
    status,
    hasConnected: status === "connected",
    activeNow,
    visitorsLast30m: activeNow,
    viewsLast30m: activeNow * 2,
    snapshotActiveNow: null,
    events: [],
    points: [],
    visits: [],
  };
}

const selectProbeState = (state: RealtimeChannelState) => ({
  status: state.status,
  activeNow: state.activeNow,
});
const selectProbeStateAlternate = (state: RealtimeChannelState) => ({
  status: state.status,
  activeNow: state.activeNow,
});
type ProbeState = ReturnType<typeof selectProbeState>;

const areProbeStatesEqual = (left: ProbeState, right: ProbeState) =>
  left.status === right.status && left.activeNow === right.activeNow;

function Probe(props: {
  siteId?: string;
  enabled?: boolean;
  alternate?: boolean;
  visitProjection?: boolean;
  publishIntervalMs?: number;
}) {
  const state = useRealtimeChannelSelector(
    props.siteId,
    props.alternate ? selectProbeStateAlternate : selectProbeState,
    areProbeStatesEqual,
    {
      enabled: props.enabled,
      visitProjection: props.visitProjection,
      publishIntervalMs: props.publishIntervalMs,
    },
  );
  return createElement("span", null, `${state.status}:${state.activeNow}`);
}

function renderProbe(
  root: Root,
  props: {
    siteId?: string;
    enabled?: boolean;
    alternate?: boolean;
    visitProjection?: boolean;
    publishIntervalMs?: number;
  } = {},
) {
  act(() => {
    root.render(createElement(Probe, props));
  });
}

describe("useRealtimeChannelSelector", () => {
  let container: HTMLDivElement;
  let root: Root;
  const snapshots = new Map<string, RealtimeChannelState>();
  const listenersBySite = new Map<string, Set<() => void>>();
  let idleState: RealtimeChannelState;

  function publish(siteId: string, state: RealtimeChannelState) {
    snapshots.set(siteId, state);
    listenersBySite.get(siteId)?.forEach((listener) => listener());
  }

  beforeEach(() => {
    container = document.createElement("div");
    (document.body as any).append(container);
    root = createRoot(container);
    snapshots.clear();
    listenersBySite.clear();
    idleState = channelState("disconnected");
    snapshots.set("site-a", channelState("connected", 3));
    snapshots.set("site-b", channelState("connected", 7));
    getRealtimeChannelSnapshotMock.mockImplementation((siteId?: string) =>
      siteId ? (snapshots.get(siteId) ?? idleState) : idleState,
    );
    subscribeRealtimeChannelMock.mockImplementation((siteId, listener) => {
      if (!siteId) return vi.fn();
      const listeners = listenersBySite.get(siteId) ?? new Set();
      listeners.add(listener);
      listenersBySite.set(siteId, listeners);
      return () => listeners.delete(listener);
    });
    acquireRealtimeChannelMock.mockReturnValue(vi.fn());
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it("stays idle when disabled or missing a site id", () => {
    renderProbe(root, { siteId: "site-a", enabled: false });

    expect(container.textContent).toBe("disconnected:0");
    expect(getRealtimeChannelSnapshotMock).toHaveBeenCalledWith();
    expect(acquireRealtimeChannelMock).not.toHaveBeenCalled();

    renderProbe(root, { enabled: true });

    expect(container.textContent).toBe("disconnected:0");
    expect(acquireRealtimeChannelMock).not.toHaveBeenCalled();
  });

  it("acquires the site channel and releases it on unmount", () => {
    const release = vi.fn();
    acquireRealtimeChannelMock.mockReturnValue(release);

    renderProbe(root, { siteId: "site-a" });

    expect(container.textContent).toBe("connected:3");
    expect(getRealtimeChannelSnapshotMock).toHaveBeenCalledWith("site-a");
    expect(acquireRealtimeChannelMock).toHaveBeenCalledWith("site-a");

    act(() => {
      root.unmount();
    });

    expect(release).toHaveBeenCalledTimes(1);
  });

  it("releases the previous channel and acquires the next site when site id changes", () => {
    const releasesBySite = new Map<string, ReturnType<typeof vi.fn>[]>();
    acquireRealtimeChannelMock.mockImplementation((siteId: string) => {
      const release = vi.fn();
      releasesBySite.set(siteId, [
        ...(releasesBySite.get(siteId) || []),
        release,
      ]);
      return release;
    });

    renderProbe(root, { siteId: "site-a" });
    const activeSiteARelease = releasesBySite.get("site-a")?.at(-1);
    renderProbe(root, { siteId: "site-b" });

    expect(activeSiteARelease).toHaveBeenCalledTimes(1);
    expect(acquireRealtimeChannelMock).toHaveBeenCalledWith("site-b");
    expect(container.textContent).toBe("connected:7");

    const activeSiteBRelease = releasesBySite.get("site-b")?.at(-1);
    act(() => {
      root.unmount();
    });

    expect(activeSiteBRelease).toHaveBeenCalledTimes(1);
  });

  it("retains the detailed visit projection only while the opted-in view is enabled", () => {
    const retain = vi.mocked(retainRealtimeVisitProjection);
    retain.mockClear();
    const releaseA = vi.fn();
    const releaseB = vi.fn();
    retain.mockReturnValueOnce(releaseA).mockReturnValueOnce(releaseB);
    renderProbe(root, { siteId: "site-a" });
    expect(retain).not.toHaveBeenCalled();
    renderProbe(root, { siteId: "site-a", visitProjection: true });
    expect(retain).toHaveBeenLastCalledWith("site-a");
    renderProbe(root, { siteId: "site-b", visitProjection: true });
    expect(releaseA).toHaveBeenCalledTimes(1);
    expect(retain).toHaveBeenLastCalledWith("site-b");
    renderProbe(root, {
      siteId: "site-b",
      visitProjection: true,
      enabled: false,
    });
    expect(releaseB).toHaveBeenCalledTimes(1);
    expect(retain).toHaveBeenCalledTimes(2);
    retain.mockReset();
  });

  it("coalesces detail snapshots without allowing parent renders to bypass the interval", () => {
    vi.useFakeTimers();
    try {
      const props = { siteId: "site-a", publishIntervalMs: 500 };
      renderProbe(root, props);
      expect(container.textContent).toBe("connected:3");
      let reads = 0;
      for (let index = 1; index <= 25; index++) {
        act(() => {
          vi.advanceTimersByTime(80);
          const state = channelState("connected", index + 3);
          Object.defineProperty(state, "activeNow", {
            get: () => {
              reads++;
              return index + 3;
            },
          });
          publish("site-a", state);
        });
        if (index === 1) {
          renderProbe(root, props);
          expect(container.textContent).toBe("connected:3");
          expect(reads).toBe(0);
        }
      }
      expect(reads).toBe(4);
      act(() => vi.advanceTimersByTime(500));
      expect(container.textContent).toBe("connected:28");
      expect(reads).toBe(5);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("publishes connection transitions immediately and cancels the pending publication on a site change", () => {
    vi.useFakeTimers();
    try {
      renderProbe(root, { siteId: "site-a", publishIntervalMs: 500 });
      act(() => publish("site-a", channelState("connected", 9)));
      expect(container.textContent).toBe("connected:3");
      act(() => publish("site-a", channelState("failed", 9)));
      expect(container.textContent).toBe("failed:9");
      expect(vi.getTimerCount()).toBe(0);
      act(() => publish("site-a", channelState("failed", 10)));
      renderProbe(root, { siteId: "site-b", publishIntervalMs: 500 });
      expect(container.textContent).toBe("connected:7");
      act(() => vi.advanceTimersByTime(1000));
      expect(container.textContent).toBe("connected:7");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("updates from channel snapshots for the active site only", () => {
    renderProbe(root, { siteId: "site-a", enabled: true });

    act(() => {
      publish("site-b", channelState("failed", 99));
    });

    expect(container.textContent).toBe("connected:3");

    act(() => {
      publish("site-a", channelState("disconnected", 5));
    });

    expect(container.textContent).toBe("disconnected:5");
  });

  it("reselects when the selector changes and reuses equal selections", () => {
    renderProbe(root, { siteId: "site-a", enabled: true });

    act(() => {
      publish("site-a", channelState("connected", 3));
    });

    expect(container.textContent).toBe("connected:3");

    renderProbe(root, {
      siteId: "site-a",
      enabled: true,
      alternate: true,
    });

    expect(container.textContent).toBe("connected:3");
  });

  it("ignores channel snapshots when no site or channel is active", () => {
    renderProbe(root, { enabled: true });

    act(() => {
      publish("site-a", channelState("failed", 99));
    });

    expect(container.textContent).toBe("disconnected:0");

    renderProbe(root, { enabled: false, siteId: "site-a" });
    act(() => {
      publish("site-a", channelState("connected", 1));
    });

    expect(container.textContent).toBe("disconnected:0");
  });

  it("resets to idle and releases when the channel is disabled", () => {
    const release = vi.fn();
    acquireRealtimeChannelMock.mockReturnValue(release);

    renderProbe(root, { siteId: "site-a", enabled: true });
    renderProbe(root, { siteId: "site-a", enabled: false });

    expect(release).toHaveBeenCalledTimes(1);
    expect(container.textContent).toBe("disconnected:0");
  });
});

const pageview = (
  visitorId: string,
  sessionId: string,
  eventAt: number,
  kind: RealtimeEvent["eventKind"] = "pageview",
) => ({ visitorId, sessionId, eventAt, eventKind: kind }) as RealtimeEvent;

describe("RealtimeListActivity", () => {
  it("deduplicates visitor identities, ignores unrelated activity, and retains events after an older refresh", () => {
    const activity = new RealtimeListActivity("visitor", 100);
    activity.update({
      type: "events",
      events: [
        pageview("v1", "s1", 99),
        pageview("v1", "s1", 110),
        pageview("v1", "s2", 120),
        pageview("v2", "s3", 130, "identify"),
        pageview("v3", "s3", 140),
      ],
    });
    expect(activity.state).toEqual({ count: 2, unknown: false });
    activity.acknowledge(
      new Map([
        ["v1", 110],
        ["v3", 140],
      ]),
      100,
      150,
    );
    expect(activity.state.count).toBe(1);
    activity.acknowledge(new Map([["v1", 120]]), 100, 150);
    expect(activity.state.count).toBe(0);
    activity.update({ type: "events", events: [pageview("v1", "s2", 120)] });
    expect(activity.state.count).toBe(0);
    activity.update({ type: "events", events: [pageview("v1", "s2", 151)] });
    expect(activity.state.count).toBe(1);
  });

  it("dismisses only the activity captured before a successful explicit refresh", () => {
    const activity = new RealtimeListActivity("visitor", 100);
    activity.update({
      type: "events",
      events: [pageview("old", "s1", 110), pageview("repeat", "s2", 120)],
    });
    activity.update({ type: "gap" });
    const complete = activity.captureRefresh();
    // An uncompleted (failed or cancelled) refresh has no side effects.
    expect(activity.state).toEqual({ count: 2, unknown: true });
    activity.update({
      type: "events",
      events: [pageview("repeat", "s2", 130), pageview("new", "s3", 140)],
    });
    complete(100, 150);
    expect(activity.state).toEqual({ count: 2, unknown: false });
    activity.update({ type: "events", events: [pageview("old", "s1", 110)] });
    expect(activity.state.count).toBe(2);
    const again = activity.captureRefresh();
    activity.update({ type: "gap" });
    again(100, 160);
    expect(activity.state).toEqual({ count: 0, unknown: true });
    activity.captureRefresh()(100, 170);
    expect(activity.state).toEqual({ count: 0, unknown: false });
  });
  it("reclaims exhausted notice capacity on an explicit successful refresh", () => {
    const activity = new RealtimeListActivity("session", 100, 2);
    activity.update({
      type: "events",
      events: [
        pageview("v", "a", 110),
        pageview("v", "b", 120),
        pageview("v", "c", 130),
      ],
    });
    expect(activity.state).toEqual({ count: 2, unknown: true });
    activity.captureRefresh()(100, 140);
    expect(activity.state).toEqual({ count: 0, unknown: false });
    activity.update({ type: "events", events: [pageview("v", "d", 150)] });
    expect(activity.state).toEqual({ count: 1, unknown: false });
  });
  it("counts only custom event IDs and acknowledges only matching returned records", () => {
    const activity = new RealtimeListActivity("event", 100);
    const custom = (eventId: string, eventAt: number) => ({
      ...pageview("v1", "s1", eventAt, "custom_event"),
      eventId,
      eventName: "visit",
    });
    activity.update({
      type: "events",
      events: [
        custom("old", 99),
        custom("a", 110),
        custom("a", 110),
        custom("b", 120),
        { ...pageview("v1", "s1", 130), eventId: "pageview" },
        { ...pageview("v1", "s1", 130, "identify"), eventId: "identity" },
      ],
    });
    expect(activity.state).toEqual({ count: 2, unknown: false });
    activity.acknowledge(
      new Map([
        ["a", 110],
        ["b", 119],
      ]),
      100,
      125,
    );
    expect(activity.state).toEqual({ count: 1, unknown: false });
    activity.update({
      type: "events",
      events: [custom("a", 110), custom("b", 120)],
    });
    expect(activity.state.count).toBe(1);
    activity.update({
      type: "events",
      events: [custom("b", 121), custom("", 130)],
    });
    expect(activity.state).toEqual({ count: 1, unknown: true });
    activity.acknowledge(new Map([["b", 120]]), 100, 125);
    expect(activity.state).toEqual({ count: 0, unknown: true });
  });

  it("uses session identities, advances the lower bound, and never clears uncertainty on a partial response", () => {
    const activity = new RealtimeListActivity("session", 100, 2);
    activity.update({
      type: "events",
      events: [
        pageview("v1", "s1", 110),
        pageview("v1", "s2", 120),
        pageview("v2", "s3", 130),
      ],
    });
    expect(activity.state).toEqual({ count: 2, unknown: true });
    activity.acknowledge(new Map([["s2", 120]]), 115, 150);
    expect(activity.state).toEqual({ count: 0, unknown: true });
    activity.update({ type: "events", events: [pageview("v1", "s1", 114)] });
    expect(activity.state.count).toBe(0);
    const disconnected = new RealtimeListActivity("session", 100);
    disconnected.update({ type: "gap" });
    expect(disconnected.state).toEqual({ count: 0, unknown: true });
  });
});

describe("useRealtimeListActivity", () => {
  it("subscribes passively, resets on generation change and ignores stale callbacks", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    const subscribe = vi.mocked(subscribeRealtimeActivity);
    const callbacks: Parameters<typeof subscribeRealtimeActivity>[1][] = [];
    const unsub = vi.fn();
    subscribe.mockImplementation((_site, cb) => {
      callbacks.push(cb);
      return unsub;
    });
    let acknowledge: ReturnType<typeof useRealtimeListActivity>["acknowledge"];
    function ListProbe({
      generation,
      enabled,
    }: {
      generation: string;
      enabled: boolean;
    }) {
      const state = useRealtimeListActivity(
        "site-a",
        "visitor",
        generation,
        100,
        enabled,
      );
      acknowledge = state.acknowledge;
      return createElement("span", null, state.count + ":" + state.unknown);
    }
    try {
      await act(async () =>
        root.render(
          createElement(ListProbe, { generation: "a", enabled: true }),
        ),
      );
      await act(async () =>
        callbacks[0]!({ type: "events", events: [pageview("v1", "s1", 110)] }),
      );
      expect(host.textContent).toBe("1:false");
      const acknowledgePrevious = acknowledge!;
      await act(async () =>
        acknowledgePrevious(new Map([["v1", 109]]), 100, 150),
      );
      expect(host.textContent).toBe("1:false");
      await act(async () =>
        acknowledgePrevious(new Map([["v1", 110]]), 100, 150),
      );
      expect(host.textContent).toBe("0:false");
      await act(async () =>
        root.render(
          createElement(ListProbe, { generation: "b", enabled: true }),
        ),
      );
      expect(unsub).toHaveBeenCalledTimes(1);
      await act(async () => callbacks[0]!({ type: "gap" }));
      expect(host.textContent).toBe("0:false");
      await act(async () =>
        callbacks[1]!({ type: "events", events: [pageview("v1", "s1", 120)] }),
      );
      await act(async () =>
        acknowledgePrevious(new Map([["v1", 120]]), 100, 150),
      );
      expect(host.textContent).toBe("1:false");
      await act(async () => acknowledge!(new Map([["v1", 120]]), 100, 150));
      expect(host.textContent).toBe("0:false");
      await act(async () => callbacks[1]!({ type: "gap" }));
      expect(host.textContent).toBe("0:true");
      await act(async () =>
        root.render(
          createElement(ListProbe, { generation: "b", enabled: false }),
        ),
      );
      expect(host.textContent).toBe("0:false");
      expect(unsub).toHaveBeenCalledTimes(2);
    } finally {
      await act(async () => root.unmount());
      host.remove();
      subscribe.mockReset();
    }
  });
});
