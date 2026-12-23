import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { describe, expect, it, vi } from "vitest";

import {
  holdPageTransition,
  navigateWithTransition,
  registerPageTransitionHandler,
} from "@/lib/page-transition";
import Link, { usePathname, useRouter, useSearchParams } from "@/lib/router";

describe("page transition navigation", () => {
  function router() {
    return {
      push: vi.fn(),
      replace: vi.fn(),
    };
  }

  it("delegates navigation to the registered transition handler", () => {
    const handler = vi.fn();
    const unregister = registerPageTransitionHandler(handler);
    const mockRouter = router();

    navigateWithTransition(mockRouter, "/target", {
      replace: true,
      scroll: false,
    });

    expect(handler).toHaveBeenCalledWith({
      href: "/target",
      replace: true,
      scroll: false,
    });
    expect(mockRouter.push).not.toHaveBeenCalled();
    expect(mockRouter.replace).not.toHaveBeenCalled();

    unregister();
  });

  it("skips the transition while leaving may still be refused", () => {
    const handler = vi.fn();
    const unregister = registerPageTransitionHandler(handler);
    const mockRouter = router();
    const release = holdPageTransition();

    navigateWithTransition(mockRouter, "/held");
    expect(handler).not.toHaveBeenCalled();
    expect(mockRouter.push).toHaveBeenCalledWith("/held", {
      scroll: undefined,
    });

    release();
    release();
    navigateWithTransition(mockRouter, "/target");
    expect(handler).toHaveBeenCalledOnce();
    unregister();
  });

  it("falls back to router push or replace when no handler is registered", () => {
    const staleHandler = vi.fn();
    const unregister = registerPageTransitionHandler(staleHandler);
    unregister();

    const mockRouter = router();
    navigateWithTransition(mockRouter, "/push", { scroll: true });
    navigateWithTransition(mockRouter, "/replace", {
      replace: true,
      scroll: false,
    });

    expect(mockRouter.push).toHaveBeenCalledWith("/push", { scroll: true });
    expect(mockRouter.replace).toHaveBeenCalledWith("/replace", {
      scroll: false,
    });
    expect(staleHandler).not.toHaveBeenCalled();
  });

  it("does not unregister a newer handler from an older cleanup callback", () => {
    const first = vi.fn();
    const second = vi.fn();
    const unregisterFirst = registerPageTransitionHandler(first);
    registerPageTransitionHandler(second);

    unregisterFirst();
    navigateWithTransition(router(), "/target");

    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledWith({
      href: "/target",
      replace: undefined,
      scroll: undefined,
    });

    registerPageTransitionHandler(() => undefined)();
  });
});

describe("complete href navigation", () => {
  it("handles internal links, preserves native link semantics and supports history navigation", async () => {
    let navigation: ReturnType<typeof useRouter> | undefined;
    const handler = vi.fn();
    const unregister = registerPageTransitionHandler(handler);
    const seen = vi.fn();
    const cancel = vi.fn((event: React.MouseEvent<HTMLAnchorElement>) =>
      event.preventDefault(),
    );
    function TestLayout() {
      navigation = useRouter();
      const pathname = usePathname();
      const search = useSearchParams();
      return createElement(
        "div",
        {
          "data-path": pathname,
          "data-filter": search.get("filter") ?? "",
        },
        createElement(
          Link,
          { href: "/dashboards/d1?filter=one", scroll: false, id: "internal" },
          "Internal",
        ),
        createElement(
          Link,
          {
            href: "/dashboards/d2?filter=two",
            "data-skip-page-transition": true,
            id: "direct",
          },
          "Direct",
        ),
        createElement(
          Link,
          { href: "https://example.test/", id: "external" },
          "External",
        ),
        createElement(
          Link,
          { href: "//example.test/", id: "protocol" },
          "Protocol relative",
        ),
        createElement(
          Link,
          { href: "/dashboards/d3", target: "_blank", id: "blank" },
          "New tab",
        ),
        createElement(
          Link,
          { href: "/dashboards/d3", onClick: cancel, id: "cancel" },
          "Cancelled",
        ),
        createElement(Outlet),
      );
    }
    const rootRoute = createRootRoute({ component: TestLayout });
    const index = createRoute({
      getParentRoute: () => rootRoute,
      path: "/",
      component: () => null,
    });
    const detail = createRoute({
      getParentRoute: () => rootRoute,
      path: "/dashboards/$id",
      loader: ({ params }) => {
        seen(params.id);
      },
      component: () => null,
    });
    const router = createRouter({
      routeTree: rootRoute.addChildren([index, detail]),
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    // Prevent jsdom from attempting native navigation after React has handled the click.
    const native = vi.fn((event: Event) => {
      if (!event.defaultPrevented) event.preventDefault();
    });
    document.addEventListener("click", native);
    const click = (id: string, options: MouseEventInit = {}) =>
      host.querySelector("#" + id)!.dispatchEvent(
        new MouseEvent("click", {
          bubbles: true,
          cancelable: true,
          ...options,
        }),
      );
    try {
      await act(async () => {
        await router.load();
        root.render(createElement(RouterProvider, { router }));
      });
      await act(async () => {
        click("internal");
      });
      expect(handler).toHaveBeenCalledWith({
        href: "/dashboards/d1?filter=one",
        replace: undefined,
        scroll: false,
      });
      handler.mockClear();
      await act(async () => {
        for (const id of ["external", "protocol", "blank", "cancel"]) click(id);
        click("internal", { ctrlKey: true });
        click("internal", { button: 1 });
      });
      expect(cancel).toHaveBeenCalledOnce();
      expect(handler).not.toHaveBeenCalled();
      expect(router.state.location.pathname).toBe("/");
      await act(async () => {
        click("direct");
      });
      await vi.waitFor(() =>
        expect(router.state.location.pathname).toBe("/dashboards/d2"),
      );
      expect(
        host.querySelector("[data-path]")?.getAttribute("data-filter"),
      ).toBe("two");
      expect(handler).not.toHaveBeenCalled();
      await act(async () => {
        await navigation!.push("/dashboards/d1?filter=one");
      });
      expect(host.querySelector("[data-path]")?.getAttribute("data-path")).toBe(
        "/dashboards/d1",
      );
      expect(
        host.querySelector("[data-path]")?.getAttribute("data-filter"),
      ).toBe("one");
      await act(async () => {
        navigation!.back();
      });
      await vi.waitFor(() =>
        expect(router.state.location.pathname).toBe("/dashboards/d2"),
      );
      await act(async () => {
        navigation!.forward();
      });
      await vi.waitFor(() =>
        expect(router.state.location.pathname).toBe("/dashboards/d1"),
      );
      seen.mockClear();
      await act(async () => {
        await navigation!.refresh();
      });
      expect(seen).toHaveBeenCalledWith("d1");
    } finally {
      unregister();
      document.removeEventListener("click", native);
      act(() => root.unmount());
      host.remove();
    }
  });

  it("keeps query and hash out of the dynamic route parameter, including preload", async () => {
    let navigation: ReturnType<typeof useRouter> | undefined;
    const seen = vi.fn();
    function TestLayout() {
      navigation = useRouter();
      return createElement(Outlet);
    }
    const rootRoute = createRootRoute({ component: TestLayout });
    const index = createRoute({
      getParentRoute: () => rootRoute,
      path: "/",
      component: () => null,
    });
    const detail = createRoute({
      getParentRoute: () => rootRoute,
      path: "/dashboards/$id",
      loader: ({ params, location }) => {
        seen(params.id, location.searchStr);
      },
      component: () => null,
    });
    const router = createRouter({
      routeTree: rootRoute.addChildren([index, detail]),
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    const host = document.createElement("div");
    const root = createRoot(host);
    try {
      await act(async () => {
        await router.load();
        root.render(createElement(RouterProvider, { router }));
      });
      expect(navigation).toBeDefined();
      await act(async () => {
        await navigation!.preload("/dashboards/d1?edit=1#card");
      });
      expect(seen).toHaveBeenCalledWith("d1", "?edit=1");
      expect(router.state.location.pathname).toBe("/");
      await act(async () => {
        await navigation!.push("/dashboards/d1?edit=1#card");
      });
      expect(router.state.location.pathname).toBe("/dashboards/d1");
      expect(router.state.location.searchStr).toBe("?edit=1");
      expect(router.state.location.hash).toBe("card");
      await act(async () => {
        await navigation!.replace("/dashboards/d1?filter=hello");
      });
      expect(router.state.location.pathname).toBe("/dashboards/d1");
      expect(router.state.location.searchStr).toBe("?filter=hello");
      expect(router.state.location.hash).toBe("");
    } finally {
      act(() => root.unmount());
    }
  });
});
