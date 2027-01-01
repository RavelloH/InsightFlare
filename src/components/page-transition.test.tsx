import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { state, router } = vi.hoisted(() => ({
  state: {
    resolvedLocation: { pathname: "/dashboard", searchStr: "", hash: "" },
    status: "idle",
  },
  router: { push: vi.fn(), replace: vi.fn(), preload: vi.fn(async () => {}) },
}));

vi.mock("@tanstack/react-router", () => ({
  useRouterState: ({ select }: { select: (s: typeof state) => unknown }) =>
    select(state),
}));
vi.mock("@/lib/router", () => ({ useRouter: () => router }));

import { PageTransition } from "@/components/page-transition";
import {
  navigateWithTransition,
  swapPageWithTransition,
} from "@/lib/page-transition";

describe("PageTransition pending navigation", () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let previousUrl: string;

  function render() {
    root.render(
      <PageTransition>
        <div>dashboard</div>
      </PageTransition>,
    );
  }

  const transition = () =>
    host
      .querySelector("[data-page-transition]")
      ?.getAttribute("data-transition");

  async function resolve(pathname: string, searchStr = "", hash = "") {
    state.resolvedLocation = { pathname, searchStr, hash };
    await act(async () => render());
  }

  async function tick(ms: number) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  }

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    state.status = "idle";
    state.resolvedLocation = {
      pathname: "/dashboard",
      searchStr: "?filter=x",
      hash: "",
    };
    previousUrl = window.location.href;
    window.history.replaceState(null, "", "/dashboard");
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => render());
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    window.history.replaceState(null, "", previousUrl);
    vi.useRealTimers();
  });

  it("preserves a pending cross-page click when an earlier same-page filter resolves", async () => {
    await act(async () => {
      navigateWithTransition(router, "/team");
    });
    expect(transition()).toBe("exit");
    await tick(148);
    await resolve("/dashboard");
    expect(transition()).toBe("exit");
    await tick(131);
    expect(router.push).not.toHaveBeenCalled();
    await tick(1);
    expect(router.push).toHaveBeenCalledExactlyOnceWith("/team", {
      scroll: undefined,
    });
    await resolve("/team");
    expect(transition()).toBe("enter");
    await tick(320);
    expect(transition()).toBe("idle");
  });

  it("preserves the original deadline and replace options across multiple query and hash updates", async () => {
    await act(async () => {
      navigateWithTransition(router, "/team", { replace: true, scroll: false });
    });
    await tick(80);
    await resolve("/dashboard", "?filter=y");
    await tick(80);
    await resolve("/dashboard", "?filter=y", "#chart");
    await tick(120);
    expect(router.replace).toHaveBeenCalledExactlyOnceWith("/team", {
      scroll: false,
    });
    expect(router.push).not.toHaveBeenCalled();
    await resolve("/team");
    await tick(320);
    expect(transition()).toBe("idle");
  });

  it("cancels a pending click if a different page actually resolves first", async () => {
    await act(async () => {
      navigateWithTransition(router, "/team");
    });
    await tick(100);
    await resolve("/other");
    await tick(280);
    expect(router.push).not.toHaveBeenCalled();
    expect(transition()).toBe("enter");
    await tick(40);
    expect(transition()).toBe("idle");
  });

  it("plays the transition around a change that keeps the URL", async () => {
    const apply = vi.fn();
    await act(async () => swapPageWithTransition(apply));
    expect(transition()).toBe("exit");
    expect(apply).not.toHaveBeenCalled();
    await tick(280);
    expect(apply).toHaveBeenCalledTimes(1);
    expect(transition()).toBe("enter");
    await tick(320);
    expect(transition()).toBe("idle");
  });

  it("navigates to same-page search changes without an exit animation", async () => {
    await act(async () => {
      navigateWithTransition(router, "/dashboard?filter=y");
    });
    expect(router.push).toHaveBeenCalledExactlyOnceWith("/dashboard?filter=y", {
      scroll: undefined,
    });
    expect(transition()).toBe("idle");
  });

  it("restores the outgoing view when a dispatched navigation settles without changing routes", async () => {
    await act(async () => {
      navigateWithTransition(router, "/team");
    });
    await tick(280);
    expect(router.push).toHaveBeenCalledTimes(1);
    state.status = "pending";
    await act(async () => render());
    state.status = "idle";
    await act(async () => render());
    expect(transition()).toBe("enter");
    await tick(320);
    expect(transition()).toBe("idle");
  });
});
