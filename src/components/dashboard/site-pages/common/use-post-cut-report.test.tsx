import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resolveTimeWindow } from "@/lib/dashboard/query-state";
import type { PostCutProjector } from "@/lib/realtime/post-cut-projection";
import type { RealtimeChannelState } from "@/lib/realtime/types";

const mocks = vi.hoisted(() => ({
  state: null as unknown as RealtimeChannelState,
  begin: vi.fn(),
  retain: vi.fn(),
}));
vi.mock("@/hooks/use-realtime-channel", () => ({
  useRealtimeChannelSelector: (
    _site: string,
    select: (s: RealtimeChannelState) => unknown,
    _equal: unknown,
    options: { enabled: boolean },
  ) => (options.enabled ? select(mocks.state) : null),
}));
vi.mock("@/lib/realtime/client", () => ({
  beginObservedPostCut: mocks.begin,
  retainLiveOverview: mocks.retain,
}));
import { usePostCutReport } from "@/components/dashboard/site-pages/common/use-post-cut-report";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const now = Date.UTC(2026, 10, 30, 12, 0);
const win = resolveTimeWindow("today", now, {
  timeZone: "UTC",
  interval: "hour",
});
const create = () =>
  ({
    accept: () => true,
    read: () => 0,
    dispose: () => {},
  }) satisfies PostCutProjector<number>;
describe("post-cut report page lifecycle", () => {
  let container: HTMLDivElement, root: Root;
  let visibility: "visible" | "hidden";
  let result: { revision: number; value: number } | null;
  let invalidate: () => void;
  const release = vi.fn(),
    dispose = vi.fn(),
    advance = vi.fn();
  const session = { read: () => result, advance, dispose };
  const props = {
    siteId: "site",
    window: win,
    scope: "auth",
    enabled: true,
    create,
  };
  function Page(input: typeof props) {
    const value = usePostCutReport(input);
    return <div>{value === null ? "static" : String(value)}</div>;
  }
  async function render(input = props) {
    await act(async () => {
      root.render(<Page {...input} />);
    });
  }
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    visibility = "visible";
    vi.spyOn(document, "visibilityState", "get").mockImplementation(
      () => visibility,
    );
    mocks.state = {
      status: "connected",
      snapshotActiveNow: 1,
      snapshotCoverage: {
        fromMs: now - 1000,
        toMs: now,
        eventsComplete: true,
        visitsComplete: true,
      },
    } as RealtimeChannelState;
    result = { revision: 0, value: 10 };
    vi.clearAllMocks();
    mocks.begin.mockImplementation((_site, _cut, _projector, stop) => {
      invalidate = stop;
      return session;
    });
    mocks.retain.mockReturnValue(release);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
  it("publishes once per revision and releases when hidden, disabled or replaced", async () => {
    await render();
    expect(container.textContent).toBe("10");
    expect(mocks.begin).toHaveBeenCalledTimes(1);
    expect(mocks.retain).toHaveBeenCalledWith("site");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(container.textContent).toBe("10");
    result = { revision: 1, value: 11 };
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(container.textContent).toBe("11");
    visibility = "hidden";
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(container.textContent).toBe("static");
    expect(release).toHaveBeenCalledTimes(1);
    visibility = "visible";
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(container.textContent).toBe("11");
    await render({ ...props, enabled: false });
    expect(container.textContent).toBe("static");
    expect(release).toHaveBeenCalledTimes(2);
    await render({ ...props, scope: "new auth" });
    expect(mocks.begin).toHaveBeenCalledTimes(3);
    await act(async () => {
      invalidate();
    });
    expect(container.textContent).toBe("static");
    await render({ ...props, enabled: false });
    expect(release).toHaveBeenCalledTimes(3);
  });
  it("does not activate uncovered or historical reports", async () => {
    mocks.state = { ...mocks.state, status: "disconnected" };
    await render();
    expect(mocks.begin).not.toHaveBeenCalled();
    mocks.state = { ...mocks.state, status: "connected" };
    await render({ ...props, window: { ...win, preset: "custom" } });
    expect(mocks.begin).not.toHaveBeenCalled();
    await render();
    expect(container.textContent).toBe("10");
    result = null;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(container.textContent).toBe("static");
  });
  it("stops at the calendar boundary and on pagehide", async () => {
    await render();
    await act(async () => {
      window.dispatchEvent(new Event("pagehide"));
    });
    expect(container.textContent).toBe("static");
    expect(release).toHaveBeenCalledTimes(1);
    await render({ ...props, scope: "next" });
    vi.setSystemTime(now + 86400000);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(container.textContent).toBe("static");
    expect(release).toHaveBeenCalledTimes(2);
  });
  it("handles synchronous invalidation without acquiring a live badge", async () => {
    mocks.begin.mockImplementation((_site, _cut, _projector, stop) => {
      stop();
      return session;
    });
    await render();
    expect(container.textContent).toBe("static");
    expect(mocks.retain).not.toHaveBeenCalled();
  });
});
