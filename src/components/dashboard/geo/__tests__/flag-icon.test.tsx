import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import {
  FlagAssetProvider,
  FlagIcon,
} from "@insightflare/product-ui/flag-icon";
import { expect, it, vi } from "vitest";

import { GeoPointsMapIsland } from "@/components/dashboard/geo/geo-points-map-island";
import { useInViewOnce } from "@/components/dashboard/geo/lazy-geo-location-label";
import {
  mergeOverviewGeoCountryDeltas,
  mergeOverviewGeoCountryViews,
  mergeOverviewGeoPointDeltas,
} from "@/components/dashboard/geo/overview-geo-points-map-card";
import { createFlagAssetResolver } from "@/lib/flag-assets";
import { getMessages } from "@/lib/i18n/messages";

it("renders a same-origin image during SSR without loading a client module", () => {
  const resolve = createFlagAssetResolver({
    base: "/images/flags",
    names: ["us"],
  });
  const html = renderToString(
    <FlagAssetProvider resolve={resolve}>
      <FlagIcon icon="flagpack:us" className="block" />
    </FlagAssetProvider>,
  );
  expect(html).toContain('src="/images/flags/us.svg"');
  expect(html).toContain('width="16"');
  expect(html).toContain('height="12"');
  expect(html).not.toContain("api.iconify");
  const missing = renderToString(
    <FlagAssetProvider resolve={resolve}>
      <FlagIcon icon="flagpack:unknown" />
    </FlagAssetProvider>,
  );
  expect(missing).not.toContain("<img");
  expect(missing).toContain('aria-hidden="true"');
});

it("preserves the deferred map placeholder in server markup", () => {
  const html = renderToString(
    <GeoPointsMapIsland
      locale="en"
      messages={getMessages("en")}
      points={[]}
      deferUntilVisible
    />,
  );
  expect(html).toContain("data-geo-map-deferred");
  expect(html).toContain("h-[460px]");
  expect(html).not.toContain("<canvas");
});

it("activates geographic content once when visible", () => {
  let notify: IntersectionObserverCallback | undefined;
  let options: IntersectionObserverInit | undefined;
  const observe = vi.fn();
  const unobserve = vi.fn();
  const disconnect = vi.fn();
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(
        callback: IntersectionObserverCallback,
        init: IntersectionObserverInit,
      ) {
        notify = callback;
        options = init;
      }
      observe = observe;
      unobserve = unobserve;
      disconnect = disconnect;
    },
  );
  const host = document.createElement("div");
  host.className = "scroll-root";
  document.body.appendChild(host);
  const root = createRoot(host);
  function Probe() {
    const { ref, isInView } = useInViewOnce<HTMLDivElement>();
    return <div ref={ref} data-visible={String(isInView)} />;
  }
  try {
    act(() => root.render(<Probe />));
    const element = host.firstElementChild!;
    expect(options?.root).toBeNull();
    expect(options?.rootMargin).toBe("0px");
    expect(observe).toHaveBeenCalledWith(element);
    expect(element.getAttribute("data-visible")).toBe("false");
    const deliver = (isIntersecting: boolean, intersectionRatio: number) =>
      act(() =>
        notify?.(
          [
            {
              target: element,
              isIntersecting,
              intersectionRatio,
            } as IntersectionObserverEntry,
          ],
          {} as IntersectionObserver,
        ),
      );
    deliver(false, 0);
    expect(element.getAttribute("data-visible")).toBe("false");
    deliver(true, 0.1);
    expect(element.getAttribute("data-visible")).toBe("true");
    expect(unobserve).toHaveBeenCalledWith(element);
    expect(disconnect).toHaveBeenCalled();
    deliver(false, 0);
    expect(element.getAttribute("data-visible")).toBe("true");
    expect(observe).toHaveBeenCalledTimes(1);
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it("falls back to immediate activation when IntersectionObserver is unavailable", () => {
  vi.stubGlobal("IntersectionObserver", undefined);
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  function Probe() {
    const { ref, isInView } = useInViewOnce<HTMLDivElement>();
    return <div ref={ref} data-visible={String(isInView)} />;
  }
  try {
    act(() => root.render(<Probe />));
    expect(host.firstElementChild?.getAttribute("data-visible")).toBe("true");
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it("shares visibility observers without releasing other targets", () => {
  const observers: Array<{
    notify: IntersectionObserverCallback;
    init: IntersectionObserverInit;
    observe: ReturnType<typeof vi.fn>;
    unobserve: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
  }> = [];
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe = vi.fn();
      unobserve = vi.fn();
      disconnect = vi.fn();
      constructor(
        notify: IntersectionObserverCallback,
        init: IntersectionObserverInit,
      ) {
        observers.push({
          notify,
          init,
          observe: this.observe,
          unobserve: this.unobserve,
          disconnect: this.disconnect,
        });
      }
    },
  );
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  function Probe({ id, margin }: { id: string; margin?: string }) {
    const { ref, isInView } = useInViewOnce<HTMLDivElement>(margin);
    return <div id={id} ref={ref} data-visible={String(isInView)} />;
  }
  function Scene({ second }: { second: boolean }) {
    return (
      <>
        <Probe key="a" id="a" />
        {second && <Probe key="b" id="b" />}
        <Probe key="c" id="c" margin="20px" />
      </>
    );
  }
  try {
    act(() => root.render(<Scene second />));
    const a = host.querySelector("#a")!;
    const b = host.querySelector("#b")!;
    const c = host.querySelector("#c")!;
    expect(observers).toHaveLength(2);
    const shared = observers.find((item) => item.init.rootMargin === "0px")!;
    const separate = observers.find((item) => item.init.rootMargin === "20px")!;
    expect(shared.observe.mock.calls).toEqual([[a], [b]]);
    expect(separate.observe.mock.calls).toEqual([[c]]);
    act(() =>
      shared.notify(
        [
          { target: a, isIntersecting: true, intersectionRatio: 0.1 },
          { target: b, isIntersecting: false, intersectionRatio: 0 },
        ] as IntersectionObserverEntry[],
        {} as IntersectionObserver,
      ),
    );
    expect(a.getAttribute("data-visible")).toBe("true");
    expect(b.getAttribute("data-visible")).toBe("false");
    expect(shared.unobserve.mock.calls).toEqual([[a]]);
    expect(shared.disconnect).not.toHaveBeenCalled();
    act(() => root.render(<Scene second={false} />));
    expect(shared.unobserve.mock.calls).toEqual([[a], [b]]);
    expect(shared.disconnect).toHaveBeenCalledTimes(1);
    expect(separate.disconnect).not.toHaveBeenCalled();
    act(() => root.render(<Scene second />));
    expect(observers).toHaveLength(3);
    expect(observers[2]!.observe).toHaveBeenCalledWith(
      host.querySelector("#b"),
    );
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
  expect(
    observers.every((item) => item.disconnect.mock.calls.length === 1),
  ).toBe(true);
});

it("shares exact country views with the map without inventing distinct counts", () => {
  const snapshot = [{ country: "US", views: 10, visitors: 4, sessions: 5 }];
  expect(mergeOverviewGeoCountryViews(snapshot, undefined)).toBe(snapshot);
  expect(
    mergeOverviewGeoCountryViews(snapshot, [
      ["US", 12],
      ["JP", 1],
    ]),
  ).toEqual([
    { country: "US", views: 12, visitors: 4, sessions: 5 },
    { country: "JP", views: 1, visitors: NaN, sessions: NaN },
  ]);
});

it("merges fixed-cut map points without repeating historical weights or exceeding the display budget", () => {
  const history = [
    { latitude: 35.1, longitude: 139.1, country: "JP", pointCount: 5 },
    { latitude: 35.1, longitude: 139.1, country: "jp", pointCount: 2 },
    { latitude: 1, longitude: 1, country: "US", pointCount: 4 },
  ];
  const live = [
    {
      latitude: 35.1,
      longitude: 139.1,
      country: "JP",
      pointCount: 3,
      timestampMs: 100,
    },
    {
      latitude: 2,
      longitude: 2,
      country: "GB",
      pointCount: 1,
      timestampMs: 101,
    },
  ];
  const result = mergeOverviewGeoPointDeltas(history, live, 2);
  expect(result).toEqual([
    { latitude: 2, longitude: 2, country: "GB", pointCount: 1 },
    { latitude: 35.1, longitude: 139.1, country: "JP", pointCount: 10 },
  ]);
  expect(mergeOverviewGeoPointDeltas(history, undefined)).toBe(history);
  expect(mergeOverviewGeoPointDeltas(history, live, 2)).toEqual(result);
});
it("updates map countries with a disjoint delta but never adds it twice to complete live views", () => {
  const history = [{ country: "JP", views: 10, visitors: 6, sessions: 7 }];
  const delta = {
    fromMs: 100,
    rows: {
      country: [
        ["JP", 3],
        ["US", 2],
      ] as const,
    },
    visitorRows: {
      country: [
        ["JP", 2, 1],
        ["US", 1, 0],
      ] as const,
    },
  };
  expect(mergeOverviewGeoCountryDeltas(history, undefined, delta)).toEqual([
    { country: "JP", views: 13, visitors: 7, sessions: 7 },
    { country: "US", views: 2, visitors: 1, sessions: Number.NaN },
  ]);
  expect(
    mergeOverviewGeoCountryDeltas(
      history,
      [
        ["JP", 14],
        ["US", 2],
      ],
      delta,
    ),
  ).toEqual([
    { country: "JP", views: 14, visitors: 7, sessions: 7 },
    { country: "US", views: 2, visitors: Number.NaN, sessions: Number.NaN },
  ]);
});
