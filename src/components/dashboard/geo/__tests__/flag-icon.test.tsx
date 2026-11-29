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
