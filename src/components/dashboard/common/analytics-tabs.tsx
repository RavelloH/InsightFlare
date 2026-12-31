import {
  Fragment,
  memo,
  type ReactElement,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import {
  HORIZONTAL_SCROLLBAR_OPTIONS,
  OverlayScrollbar,
} from "@insightflare/ui/overlay-scrollbar";
import {
  RiAlertLine,
  RiArrowDownSLine,
  RiCalendar2Line,
  RiChatAiLine,
  RiComputerLine,
  RiCursorLine,
  RiDashboardLine,
  RiDatabase2Line,
  RiErrorWarningLine,
  RiFileChartLine,
  RiFileCopyLine,
  RiFileList3Line,
  RiFilter2Line,
  RiFlashlightLine,
  RiGlobalLine,
  RiGroupLine,
  RiLightbulbLine,
  RiLineChartLine,
  RiLinksLine,
  RiListCheck3,
  RiMapPin2Line,
  RiMegaphoneLine,
  RiMoneyDollarCircleLine,
  RiNodeTree,
  RiPlayCircleLine,
  RiPlugLine,
  RiPulseLine,
  RiRepeatLine,
  RiRobot2Line,
  RiRouteLine,
  RiSearchLine,
  RiSettings3Line,
  RiShareForwardLine,
  RiShieldCheckLine,
  RiShoppingCartLine,
  RiSparkling2Line,
  RiSpeedUpLine,
  RiStackLine,
  RiStethoscopeLine,
  RiSurveyLine,
  RiTargetLine,
  RiUser3Line,
} from "@remixicon/react";
import { motion } from "motion/react";

import { useHydrated } from "@/hooks/use-hydrated";
import { useLiveSearchParams } from "@/lib/dashboard/client/history";
import { serializeDashboardSearchParams } from "@/lib/dashboard/filter-state";
import Link from "@/lib/router";
import { usePathname } from "@/lib/router";
import { cn } from "@/lib/utils";
type AnalyticsTabKey =
  | "overview"
  | "insights"
  | "realtime"
  | "traffic"
  | "audience"
  | "conversions"
  | "pages"
  | "referrers"
  | "sessions"
  | "paths"
  | "campaigns"
  | "attribution"
  | "patterns"
  | "events"
  | "custom-analysis"
  | `official-${string}`
  | "funnels"
  | "goals"
  | "revenue"
  | "visitors"
  | "retention"
  | "geo"
  | "devices"
  | "browsers"
  | "performance"
  | "settings"
  | "request-overview"
  | "request-abnormal"
  | "request-normal"
  | "perf-overview"
  | "perf-hotspots"
  | "perf-errors"
  | "perf-samples"
  | "perf-do"
  | "ai-conversations"
  | "ai-workers"
  | "integration-mcp"
  | "integration-grants"
  | "settings-basic"
  | "settings-collection"
  | "settings-plugins"
  | "settings-rules"
  | "settings-reports"
  | "settings-insights"
  | "settings-danger";
interface AnalyticsTabNotice {
  label: string;
  /** News is green, something left to do is yellow. */
  tone: "news" | "pending";
}
export interface AnalyticsTabItem {
  key: AnalyticsTabKey;
  href: string;
  label: string;
  queryKey?: string;
  queryValue?: string;
  queryDefault?: boolean;
  /** Set for a tab that stands for several pages. */
  active?: boolean;
  /** Marks the tab with a dot and says why. */
  notice?: AnalyticsTabNotice;
  menu?: (trigger: ReactElement) => ReactNode;
  /** Draws a divider between this tab and the next one. */
  separatorAfter?: boolean;
}
interface AnalyticsTabsProps {
  items: AnalyticsTabItem[];
  /** Names the navigation when a page has more than one row of tabs. */
  label?: string;
}
export function getAnalyticsSectionIcon(key: string) {
  if (key === "overview") return RiDashboardLine;
  if (key === "request-overview") return RiDashboardLine;
  if (key === "request-abnormal") return RiRobot2Line;
  if (key === "request-normal") return RiShieldCheckLine;
  if (key === "perf-overview") return RiDashboardLine;
  if (key === "perf-hotspots") return RiDatabase2Line;
  if (key === "perf-errors") return RiErrorWarningLine;
  if (key === "perf-samples") return RiListCheck3;
  if (key === "perf-do") return RiStackLine;
  if (key === "ai-conversations") return RiChatAiLine;
  if (key === "ai-workers") return RiSparkling2Line;
  if (key === "integration-mcp") return RiPlugLine;
  if (key === "integration-grants") return RiShieldCheckLine;
  if (key === "insights" || key === "settings-insights") return RiLightbulbLine;
  if (key === "realtime") return RiPulseLine;
  if (key === "traffic") return RiLineChartLine;
  if (key === "audience") return RiGroupLine;
  if (key === "conversions") return RiTargetLine;
  if (key === "pages") return RiFileList3Line;
  if (key === "referrers") return RiShareForwardLine;
  if (key === "sessions") return RiPulseLine;
  if (key === "paths") return RiRouteLine;
  if (key === "campaigns") return RiMegaphoneLine;
  if (key === "attribution") return RiNodeTree;
  if (key === "patterns") return RiCalendar2Line;
  if (key === "events") return RiFlashlightLine;
  if (key === "custom-analysis") return RiFileChartLine;
  if (key === "official-links") return RiLinksLine;
  if (key === "official-site-search") return RiSearchLine;
  if (key === "official-elements") return RiCursorLine;
  if (key === "official-forms") return RiSurveyLine;
  if (key === "official-media") return RiPlayCircleLine;
  if (key === "official-content-interactions") return RiFileCopyLine;
  if (key === "official-page-diagnostics") return RiStethoscopeLine;
  if (key === "official-webmcp") return RiRobot2Line;
  if (key === "official-commerce") return RiShoppingCartLine;
  if (key === "funnels") return RiFilter2Line;
  if (key === "goals") return RiTargetLine;
  if (key === "revenue") return RiMoneyDollarCircleLine;
  if (key === "visitors") return RiUser3Line;
  if (key === "retention") return RiRepeatLine;
  if (key === "geo") return RiMapPin2Line;
  if (key === "devices") return RiComputerLine;
  if (key === "performance") return RiSpeedUpLine;
  if (key === "settings" || key === "settings-basic") return RiSettings3Line;
  if (key === "settings-collection") return RiShieldCheckLine;
  if (key === "settings-plugins") return RiPlugLine;
  if (key === "settings-rules") return RiFilter2Line;
  if (key === "settings-reports") return RiFileChartLine;
  if (key === "settings-danger") return RiAlertLine;
  return RiGlobalLine;
}
function normalizePathname(pathname: string): string {
  if (!pathname || pathname === "/") return pathname || "/";
  return pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
}
function isTabActive(
  item: AnalyticsTabItem,
  normalizedPathname: string,
  searchParams: URLSearchParams,
): boolean {
  if (item.active !== undefined) return item.active;
  const itemPath = normalizePathname(item.href.split("?")[0] || item.href);
  if (item.queryKey) {
    const currentValue =
      searchParams.get(item.queryKey) ??
      (item.queryDefault ? (item.queryValue ?? "") : "");
    return (
      normalizedPathname === itemPath &&
      String(currentValue) === String(item.queryValue ?? "")
    );
  }
  if (item.key === "overview") return normalizedPathname === itemPath;
  return normalizedPathname.startsWith(itemPath);
}
function globalNavigationSearchParams(
  searchParams: URLSearchParams,
): URLSearchParams {
  const next = new URLSearchParams();
  for (const [key, value] of searchParams) {
    if (
      key.startsWith("filter[") ||
      key === "compare" ||
      key.startsWith("compareFilter[") ||
      key === "range" ||
      key === "interval" ||
      key === "timeZone" ||
      key === "scope"
    ) {
      next.append(key, value);
    }
  }
  return next;
}
/** Makes room for the dot as it comes and takes it back as it goes. */
function TabNotice({ notice }: { notice?: AnalyticsTabNotice }) {
  return (
    <AutoResizer animateWidth animateHeight={false} duration={0.2}>
      <AutoTransition
        initial={false}
        duration={0.15}
        transitionKey={notice?.tone ?? "none"}
      >
        {notice ? (
          <span className="flex items-center pl-1.5">
            <span
              className={cn(
                "size-1.5 shrink-0",
                notice.tone === "news"
                  ? "bg-success-indicator"
                  : "bg-warning-indicator",
              )}
            >
              <span className="sr-only">{notice.label}</span>
            </span>
          </span>
        ) : null}
      </AutoTransition>
    </AutoResizer>
  );
}
export const AnalyticsTabs = memo(function AnalyticsTabs({
  items,
  label,
}: AnalyticsTabsProps) {
  const hydrated = useHydrated();
  const pathname = usePathname();
  const searchParams = useLiveSearchParams();
  const normalizedPathname = normalizePathname(pathname || "");
  const scrollHostRef = useRef<HTMLDivElement | null>(null);
  const navRef = useRef<HTMLElement | null>(null);
  const linkRefs = useRef<Map<AnalyticsTabKey, HTMLElement>>(new Map());
  const leftMaskRef = useRef<HTMLDivElement | null>(null);
  const rightMaskRef = useRef<HTMLDivElement | null>(null);
  const leftVisibleRef = useRef(false);
  const rightVisibleRef = useRef(false);
  const frameRef = useRef<number | null>(null);
  const [indicatorState, setIndicatorState] = useState({
    x: 0,
    width: 0,
    visible: false,
  });

  // Tabs on their way out keep their last selection.
  const lastActiveKeyRef = useRef<AnalyticsTabKey | null>(null);
  const pathActiveKey = useMemo(() => {
    const activeItem = items.find((item) =>
      isTabActive(item, normalizedPathname, searchParams),
    );
    if (activeItem) return activeItem.key;
    // A page shows its default section for an unknown query value.
    const defaultItem = items.find(
      (item) =>
        item.queryDefault &&
        normalizedPathname === normalizePathname(item.href.split("?")[0] ?? ""),
    );
    if (defaultItem) return defaultItem.key;
    const last = lastActiveKeyRef.current;
    if (last && items.some((item) => item.key === last)) return last;
    return items[0]?.key ?? null;
  }, [items, normalizedPathname, searchParams]);

  const resolvedActiveKey = pathActiveKey;
  useEffect(() => {
    lastActiveKeyRef.current = resolvedActiveKey;
  }, [resolvedActiveKey]);
  const hrefForItem = useCallback(
    (item: AnalyticsTabItem) => {
      const itemPath = normalizePathname(item.href.split("?")[0] || item.href);
      const nextParams = item.queryKey
        ? new URLSearchParams(searchParams.toString())
        : globalNavigationSearchParams(searchParams);
      if (item.queryKey) {
        if (item.queryDefault) {
          nextParams.delete(item.queryKey);
        } else if (item.queryValue) {
          nextParams.set(item.queryKey, item.queryValue);
        }
      }
      const nextQuery = serializeDashboardSearchParams(nextParams);
      return nextQuery ? `${itemPath}?${nextQuery}` : itemPath;
    },
    [searchParams],
  );

  const applyMaskVisibility = useCallback(
    (showLeft: boolean, showRight: boolean) => {
      if (showLeft !== leftVisibleRef.current) {
        leftVisibleRef.current = showLeft;
        leftMaskRef.current?.classList.toggle("opacity-100", showLeft);
        leftMaskRef.current?.classList.toggle("opacity-0", !showLeft);
      }
      if (showRight !== rightVisibleRef.current) {
        rightVisibleRef.current = showRight;
        rightMaskRef.current?.classList.toggle("opacity-100", showRight);
        rightMaskRef.current?.classList.toggle("opacity-0", !showRight);
      }
    },
    [],
  );

  const syncMasks = useCallback(
    (container?: HTMLDivElement | null) => {
      const current = container ?? scrollHostRef.current;
      if (!current) {
        applyMaskVisibility(false, false);
        return;
      }

      const { scrollLeft, scrollWidth, clientWidth } = current;
      const maxScrollLeft = scrollWidth - clientWidth;
      const canScroll = maxScrollLeft > 1;
      if (!canScroll) {
        applyMaskVisibility(false, false);
        return;
      }

      applyMaskVisibility(scrollLeft > 10, scrollLeft < maxScrollLeft - 10);
    },
    [applyMaskVisibility],
  );

  const scheduleMaskSync = useCallback(
    (container?: HTMLDivElement | null) => {
      if (frameRef.current !== null) {
        cancelAnimationFrame(frameRef.current);
      }
      frameRef.current = requestAnimationFrame(() => {
        frameRef.current = null;
        syncMasks(container);
      });
    },
    [syncMasks],
  );

  const syncIndicator = useCallback(() => {
    if (!resolvedActiveKey || !navRef.current) {
      setIndicatorState((prev) =>
        prev.visible ? { ...prev, visible: false } : prev,
      );
      return;
    }

    const activeLink = linkRefs.current.get(resolvedActiveKey);
    if (!activeLink) {
      setIndicatorState((prev) =>
        prev.visible ? { ...prev, visible: false } : prev,
      );
      return;
    }

    const x = activeLink.offsetLeft;
    const width = activeLink.offsetWidth;
    setIndicatorState((prev) => {
      if (prev.visible && prev.x === x && prev.width === width) return prev;
      return { x, width, visible: true };
    });
  }, [resolvedActiveKey]);
  const syncIndicatorRef = useRef(syncIndicator);

  useLayoutEffect(() => {
    syncIndicatorRef.current = syncIndicator;
    syncIndicator();
  }, [syncIndicator]);

  useEffect(() => {
    const host = scrollHostRef.current;
    if (!host) return;
    const sync = () => {
      syncIndicatorRef.current();
      scheduleMaskSync(host);
    };
    const handleWheel = (event: WheelEvent) => {
      if (!event.shiftKey) return;
      const delta =
        Math.abs(event.deltaY) >= Math.abs(event.deltaX)
          ? event.deltaY
          : event.deltaX;
      if (delta === 0) return;
      event.preventDefault();
      host.scrollLeft += delta;
    };

    host.addEventListener("scroll", sync, { passive: true });
    host.addEventListener("wheel", handleWheel, { passive: false });
    const animationFrame = requestAnimationFrame(() => {
      syncIndicatorRef.current();
      syncMasks(host);
    });

    return () => {
      host.removeEventListener("scroll", sync);
      host.removeEventListener("wheel", handleWheel);
      cancelAnimationFrame(animationFrame);
      if (frameRef.current !== null) {
        cancelAnimationFrame(frameRef.current);
        frameRef.current = null;
      }
    };
  }, [scheduleMaskSync, syncMasks]);

  useEffect(() => {
    if (!navRef.current) return;
    const observer = new ResizeObserver(() => {
      syncIndicator();
      scheduleMaskSync();
    });
    observer.observe(navRef.current);
    if (scrollHostRef.current) observer.observe(scrollHostRef.current);

    if (resolvedActiveKey) {
      const activeLink = linkRefs.current.get(resolvedActiveKey);
      if (activeLink) observer.observe(activeLink);
    }

    return () => observer.disconnect();
  }, [resolvedActiveKey, scheduleMaskSync, syncIndicator]);

  useEffect(() => {
    scheduleMaskSync();
  }, [items, scheduleMaskSync]);

  return (
    <div className="relative">
      <div
        ref={leftMaskRef}
        className="pointer-events-none absolute top-0 bottom-0 left-0 z-10 w-24 bg-gradient-to-r from-background/85 via-background/60 via-45% to-transparent opacity-0 transition-opacity duration-300"
      />
      <div
        ref={rightMaskRef}
        className="pointer-events-none absolute top-0 right-0 bottom-0 z-10 w-24 bg-gradient-to-l from-background/85 via-background/60 via-45% to-transparent opacity-0 transition-opacity duration-300"
      />

      <OverlayScrollbar
        axis="horizontal"
        className="min-w-0"
        contentClassName="w-max min-w-full"
        options={HORIZONTAL_SCROLLBAR_OPTIONS}
        scrollElementRef={scrollHostRef}
      >
        <nav
          ref={navRef}
          aria-label={label?.trim() || "Section navigation"}
          className="relative flex w-max items-center gap-4"
        >
          {items.map((item) => {
            const isActive = resolvedActiveKey === item.key;
            const AnalyticsIcon = getAnalyticsSectionIcon(item.key);
            const className = cn(
              "relative inline-flex items-center gap-1.5 px-2 py-3 text-xs whitespace-nowrap transition-colors",
              isActive
                ? "text-primary"
                : "text-muted-foreground hover:text-foreground",
            );
            const attach = (node: HTMLElement | null) => {
              if (node) linkRefs.current.set(item.key, node);
              else linkRefs.current.delete(item.key);
            };
            const tab = item.menu ? (
              item.menu(
                <button
                  type="button"
                  ref={attach}
                  className={className}
                  disabled={!hydrated}
                  aria-current={isActive ? "page" : undefined}
                >
                  <AnalyticsIcon className="size-3.5" />
                  {item.label}
                  <RiArrowDownSLine className="size-3.5" aria-hidden />
                </button>,
              )
            ) : (
              <Link
                ref={attach}
                href={hrefForItem(item)}
                aria-current={isActive ? "page" : undefined}
                className={className}
              >
                <AnalyticsIcon className="size-3.5" />
                <span className="inline-flex items-center">
                  <span>{item.label}</span>
                  <TabNotice notice={item.notice} />
                </span>
              </Link>
            );

            return (
              <Fragment key={item.key}>
                {tab}
                {item.separatorAfter ? (
                  <span aria-hidden className="h-4 w-px shrink-0 bg-border" />
                ) : null}
              </Fragment>
            );
          })}

          <motion.div
            aria-hidden
            className="pointer-events-none absolute bottom-0 left-0 h-0.5 bg-primary"
            initial={false}
            animate={{
              x: indicatorState.x,
              width: indicatorState.width,
              opacity: indicatorState.visible ? 1 : 0,
            }}
            transition={{
              type: "spring",
              stiffness: 520,
              damping: 40,
              mass: 0.5,
            }}
          />
        </nav>
      </OverlayScrollbar>
    </div>
  );
});
