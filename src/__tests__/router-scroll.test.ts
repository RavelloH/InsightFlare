import { createRootRoute } from "@tanstack/react-router";
import { expect, it, vi } from "vitest";

import { getRouter } from "@/router";

vi.mock("@/routes/__root", () => ({
  ErrorPage: () => null,
  NotFoundPage: () => null,
}));
vi.mock("@/routeTree.gen", () => ({ routeTree: createRootRoute() }));

it("restores scroll positions only when the history entry changes", () => {
  const router = getRouter();
  const at = (key: string | undefined, href: string) => ({
    ...router.latestLocation,
    href,
    state: { ...router.latestLocation.state, __TSR_key: key },
  });
  const restores = (from: string | undefined, to: string | undefined) => {
    router.emit({
      type: "onBeforeLoad",
      fromLocation: at(from, "/?a=1"),
      toLocation: at(to, "/?a=2"),
      pathChanged: false,
      hrefChanged: true,
      hashChanged: false,
    });
    const { scrollRestoration } = router.options;
    return typeof scrollRestoration === "function"
      ? scrollRestoration({ location: router.latestLocation })
      : scrollRestoration;
  };
  // A drawer or filter keeps the key of the entry.
  expect(restores("one", "one")).toBe(false);
  expect(restores("one", "two")).toBe(true);
  expect(restores(undefined, undefined)).toBe(true);
});
