import { createRouter } from "@tanstack/react-router";

import { preloadPathMessages } from "@/lib/i18n/runtime-messages";
import { ErrorPage, NotFoundPage } from "@/routes/__root";
import { routeTree } from "@/routeTree.gen";

export function getRouter() {
  // Drawers, filters and tabs only change the address and keep the key of the
  // history entry (`lib/dashboard/client/history`). Restoring the scroll
  // positions then would move the page and put a new drawer where the last
  // one was left.
  let samePage = false;
  const router = createRouter({
    routeTree,
    // Hydration reconstructs route context without rerunning beforeLoad.
    hydrate: async () => {
      if (typeof window !== "undefined")
        await preloadPathMessages(window.location.pathname);
    },
    scrollRestoration: () => !samePage,
    defaultPreload: "intent",
    defaultNotFoundComponent: NotFoundPage,
    defaultErrorComponent: ErrorPage,
  });
  router.subscribe("onBeforeLoad", ({ fromLocation, toLocation }) => {
    const key = toLocation.state.__TSR_key;
    samePage = Boolean(key) && fromLocation?.state.__TSR_key === key;
  });
  return router;
}

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof getRouter>;
  }
}
