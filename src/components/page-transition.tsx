import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useRouterState } from "@tanstack/react-router";

import {
  type NavigateRequest,
  registerPageSwapHandler,
  registerPageTransitionHandler,
} from "@/lib/page-transition";
import { useRouter } from "@/lib/router";

interface PageTransitionProps {
  children: React.ReactNode;
}

function isDashboardDetailRoute(pathname: string): boolean {
  return /\/(?:visitors|sessions)\/detail(?:\/|$)/.test(pathname);
}

/** Opens at the end of the conversation. */
function isConversationRoute(pathname: string): boolean {
  return /\/app\/conversations\/[^/]/.test(pathname);
}

function scrollPageToTop(behavior: ScrollBehavior) {
  const pageScrollContainer = document.querySelector<HTMLElement>(
    "[data-page-scroll-container], [data-dashboard-scroll-container]",
  );

  if (pageScrollContainer) {
    const scrollTarget =
      pageScrollContainer.querySelector<HTMLElement>(
        "[data-scrollbar-axis='vertical']",
      ) ?? pageScrollContainer;

    scrollTarget.scrollTo({
      top: 0,
      behavior,
    });
    return;
  }

  window.scrollTo({
    top: 0,
    behavior,
  });
}

export function PageTransition({ children }: PageTransitionProps) {
  const EXIT_DURATION_MS = 280;
  const ENTER_DURATION_MS = 320;
  const resolvedLocation = useRouterState({
    select: (state) => state.resolvedLocation ?? state.location,
  });
  const routerStatus = useRouterState({ select: (state) => state.status });
  const pathname = resolvedLocation.pathname;
  const router = useRouter();
  const reduceMotion = useRef(false);
  const exitingRef = useRef(false);
  const navigationStartedRef = useRef(false);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const enterTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingRef = useRef<NavigateRequest | null>(null);
  const exitOriginPathnameRef = useRef<string | null>(null);
  const previousPathnameRef = useRef(pathname);
  const [isReady, setIsReady] = useState(false);
  const [transitionState, setTransitionState] = useState<
    "idle" | "enter" | "exit"
  >("idle");
  const routeKey = `${resolvedLocation.pathname}${resolvedLocation.searchStr}${resolvedLocation.hash}`;

  const performNavigation = useCallback(
    (request: NavigateRequest) => {
      if (request.replace) {
        router.replace(request.href, { scroll: request.scroll });
        return;
      }
      router.push(request.href, { scroll: request.scroll });
    },
    [router],
  );

  const startExit = useCallback(
    (request: NavigateRequest) => {
      let currentUrl: URL;
      let nextUrl: URL;
      try {
        currentUrl = new URL(window.location.href);
        nextUrl = new URL(request.href, window.location.href);
      } catch {
        performNavigation(request);
        return;
      }

      if (
        nextUrl.origin === currentUrl.origin &&
        nextUrl.pathname === currentUrl.pathname
      ) {
        performNavigation(request);
        return;
      }

      const current = `${currentUrl.pathname}${currentUrl.search}${currentUrl.hash}`;
      const destination = `${nextUrl.pathname}${nextUrl.search}${nextUrl.hash}`;
      if (destination === current) return;

      if (reduceMotion.current) {
        performNavigation(request);
        return;
      }

      if (exitingRef.current) return;
      exitingRef.current = true;
      pendingRef.current = request;
      exitOriginPathnameRef.current = currentUrl.pathname;
      if (router.preload) {
        void router.preload(request.href).catch(() => undefined);
      }
      setTransitionState("exit");

      if (timeoutRef.current) {
        clearTimeout(timeoutRef.current);
      }
      timeoutRef.current = setTimeout(() => {
        timeoutRef.current = null;
        const next = pendingRef.current;
        if (!next) return;
        navigationStartedRef.current = true;
        performNavigation(next);
      }, EXIT_DURATION_MS);
    },
    [performNavigation, router],
  );

  const startSwap = useCallback((apply: () => void) => {
    // A navigation already leaving the page wins; just update underneath it.
    if (reduceMotion.current || exitingRef.current) {
      apply();
      return;
    }
    if (timeoutRef.current) clearTimeout(timeoutRef.current);
    if (enterTimeoutRef.current) clearTimeout(enterTimeoutRef.current);
    setTransitionState("exit");
    timeoutRef.current = setTimeout(() => {
      timeoutRef.current = null;
      apply();
      scrollPageToTop("auto");
      setTransitionState("enter");
      enterTimeoutRef.current = setTimeout(() => {
        setTransitionState("idle");
        enterTimeoutRef.current = null;
      }, ENTER_DURATION_MS);
    }, EXIT_DURATION_MS);
  }, []);

  useEffect(() => registerPageSwapHandler(startSwap), [startSwap]);

  useEffect(() => {
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => {
      reduceMotion.current = media.matches;
    };

    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);

  useLayoutEffect(() => {
    const unregister = registerPageTransitionHandler((request) =>
      startExit(request),
    );
    setIsReady(true);
    return unregister;
  }, [startExit]);

  useEffect(() => {
    if (!exitingRef.current) return;

    // An earlier same-page search/hash update can resolve during the exit
    // delay. It does not supersede the pending cross-page click.
    if (
      !navigationStartedRef.current &&
      pathname === exitOriginPathnameRef.current
    ) {
      return;
    }

    if (enterTimeoutRef.current) {
      clearTimeout(enterTimeoutRef.current);
      enterTimeoutRef.current = null;
    }
    if (timeoutRef.current) {
      clearTimeout(timeoutRef.current);
      timeoutRef.current = null;
    }
    const shouldEnter = exitingRef.current && !reduceMotion.current;
    exitingRef.current = false;
    navigationStartedRef.current = false;
    pendingRef.current = null;
    exitOriginPathnameRef.current = null;
    if (shouldEnter) {
      setTransitionState("enter");
      enterTimeoutRef.current = setTimeout(() => {
        setTransitionState("idle");
        enterTimeoutRef.current = null;
      }, ENTER_DURATION_MS);
      return;
    }

    setTransitionState("idle");
  }, [routeKey, pathname]);

  useEffect(() => {
    if (
      routerStatus === "idle" &&
      navigationStartedRef.current &&
      exitingRef.current
    ) {
      // A redirect, cancelled navigation, or same-route resolution may not
      // change the resolved location. Do not leave the outgoing view hidden.
      exitingRef.current = false;
      navigationStartedRef.current = false;
      pendingRef.current = null;
      exitOriginPathnameRef.current = null;
      setTransitionState("enter");
      enterTimeoutRef.current = setTimeout(() => {
        setTransitionState("idle");
        enterTimeoutRef.current = null;
      }, ENTER_DURATION_MS);
    }
  }, [routerStatus]);

  useEffect(() => {
    return () => {
      if (timeoutRef.current) {
        clearTimeout(timeoutRef.current);
        timeoutRef.current = null;
      }
      if (enterTimeoutRef.current) {
        clearTimeout(enterTimeoutRef.current);
        enterTimeoutRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    const previousPathname = previousPathnameRef.current;
    previousPathnameRef.current = pathname;
    if (
      isDashboardDetailRoute(previousPathname) ||
      isDashboardDetailRoute(pathname) ||
      isConversationRoute(pathname)
    ) {
      return;
    }

    scrollPageToTop(reduceMotion.current ? "auto" : "smooth");
  }, [pathname]);

  return (
    <div
      data-page-transition
      data-page-transition-ready={isReady || undefined}
      data-transition={transitionState}
    >
      {children}
    </div>
  );
}
