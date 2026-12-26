import type { CSSProperties } from "react";
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { type DateRange } from "react-day-picker";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Button } from "@insightflare/ui/button";
import { ButtonGroup } from "@insightflare/ui/button-group";
import { Calendar } from "@insightflare/ui/calendar";
import {
  Drawer,
  DrawerClose,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerScrollArea,
  DrawerTitle,
  DrawerTrigger,
} from "@insightflare/ui/drawer";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@insightflare/ui/dropdown-menu";
import { Label } from "@insightflare/ui/label";
import {
  ResponsiveDialog,
  ResponsiveDialogBody,
  ResponsiveDialogContent,
  ResponsiveDialogDescription,
  ResponsiveDialogFooter,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
} from "@insightflare/ui/responsive-dialog";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@insightflare/ui/sheet";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@insightflare/ui/tooltip";
import {
  RiArrowDownSLine,
  RiArrowLeftSLine,
  RiArrowRightSLine,
  RiBarChartGroupedLine,
  RiCalendarLine,
  RiCheckLine,
  RiCloseLine,
  RiFilter3Line,
  RiTimeLine,
} from "@remixicon/react";

import {
  ComparisonPanel,
  ComparisonPanelTitle,
  type ComparisonSettings,
} from "@/components/dashboard/comparison/comparison-panel";
import { FilterActiveCountBadge } from "@/components/dashboard/filters/filter-active-count-badge";
import { FilterPanel } from "@/components/dashboard/filters/filter-panel";
import { useDashboardQueryControls } from "@/components/dashboard/shell/dashboard-query-provider";
import { isLiveListWindow } from "@/components/dashboard/site-pages/common/use-dashboard-query";
import { useIsMobile } from "@/hooks/use-mobile";
import { useRealtimeChannelSelector } from "@/hooks/use-realtime-channel";
import {
  replaceUrlWithoutNavigation,
  useLiveSearchParams,
} from "@/lib/dashboard/client/history";
import {
  type DashboardComparisonSearchState,
  parseDashboardComparisonSearchParams,
  serializeDashboardSearchParams,
  withDashboardComparisonSearchParams,
  withDashboardFilterSearchParams,
} from "@/lib/dashboard/filter-state";
import { intlLocale } from "@/lib/dashboard/format";
import {
  type CustomTimeRange,
  type DashboardInterval,
  normalizeCustomDateRange,
  parseFilterDocumentFromSearchParams,
  type RangePreset,
  serializeFilterScopeToSearchParams,
} from "@/lib/dashboard/query-state";
import {
  analyticsFilterRegistry,
  attachFilterScopePreference,
  type FilterDocument,
  type FilterScope,
  type FilterScopePreference,
  filterScopePreferenceFromDocument,
  formatFilterDsl,
  parseFilterDsl,
  serializeFilterParams,
} from "@/lib/filter-contract/index";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";
import {
  getLiveListStatus,
  isLiveOverview,
  isRealtimeMockEnabled,
  subscribeLiveOverview,
} from "@/lib/realtime/client";
import { usePathname } from "@/lib/router";
import { cn } from "@/lib/utils";

import {
  formatDateSpan,
  INTERVAL_ORDER,
  intervalDisabledReason,
  intervalLabel,
  RANGE_GROUPS,
  rangeGroupLabel,
  rangeLabel,
  ROLLING_RANGE_PRESETS,
  shiftTimeWindow,
  toDateRange,
} from "./dashboard-header-controls/range";
import {
  areRealtimeHeaderStatesEqual,
  RealtimeActiveBadge,
  RealtimeStatusPanel,
  resolveHeaderAnalysisMode,
  selectRealtimeHeaderState,
} from "./dashboard-header-controls/realtime-badge";
import { resolveSiteSection } from "./dashboard-header-controls/realtime-dashboard-state";
interface DashboardHeaderControlsProps {
  locale: Locale;
  messages: AppMessages;
  siteId?: string;
  showControls: boolean;
  showFilterSheet: boolean;
  comparisonDisabled?: boolean;
  filterDisabled?: boolean;
  filterAudience?: "private-dashboard" | "public-share";
  /** Concrete scope selected by the active dashboard page for Auto filters. */
  resolvedScope?: FilterScope;
  showRealtimeBadge?: boolean;
  realtimeHref?: string;
}
const USE_REALTIME_MOCK = isRealtimeMockEnabled();
function FilterTrigger({
  activeFilterCount,
  className,
  compact = false,
  disabled,
  messages,
  onClick,
  scopePreference,
  style,
}: {
  activeFilterCount: number;
  className: string;
  compact?: boolean;
  disabled: boolean;
  messages: AppMessages;
  onClick: () => void;
  scopePreference: FilterScopePreference;
  style?: CSSProperties;
}) {
  const filterButtonLabel =
    scopePreference === "event"
      ? messages.dashboardHeader.filterButtonEvent
      : scopePreference === "session"
        ? messages.dashboardHeader.filterButtonSession
        : scopePreference === "visitor"
          ? messages.dashboardHeader.filterButtonVisitor
          : messages.dashboardHeader.filterButton;

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span tabIndex={disabled ? 0 : undefined} className="inline-flex">
          <Button
            type="button"
            variant="outline"
            size={compact ? "icon" : "default"}
            className={cn(
              className,
              compact &&
                "relative gap-0 p-0 sm:h-8 sm:w-auto sm:gap-2 sm:px-2.5 sm:has-data-[icon=inline-start]:pl-2",
            )}
            disabled={disabled}
            aria-label={filterButtonLabel}
            onClick={onClick}
            style={style}
          >
            <RiFilter3Line
              data-icon="inline-start"
              className={cn(activeFilterCount === 0 && "text-muted-foreground")}
            />
            <AutoResizer
              initial
              animateWidth
              animateHeight={false}
              className="inline-flex min-w-0 items-center"
            >
              <AutoTransition
                as="span"
                className="hidden whitespace-nowrap sm:inline-block"
                duration={0.2}
                initial={false}
                presenceMode="wait"
                transitionKey={scopePreference}
                type="fade"
              >
                {filterButtonLabel}
              </AutoTransition>
            </AutoResizer>
            <FilterActiveCountBadge
              count={activeFilterCount}
              className={
                compact
                  ? "absolute -top-1 -right-2 mr-0 sm:static sm:mr-0"
                  : undefined
              }
            />
          </Button>
        </span>
      </TooltipTrigger>
      {disabled ? (
        <TooltipContent side="bottom">
          {messages.dashboardHeader.filterDisabledRealtime}
        </TooltipContent>
      ) : null}
    </Tooltip>
  );
}
function CompareTrigger({
  active,
  className,
  compact = false,
  disabled,
  messages,
  onClick,
}: {
  active: boolean;
  className: string;
  compact?: boolean;
  disabled: boolean;
  messages: AppMessages;
  onClick: () => void;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span tabIndex={disabled ? 0 : undefined} className="inline-flex">
          <Button
            type="button"
            variant="outline"
            size={compact ? "icon" : "default"}
            className={cn(
              className,
              compact &&
                "gap-0 p-0 sm:h-8 sm:w-auto sm:gap-2 sm:px-2.5 sm:has-data-[icon=inline-start]:pl-2",
            )}
            disabled={disabled}
            aria-label={messages.dashboardHeader.compareButton}
            onClick={onClick}
          >
            <RiBarChartGroupedLine
              data-icon="inline-start"
              className={cn(!active && "text-muted-foreground")}
            />
            <span className="hidden sm:inline">
              {messages.dashboardHeader.compareButton}
            </span>
          </Button>
        </span>
      </TooltipTrigger>
      {disabled ? (
        <TooltipContent side="bottom">
          {messages.dashboardHeader.compareDisabled}
        </TooltipContent>
      ) : null}
    </Tooltip>
  );
}
function comparisonSettingsFromSearchState(
  state: DashboardComparisonSearchState,
  currentFilterDsl: string,
): ComparisonSettings {
  return {
    period: state.mode ?? "previous",
    filterMode: state.filterDocument.root ? "custom" : "current",
    filterDsl: state.filterDocument.root
      ? formatFilterDsl(state.filterDocument)
      : currentFilterDsl,
  };
}
export const DashboardHeaderControls = memo(function DashboardHeaderControls({
  locale,
  messages,
  siteId,
  showControls,
  showFilterSheet,
  comparisonDisabled = false,
  filterDisabled = false,
  filterAudience = "private-dashboard",
  resolvedScope,
  showRealtimeBadge: shouldShowRealtimeBadge = true,
  realtimeHref,
}: DashboardHeaderControlsProps) {
  const searchParams = useLiveSearchParams();
  const livePathname = usePathname() || "/";
  const isMobile = useIsMobile();
  const {
    range,
    window,
    customRange,
    setRange,
    setCustomRange,
    setInterval: setDashboardInterval,
    setUiFilters,
    scopePreference,
    setScopePreference,
    uiFilterDsl,
    allowedIntervals,
    timeZone,
    maxRangeDays,
  } = useDashboardQueryControls();
  const searchParamsKey = searchParams.toString();
  const queryDocument = useMemo(
    () =>
      parseFilterDocumentFromSearchParams(new URLSearchParams(searchParamsKey)),
    [searchParamsKey],
  );
  const comparisonSearchState = useMemo(
    () =>
      parseDashboardComparisonSearchParams(
        new URLSearchParams(searchParamsKey),
      ),
    [searchParamsKey],
  );
  const activeFilterCount = useMemo(
    () => serializeFilterParams(queryDocument, analyticsFilterRegistry).size,
    [queryDocument],
  );
  const filterSuggestionScope =
    resolvedScope ?? (filterDisabled ? undefined : "event");
  const hasActiveFilters = activeFilterCount > 0;
  const headerTriggerClassName =
    "gap-2 transition-[color,background-color,border-color,opacity]";
  const filterTriggerClassName = cn(
    headerTriggerClassName,
    hasActiveFilters &&
      "!border-primary/60 !bg-primary/10 !text-primary hover:!bg-primary/15 hover:!text-primary aria-expanded:!bg-primary/15 dark:!border-primary/60 dark:!bg-primary/20 dark:hover:!bg-primary/25",
  );
  const hasActiveComparison = comparisonSearchState.mode !== undefined;
  const comparisonTriggerClassName = cn(
    headerTriggerClassName,
    hasActiveComparison &&
      "!border-data-comparison/60 !bg-data-comparison/10 !text-data-comparison hover:!bg-data-comparison/15 hover:!text-data-comparison aria-expanded:!bg-data-comparison/15 dark:!border-data-comparison/60 dark:!bg-data-comparison/20 dark:hover:!bg-data-comparison/25",
  );
  const selectedDateRange = useMemo(
    () => toDateRange(customRange?.from, customRange?.to, timeZone),
    [customRange?.from, customRange?.to, timeZone],
  );
  const [customDialogOpen, setCustomDialogOpen] = useState(false);
  const [mobileCompareDrawerOpen, setMobileCompareDrawerOpen] = useState(false);
  const [desktopCompareSheetOpen, setDesktopCompareSheetOpen] = useState(false);
  const [mobileFilterDrawerOpen, setMobileFilterDrawerOpen] = useState(false);
  const [desktopFilterSheetOpen, setDesktopFilterSheetOpen] = useState(false);
  const [mobileTimeDrawerOpen, setMobileTimeDrawerOpen] = useState(false);
  const [mobileRealtimeOpen, setMobileRealtimeOpen] = useState(false);
  const [desktopRealtimeOpen, setDesktopRealtimeOpen] = useState(false);
  const customDialogAfterCloseRef = useRef<"desktop" | "mobile" | null>(null);
  const [periodForwardStack, setPeriodForwardStack] = useState<
    CustomTimeRange[]
  >([]);
  const [pendingCustomRange, setPendingCustomRange] = useState<
    DateRange | undefined
  >(selectedDateRange);
  const [comparisonSettings, setComparisonSettings] =
    useState<ComparisonSettings>(() =>
      comparisonSettingsFromSearchState(
        comparisonSearchState,
        uiFilterDsl ?? "",
      ),
    );
  const realtimeSiteId =
    siteId || (USE_REALTIME_MOCK ? "local-mock-site" : undefined);
  const showRealtimeBadge =
    shouldShowRealtimeBadge &&
    showFilterSheet &&
    (Boolean(siteId) || USE_REALTIME_MOCK);
  const realtimeEnabled = showControls && showRealtimeBadge;
  const liveOverview = useSyncExternalStore(
    subscribeLiveOverview,
    () => isLiveOverview(realtimeSiteId),
    () => false,
  );
  const liveListStatus = useSyncExternalStore(
    subscribeLiveOverview,
    () => getLiveListStatus(realtimeSiteId),
    () => null,
  );
  const realtimeMode = resolveHeaderAnalysisMode(
    filterDisabled,
    hasActiveFilters,
    liveOverview,
  );
  const realtimeHeaderState = useRealtimeChannelSelector(
    realtimeSiteId,
    selectRealtimeHeaderState,
    areRealtimeHeaderStatesEqual,
    { enabled: realtimeEnabled },
  );
  const {
    activeNow,
    status: realtimeStatus,
    snapshotReady: realtimeSnapshotReady,
    presenceReady: realtimePresenceReady,
  } = realtimeHeaderState;

  const orderedAllowedIntervals = INTERVAL_ORDER.filter((value) =>
    allowedIntervals.includes(value),
  );
  const rangeGroups = useMemo(
    () =>
      RANGE_GROUPS.map((group) => ({
        ...group,
        items: group.items.filter((item) => {
          if (!maxRangeDays) return true;
          if (maxRangeDays <= 90) {
            return item !== "6m" && item !== "12m";
          }
          return true;
        }),
      })).filter((group) => group.items.length > 0),
    [maxRangeDays],
  );
  const rangeLabelText = rangeLabel(messages, range);
  const intervalLabelText = intervalLabel(messages, window.interval);
  const pendingNormalized = normalizeCustomDateRange(
    pendingCustomRange,
    timeZone,
  );
  const previousPeriodRange = shiftTimeWindow(
    window.from,
    window.to,
    "previous",
  );
  const inferredNextPeriodRange = shiftTimeWindow(
    window.from,
    window.to,
    "next",
  );
  const canShiftToNextPeriod = !ROLLING_RANGE_PRESETS.has(range);
  const nextPeriodRange = canShiftToNextPeriod
    ? (periodForwardStack[0] ?? inferredNextPeriodRange)
    : null;
  const previousPeriodLabel = messages.dashboardHeader.previousPeriod;
  const nextPeriodLabel = messages.dashboardHeader.nextPeriod;
  const mobileTimeLabel = messages.common.time;
  const cycleLabel = messages.common.cycle;
  const closeLabel = messages.common.close;
  const naturalSelectionText = useMemo(() => {
    if (!pendingCustomRange?.from && !pendingCustomRange?.to) {
      return messages.dashboardHeader.customHint;
    }
    if (pendingCustomRange?.from && !pendingCustomRange?.to) {
      return messages.dashboardHeader.customPendingEnd;
    }
    if (!pendingNormalized) {
      return messages.dashboardHeader.customHint;
    }

    const formatter = new Intl.DateTimeFormat(intlLocale(locale), {
      year: "numeric",
      month: "long",
      day: "numeric",
      timeZone,
    });
    const dayCount = Math.max(
      1,
      Math.round(
        (pendingNormalized.to - pendingNormalized.from) / (24 * 60 * 60 * 1000),
      ),
    );
    return formatI18nTemplate(messages.dashboardHeader.customSelectionSummary, {
      from: formatter.format(new Date(pendingNormalized.from)),
      to: formatter.format(new Date(pendingNormalized.to)),
      days: dayCount,
    });
  }, [
    locale,
    messages.dashboardHeader.customSelectionSummary,
    messages.dashboardHeader.customHint,
    messages.dashboardHeader.customPendingEnd,
    pendingCustomRange?.from,
    pendingCustomRange?.to,
    pendingNormalized,
    timeZone,
  ]);

  useEffect(() => {
    setComparisonSettings(
      comparisonSettingsFromSearchState(
        comparisonSearchState,
        uiFilterDsl ?? "",
      ),
    );
  }, [comparisonSearchState, uiFilterDsl]);

  const handleScopeChange = useCallback(
    (next: FilterScopePreference) => {
      setScopePreference(next);
      const params = queryDocument.root
        ? serializeFilterScopeToSearchParams(searchParams, next)
        : serializeFilterScopeToSearchParams(searchParams, "auto");
      const updated = serializeDashboardSearchParams(params);
      const current = serializeDashboardSearchParams(searchParams);
      if (updated !== current) {
        const target = updated ? `${livePathname}?${updated}` : livePathname;
        replaceUrlWithoutNavigation(target);
      }
    },
    [livePathname, queryDocument, searchParams, setScopePreference],
  );

  const handleComparisonApply = useCallback(
    (settings: ComparisonSettings) => {
      let comparisonFilter: FilterDocument | undefined;
      if (settings.filterMode === "custom" && settings.filterDsl.trim()) {
        try {
          comparisonFilter = parseFilterDsl(
            settings.filterDsl,
            analyticsFilterRegistry,
          );
        } catch {
          comparisonFilter = undefined;
        }
      }

      const params = withDashboardComparisonSearchParams(
        searchParams,
        settings.period,
        comparisonFilter,
      );
      const updated = serializeDashboardSearchParams(params);
      const current = serializeDashboardSearchParams(searchParams);
      if (updated !== current) {
        const target = updated ? `${livePathname}?${updated}` : livePathname;
        replaceUrlWithoutNavigation(target);
      }
      setComparisonSettings(
        comparisonSettingsFromSearchState(
          parseDashboardComparisonSearchParams(params),
          uiFilterDsl ?? "",
        ),
      );
      setMobileCompareDrawerOpen(false);
      setDesktopCompareSheetOpen(false);
    },
    [livePathname, searchParams, uiFilterDsl],
  );

  const handleComparisonCancel = () => {
    setMobileCompareDrawerOpen(false);
    setDesktopCompareSheetOpen(false);
  };

  useEffect(() => {
    setPeriodForwardStack([]);
  }, [siteId]);

  const applyFilterDocument = useCallback(
    (
      nextDocument: FilterDocument,
      rawDsl?: string,
      options?: { readonly closePanel?: boolean },
    ) => {
      const nextScope =
        filterScopePreferenceFromDocument(nextDocument) ?? scopePreference;
      const scopedDocument = attachFilterScopePreference(
        nextDocument,
        nextScope,
      );
      setUiFilters(scopedDocument, rawDsl);
      const filterParams = withDashboardFilterSearchParams(
        searchParams,
        scopedDocument,
      );
      const params = scopedDocument.root
        ? serializeFilterScopeToSearchParams(filterParams, nextScope)
        : serializeFilterScopeToSearchParams(filterParams, "auto");
      const updated = serializeDashboardSearchParams(params);
      const current = serializeDashboardSearchParams(searchParams);
      if (updated !== current) {
        const target = updated ? `${livePathname}?${updated}` : livePathname;
        replaceUrlWithoutNavigation(target);
      }
      if (options?.closePanel !== false) {
        setMobileFilterDrawerOpen(false);
        setDesktopFilterSheetOpen(false);
      }
    },
    [livePathname, scopePreference, searchParams, setUiFilters],
  );

  const openCustomDialogAfterClose = (source: "desktop" | "mobile") => {
    if (customDialogAfterCloseRef.current !== source) return;
    customDialogAfterCloseRef.current = null;
    setCustomDialogOpen(true);
  };

  const handleRangeValueChange = (
    value: RangePreset,
    source: "desktop" | "mobile" = "desktop",
  ) => {
    if (value === "custom") {
      setPendingCustomRange(selectedDateRange);
      customDialogAfterCloseRef.current = source;
      if (source === "mobile") {
        setMobileTimeDrawerOpen(false);
      }
      return;
    }

    setPeriodForwardStack([]);
    setRange(value);
  };

  const handleComparisonClear = () => {
    const params = withDashboardComparisonSearchParams(searchParams, null);
    const updated = serializeDashboardSearchParams(params);
    const current = serializeDashboardSearchParams(searchParams);
    if (updated !== current) {
      const target = updated ? `${livePathname}?${updated}` : livePathname;
      replaceUrlWithoutNavigation(target);
    }
    setComparisonSettings(
      comparisonSettingsFromSearchState(
        parseDashboardComparisonSearchParams(params),
        uiFilterDsl ?? "",
      ),
    );
  };
  const realtimeSection = resolveSiteSection(
    livePathname,
    realtimeHref?.replace(/\/realtime$/, ""),
  );
  const realtimeDashboard = {
    native: realtimeMode === "native",
    live: liveOverview,
    list: liveListStatus,
    // Event records never treat a custom window as live.
    listWindow:
      isLiveListWindow(window) &&
      !(realtimeSection === "events" && window.preset === "custom"),
    section: realtimeSection,
    filtered: hasActiveFilters,
    comparison: hasActiveComparison,
    preset: window.preset,
  };
  const realtimeActions = {
    onClearFilters: () =>
      applyFilterDocument({ ...queryDocument, root: null }, undefined, {
        closePanel: false,
      }),
    onCloseComparison: handleComparisonClear,
    onViewToday: () => handleRangeValueChange("today"),
  };

  const handleIntervalValueChange = (value: DashboardInterval) => {
    if (!orderedAllowedIntervals.includes(value)) return;
    setDashboardInterval(value);
  };

  const handleShiftToPreviousPeriod = () => {
    if (!previousPeriodRange) return;
    setPeriodForwardStack((current) => [
      {
        from: window.from,
        to: window.to,
      },
      ...current,
    ]);
    setCustomRange(previousPeriodRange);
  };

  const handleShiftToNextPeriod = () => {
    if (!canShiftToNextPeriod) return;
    if (periodForwardStack.length > 0) {
      const [nextRange, ...rest] = periodForwardStack;
      setPeriodForwardStack(rest);
      setCustomRange(nextRange);
      return;
    }
    if (!inferredNextPeriodRange) return;
    setCustomRange(inferredNextPeriodRange);
  };

  if (!showControls) return null;

  return (
    <>
      <div className="flex min-w-0 max-w-full flex-wrap items-center justify-end gap-2">
        <div className="flex items-center justify-end gap-2 lg:hidden">
          {showRealtimeBadge ? (
            <Drawer
              open={mobileRealtimeOpen}
              onOpenChange={setMobileRealtimeOpen}
            >
              <RealtimeActiveBadge
                activeNow={activeNow}
                status={realtimeStatus}
                showValue={
                  realtimePresenceReady && realtimeStatus === "connected"
                }
                label={messages.realtime.activeNow}
                messages={messages}
                pulse={
                  (realtimeMode === "native" ||
                    realtimeMode === "incremental") &&
                  realtimeSnapshotReady &&
                  realtimePresenceReady
                }
                open={mobileRealtimeOpen}
                onClick={() => setMobileRealtimeOpen(true)}
              />
              <DrawerContent className="h-[80dvh] max-h-[80dvh] flex flex-col overflow-hidden">
                <DrawerHeader>
                  <DrawerTitle>{messages.realtime.panelTitle}</DrawerTitle>
                  <DrawerDescription>
                    {messages.realtime.panelDescription}
                  </DrawerDescription>
                </DrawerHeader>
                <DrawerScrollArea contentClassName="space-y-4 px-4 pb-6">
                  {mobileRealtimeOpen ? (
                    <RealtimeStatusPanel
                      siteId={realtimeSiteId}
                      messages={messages}
                      dashboard={realtimeDashboard}
                      actions={realtimeActions}
                      locale={locale}
                      realtimeHref={realtimeHref}
                      onNavigate={() => setMobileRealtimeOpen(false)}
                    />
                  ) : null}
                </DrawerScrollArea>
              </DrawerContent>
            </Drawer>
          ) : null}
          {showFilterSheet ? (
            <Drawer
              open={mobileCompareDrawerOpen}
              onOpenChange={setMobileCompareDrawerOpen}
            >
              <CompareTrigger
                active={hasActiveComparison}
                className={comparisonTriggerClassName}
                compact
                disabled={comparisonDisabled}
                messages={messages}
                onClick={() => setMobileCompareDrawerOpen(true)}
              />
              <DrawerContent className="h-[80dvh] max-h-[80dvh] min-h-0 flex flex-col overflow-hidden">
                <DrawerHeader className="shrink-0">
                  <DrawerTitle>
                    <ComparisonPanelTitle messages={messages} />
                  </DrawerTitle>
                  <DrawerDescription>
                    {messages.dashboardHeader.compareSubtitle}
                  </DrawerDescription>
                </DrawerHeader>
                <ComparisonPanel
                  currentFilterDsl={uiFilterDsl ?? ""}
                  initialSettings={comparisonSettings}
                  locale={locale}
                  messages={messages}
                  onApply={handleComparisonApply}
                  onCancel={handleComparisonCancel}
                  onClose={
                    hasActiveComparison
                      ? () => {
                          handleComparisonClear();
                          handleComparisonCancel();
                        }
                      : undefined
                  }
                  resolvedScope={resolvedScope ?? "event"}
                  siteId={siteId}
                  timeWindow={window}
                />
              </DrawerContent>
            </Drawer>
          ) : null}
          {showFilterSheet ? (
            <Drawer
              open={mobileFilterDrawerOpen}
              onOpenChange={setMobileFilterDrawerOpen}
            >
              <FilterTrigger
                activeFilterCount={activeFilterCount}
                className={filterTriggerClassName}
                compact
                disabled={filterDisabled}
                messages={messages}
                onClick={() => setMobileFilterDrawerOpen(true)}
                scopePreference={scopePreference}
              />
              <DrawerContent className="h-[80dvh] max-h-[80dvh] flex flex-col overflow-hidden">
                <DrawerHeader>
                  <DrawerTitle>
                    {messages.dashboardHeader.filterTitle}
                  </DrawerTitle>
                  <DrawerDescription>
                    {messages.dashboardHeader.filterSubtitle}
                  </DrawerDescription>
                </DrawerHeader>
                <div className="min-h-0 flex-1 px-4">
                  <FilterPanel
                    audience={filterAudience}
                    document={queryDocument}
                    expressionText={uiFilterDsl}
                    locale={locale}
                    messages={messages}
                    open={mobileFilterDrawerOpen}
                    resolvedScope={filterSuggestionScope}
                    siteId={siteId}
                    scopePreference={scopePreference}
                    window={window}
                    onApply={applyFilterDocument}
                    onScopeChange={handleScopeChange}
                  />
                </div>
              </DrawerContent>
            </Drawer>
          ) : null}

          <Drawer
            open={mobileTimeDrawerOpen}
            onOpenChange={setMobileTimeDrawerOpen}
          >
            <DrawerTrigger asChild>
              <Button variant="outline">
                <RiTimeLine data-icon="inline-start" />
                {mobileTimeLabel}
              </Button>
            </DrawerTrigger>
            <DrawerContent
              className="max-h-[80dvh]"
              onCloseAutoFocus={() => {
                openCustomDialogAfterClose("mobile");
              }}
            >
              <DrawerHeader>
                <DrawerTitle>{mobileTimeLabel}</DrawerTitle>
                <DrawerDescription>
                  {rangeLabelText} / {intervalLabelText}
                </DrawerDescription>
              </DrawerHeader>

              <DrawerScrollArea contentClassName="space-y-4 px-4 pb-2">
                <div className="space-y-2">
                  <Label>{cycleLabel}</Label>
                  <ButtonGroup className="w-full">
                    <Button
                      type="button"
                      variant="outline"
                      className="flex-1 justify-center"
                      disabled={!previousPeriodRange}
                      onClick={handleShiftToPreviousPeriod}
                    >
                      <RiArrowLeftSLine data-icon="inline-start" />
                      <span>{previousPeriodLabel}</span>
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      className="flex-1 justify-center"
                      disabled={!nextPeriodRange}
                      onClick={handleShiftToNextPeriod}
                    >
                      <span>{nextPeriodLabel}</span>
                      <RiArrowRightSLine data-icon="inline-end" />
                    </Button>
                  </ButtonGroup>
                </div>

                <div className="space-y-3">
                  <Label>{messages.dashboardHeader.range}</Label>
                  {rangeGroups.map((group) => (
                    <div key={group.key} className="space-y-2">
                      <p className="text-[11px] text-muted-foreground">
                        {rangeGroupLabel(messages, group.key)}
                      </p>
                      <div className="grid grid-cols-2 gap-2">
                        {group.items.map((item) => (
                          <Button
                            key={item}
                            type="button"
                            size="sm"
                            variant={range === item ? "default" : "outline"}
                            className="justify-start truncate px-2"
                            onClick={() => {
                              handleRangeValueChange(item, "mobile");
                            }}
                          >
                            <RiCalendarLine data-icon="inline-start" />
                            <span>{rangeLabel(messages, item)}</span>
                          </Button>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>

                <div className="space-y-2">
                  <Label>{messages.dashboardHeader.interval}</Label>
                  <div className="grid grid-cols-3 gap-2">
                    {INTERVAL_ORDER.map((item) => {
                      const enabled = orderedAllowedIntervals.includes(item);
                      const disabledReason = enabled
                        ? undefined
                        : intervalDisabledReason(messages, item);
                      const intervalButton = (
                        <Button
                          type="button"
                          variant={
                            window.interval === item ? "default" : "outline"
                          }
                          className="w-full justify-center overflow-hidden px-2"
                          disabled={!enabled}
                          onClick={() => {
                            handleIntervalValueChange(item);
                          }}
                        >
                          <span className="min-w-0 truncate">
                            {intervalLabel(messages, item)}
                          </span>
                        </Button>
                      );

                      return disabledReason ? (
                        <Tooltip key={item}>
                          <TooltipTrigger asChild>
                            <span className="inline-flex w-full" tabIndex={0}>
                              {intervalButton}
                            </span>
                          </TooltipTrigger>
                          <TooltipContent side="top">
                            {disabledReason}
                          </TooltipContent>
                        </Tooltip>
                      ) : (
                        <span key={item} className="inline-flex w-full">
                          {intervalButton}
                        </span>
                      );
                    })}
                  </div>
                </div>
              </DrawerScrollArea>

              <DrawerFooter>
                <DrawerClose asChild>
                  <Button>
                    <RiCloseLine data-icon="inline-start" />
                    <span>{closeLabel}</span>
                  </Button>
                </DrawerClose>
              </DrawerFooter>
            </DrawerContent>
          </Drawer>
        </div>

        <div className="hidden min-w-0 max-w-full flex-wrap items-center justify-end gap-2 lg:flex">
          {showRealtimeBadge ? (
            <Sheet
              modal={false}
              open={desktopRealtimeOpen}
              onOpenChange={setDesktopRealtimeOpen}
            >
              <RealtimeActiveBadge
                activeNow={activeNow}
                status={realtimeStatus}
                showValue={
                  realtimePresenceReady && realtimeStatus === "connected"
                }
                label={messages.realtime.activeNow}
                messages={messages}
                pulse={
                  (realtimeMode === "native" ||
                    realtimeMode === "incremental") &&
                  realtimeSnapshotReady &&
                  realtimePresenceReady
                }
                open={desktopRealtimeOpen}
                onClick={() => setDesktopRealtimeOpen(true)}
              />
              <SheetContent
                side="right"
                className="flex h-full max-h-screen w-full flex-col data-[side=right]:sm:max-w-lg"
              >
                <SheetHeader>
                  <SheetTitle>{messages.realtime.panelTitle}</SheetTitle>
                  <SheetDescription>
                    {messages.realtime.panelDescription}
                  </SheetDescription>
                </SheetHeader>
                <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-6">
                  {desktopRealtimeOpen ? (
                    <RealtimeStatusPanel
                      siteId={realtimeSiteId}
                      messages={messages}
                      dashboard={realtimeDashboard}
                      actions={realtimeActions}
                      locale={locale}
                      realtimeHref={realtimeHref}
                      onNavigate={() => setDesktopRealtimeOpen(false)}
                    />
                  ) : null}
                </div>
              </SheetContent>
            </Sheet>
          ) : null}
          {showFilterSheet ? (
            <Sheet
              modal={false}
              open={desktopCompareSheetOpen}
              onOpenChange={setDesktopCompareSheetOpen}
            >
              <CompareTrigger
                active={hasActiveComparison}
                className={comparisonTriggerClassName}
                disabled={comparisonDisabled}
                messages={messages}
                onClick={() => setDesktopCompareSheetOpen(true)}
              />
              <SheetContent
                side="right"
                className="flex h-[100dvh] max-h-[100dvh] min-h-0 w-full flex-col overflow-hidden data-[side=right]:sm:max-w-md"
              >
                <SheetHeader className="shrink-0">
                  <SheetTitle>
                    <ComparisonPanelTitle messages={messages} />
                  </SheetTitle>
                  <SheetDescription>
                    {messages.dashboardHeader.compareSubtitle}
                  </SheetDescription>
                </SheetHeader>
                <ComparisonPanel
                  currentFilterDsl={uiFilterDsl ?? ""}
                  initialSettings={comparisonSettings}
                  locale={locale}
                  messages={messages}
                  onApply={handleComparisonApply}
                  onCancel={handleComparisonCancel}
                  onClose={
                    hasActiveComparison
                      ? () => {
                          handleComparisonClear();
                          handleComparisonCancel();
                        }
                      : undefined
                  }
                  resolvedScope={resolvedScope ?? "event"}
                  siteId={siteId}
                  timeWindow={window}
                />
              </SheetContent>
            </Sheet>
          ) : null}
          {showFilterSheet ? (
            <Sheet
              modal={false}
              open={desktopFilterSheetOpen}
              onOpenChange={setDesktopFilterSheetOpen}
            >
              <FilterTrigger
                activeFilterCount={activeFilterCount}
                className={filterTriggerClassName}
                disabled={filterDisabled}
                messages={messages}
                onClick={() => setDesktopFilterSheetOpen(true)}
                scopePreference={scopePreference}
              />
              <SheetContent
                side="right"
                className="flex h-full max-h-screen w-full flex-col data-[side=right]:sm:max-w-md"
              >
                <SheetHeader>
                  <SheetTitle>
                    {messages.dashboardHeader.filterTitle}
                  </SheetTitle>
                  <SheetDescription>
                    {messages.dashboardHeader.filterSubtitle}
                  </SheetDescription>
                </SheetHeader>

                <div className="min-h-0 flex-1 px-4">
                  <FilterPanel
                    audience={filterAudience}
                    document={queryDocument}
                    expressionText={uiFilterDsl}
                    locale={locale}
                    messages={messages}
                    open={desktopFilterSheetOpen}
                    resolvedScope={filterSuggestionScope}
                    siteId={siteId}
                    scopePreference={scopePreference}
                    window={window}
                    onApply={applyFilterDocument}
                    onScopeChange={handleScopeChange}
                  />
                </div>
              </SheetContent>
            </Sheet>
          ) : null}

          <ButtonGroup>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="outline"
                  size="icon"
                  disabled={!previousPeriodRange}
                  aria-label={previousPeriodLabel}
                  onClick={handleShiftToPreviousPeriod}
                >
                  <RiArrowLeftSLine />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom">
                {previousPeriodLabel}
              </TooltipContent>
            </Tooltip>

            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="outline"
                  size="icon"
                  disabled={!nextPeriodRange}
                  aria-label={nextPeriodLabel}
                  onClick={handleShiftToNextPeriod}
                >
                  <RiArrowRightSLine />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom">{nextPeriodLabel}</TooltipContent>
            </Tooltip>
          </ButtonGroup>

          <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild>
              <Button
                variant="outline"
                className="min-w-[156px] justify-between"
              >
                <span className="inline-flex items-center gap-2">
                  <RiCalendarLine
                    data-icon="inline-start"
                    className="text-muted-foreground"
                  />
                  <span>{rangeLabelText}</span>
                </span>
                <RiArrowDownSLine
                  data-icon="inline-end"
                  className="text-muted-foreground"
                />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="end"
              className="w-64"
              onCloseAutoFocus={() => {
                openCustomDialogAfterClose("desktop");
              }}
            >
              <DropdownMenuLabel>
                {messages.dashboardHeader.range}
              </DropdownMenuLabel>
              <DropdownMenuSeparator />
              {rangeGroups.map((group, groupIndex) => (
                <div key={group.key}>
                  {groupIndex > 0 ? <DropdownMenuSeparator /> : null}
                  <DropdownMenuLabel>
                    {rangeGroupLabel(messages, group.key)}
                  </DropdownMenuLabel>
                  <DropdownMenuRadioGroup
                    value={range}
                    onValueChange={(value) => {
                      handleRangeValueChange(value as RangePreset, "desktop");
                    }}
                  >
                    {group.items.map((item) => (
                      <DropdownMenuRadioItem key={item} value={item}>
                        {rangeLabel(messages, item)}
                      </DropdownMenuRadioItem>
                    ))}
                  </DropdownMenuRadioGroup>
                </div>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>

          <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild>
              <Button
                variant="outline"
                className="min-w-[96px] justify-between"
              >
                <span className="inline-flex items-center gap-2">
                  <RiTimeLine
                    data-icon="inline-start"
                    className="text-muted-foreground"
                  />
                  <span>{intervalLabelText}</span>
                </span>
                <RiArrowDownSLine
                  data-icon="inline-end"
                  className="text-muted-foreground"
                />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-52">
              <DropdownMenuLabel>
                {messages.dashboardHeader.interval}
              </DropdownMenuLabel>
              <DropdownMenuSeparator />
              <DropdownMenuRadioGroup
                value={window.interval}
                onValueChange={(value) => {
                  handleIntervalValueChange(value as DashboardInterval);
                }}
              >
                {INTERVAL_ORDER.map((item) =>
                  orderedAllowedIntervals.includes(item) ? (
                    <DropdownMenuRadioItem key={item} value={item}>
                      {intervalLabel(messages, item)}
                    </DropdownMenuRadioItem>
                  ) : (
                    <Tooltip key={item}>
                      <TooltipTrigger asChild>
                        <DropdownMenuItem
                          onSelect={(event) => {
                            event.preventDefault();
                          }}
                          className="cursor-not-allowed text-muted-foreground/80 opacity-60 focus:bg-transparent focus:text-muted-foreground/80"
                        >
                          {intervalLabel(messages, item)}
                        </DropdownMenuItem>
                      </TooltipTrigger>
                      <TooltipContent side="left" sideOffset={8}>
                        {intervalDisabledReason(messages, item)}
                      </TooltipContent>
                    </Tooltip>
                  ),
                )}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      <ResponsiveDialog
        open={customDialogOpen}
        onOpenChange={setCustomDialogOpen}
      >
        <ResponsiveDialogContent desktopClassName="w-fit">
          <ResponsiveDialogHeader>
            <ResponsiveDialogTitle icon={RiCalendarLine}>
              {messages.ranges.custom}
            </ResponsiveDialogTitle>
            <ResponsiveDialogDescription>
              {formatDateSpan(
                locale,
                timeZone,
                customRange?.from,
                customRange?.to,
              ) || messages.dashboardHeader.customRange}
            </ResponsiveDialogDescription>
          </ResponsiveDialogHeader>
          <ResponsiveDialogBody
            className={cn("flex flex-col gap-3", isMobile && "items-center")}
          >
            <Calendar
              mode="range"
              captionLayout="dropdown"
              numberOfMonths={isMobile ? 1 : 2}
              className={cn(isMobile && "mx-auto")}
              selected={pendingCustomRange}
              onSelect={(value) => {
                setPendingCustomRange(value);
              }}
            />
            <p
              className={cn(
                "px-1 text-xs text-muted-foreground",
                isMobile && "text-center",
              )}
            >
              {naturalSelectionText}
            </p>
          </ResponsiveDialogBody>
          <ResponsiveDialogFooter showCloseButton={isMobile}>
            <Button
              onClick={() => {
                if (!pendingNormalized) return;
                setPeriodForwardStack([]);
                setCustomRange(pendingNormalized);
                setCustomDialogOpen(false);
              }}
              disabled={!pendingNormalized}
            >
              <RiCheckLine data-icon="inline-start" />
              <span>{messages.dashboardHeader.customApply}</span>
            </Button>
          </ResponsiveDialogFooter>
        </ResponsiveDialogContent>
      </ResponsiveDialog>
    </>
  );
});
