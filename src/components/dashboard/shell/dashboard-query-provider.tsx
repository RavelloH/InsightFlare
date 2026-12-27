import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { useReportingTimeZone } from "@/components/time-zone-provider";
import { useHydrated } from "@/hooks/use-hydrated";
import {
  replaceUrlWithoutNavigation,
  useLiveSearchParams,
} from "@/lib/dashboard/client/history";
import {
  createDeferredPrivateReadTransport,
  type DeferredPrivateReads,
} from "@/lib/dashboard/client/request";
import { resolveDashboardComparisonQuery } from "@/lib/dashboard/comparison-query";
import { filterQueryKey } from "@/lib/dashboard/filter-query-key";
import { EMPTY_DASHBOARD_FILTER_DOCUMENT } from "@/lib/dashboard/filter-state";
import {
  readDashboardQueryPreferences,
  readReportingTimeZoneFromCookie,
  writeDashboardQueryPreferences,
} from "@/lib/dashboard/query-preferences";
import {
  allowedIntervalsForRange,
  clampIntervalForRange,
  type CustomTimeRange,
  type DashboardInterval,
  DEFAULT_RANGE_PRESET,
  finestIntervalForRange,
  parseFilterDocumentFromSearchParams,
  type RangePreset,
  resolveRangePreset,
  resolveTimeWindow,
  type TimeWindow,
} from "@/lib/dashboard/query-state";
import {
  analyticsFilterRegistry,
  attachFilterScopePreference,
  type FilterDocument,
  type FilterScopePreference,
  filterScopePreferenceFromDocument,
  normalizeFilterDocument,
  parseFilterScopePreference,
} from "@/lib/filter-contract/index";
interface DashboardQueryContextValue {
  range: RangePreset;
  queryReady: boolean;
  window: TimeWindow;
  filters: FilterDocument;
  uiFilters: FilterDocument;
  uiFilterDsl?: string;
  scopePreference: FilterScopePreference;
  customRange: CustomTimeRange | null;
  setRange: (range: RangePreset) => void;
  /** Shows the period that the server has already read data for. */
  adoptWindow: (window: TimeWindow) => void;
  refreshWindow: (explicitNow?: number) => void;
  setCustomRange: (range: CustomTimeRange | null) => void;
  setInterval: (interval: DashboardInterval) => void;
  setUiFilters: (filters: FilterDocument, rawDsl?: string) => void;
  setScopePreference: (preference: FilterScopePreference) => void;
  clearUiFilters: () => void;
  allowedIntervals: DashboardInterval[];
  timeZone: string;
  maxRangeDays?: number;
}
interface DashboardQueryProviderProps {
  children: ReactNode;
  scopeKey?: string;
  maxRangeDays?: number;
  initialWindow?: TimeWindow;
  navigationPending?: boolean;
  initialFilters?: FilterDocument;
  initialScopePreference?: FilterScopePreference;
}
const EMPTY_FILTERS = EMPTY_DASHBOARD_FILTER_DOCUMENT;
const DEFAULT_RANGE: RangePreset = DEFAULT_RANGE_PRESET;
const DashboardQueryContext = createContext<DashboardQueryContextValue | null>(
  null,
);
type DashboardQueryData = Pick<
  DashboardQueryContextValue,
  "range" | "queryReady" | "window" | "filters" | "scopePreference"
>;
type DashboardTimeQuery = Pick<
  DashboardQueryData,
  "range" | "queryReady" | "window"
>;
const DashboardQueryDataContext = createContext<DashboardQueryData | null>(
  null,
);
const DashboardTimeQueryContext = createContext<DashboardTimeQuery | null>(
  null,
);
const DashboardWindowContext = createContext<TimeWindow | null>(null);
const DashboardTimeZoneContext = createContext<string | null>(null);
const DashboardReadyContext = createContext<boolean | null>(null);
const DashboardScopeContext = createContext<FilterScopePreference | null>(null);

function normalizeFilters(
  filters: FilterDocument | undefined | null,
): FilterDocument {
  if (!filters) return EMPTY_FILTERS;
  try {
    const normalized = normalizeFilterDocument(
      filters,
      analyticsFilterRegistry,
    );
    const scopePreference = filterScopePreferenceFromDocument(filters);
    return scopePreference
      ? attachFilterScopePreference(normalized, scopePreference)
      : normalized;
  } catch {
    return EMPTY_FILTERS;
  }
}
function readInitialScopePreference(): FilterScopePreference {
  if (typeof window === "undefined") return "auto";
  return parseFilterScopePreference(window.location.search);
}
function filterDocumentKey(filters: FilterDocument): string {
  return filterQueryKey(normalizeFilters(filters));
}
function persistedRawDsl(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0
    ? value
    : undefined;
}
function normalizeCustomRange(
  range: CustomTimeRange | undefined | null,
): CustomTimeRange | null {
  if (!range) return null;
  if (!Number.isFinite(range.from) || !Number.isFinite(range.to)) return null;
  if (range.from >= range.to) return null;
  return {
    from: Math.max(0, Math.floor(range.from)),
    to: Math.max(1, Math.floor(range.to)),
  };
}
function buildInitialState(
  timeZone: string,
  initialWindow?: TimeWindow,
  initialScope?: FilterScopePreference,
  initialFilters?: FilterDocument,
) {
  const normalizedFilters = normalizeFilters(initialFilters ?? EMPTY_FILTERS);
  const requestedScopePreference =
    initialScope ??
    filterScopePreferenceFromDocument(initialFilters) ??
    readInitialScopePreference();
  const scopePreference = normalizedFilters.root
    ? requestedScopePreference
    : "auto";
  const uiFilters = attachFilterScopePreference(
    normalizedFilters,
    scopePreference,
  );
  if (initialWindow) {
    return {
      range: initialWindow.preset,
      interval: initialWindow.interval,
      customRange:
        initialWindow.preset === "custom"
          ? { from: initialWindow.from, to: initialWindow.to }
          : null,
      uiFilters,
      uiFilterDsl: undefined,
      scopePreference,
    };
  }

  if (typeof window === "undefined") {
    const initialWindow = resolveTimeWindow(DEFAULT_RANGE, Date.now(), {
      timeZone,
    });
    return {
      range: DEFAULT_RANGE as RangePreset,
      interval: initialWindow.interval as DashboardInterval,
      customRange: null as CustomTimeRange | null,
      uiFilters,
      uiFilterDsl: undefined,
      scopePreference,
    };
  }

  const persisted = readDashboardQueryPreferences(document.cookie);
  const persistedRange = resolveRangePreset(persisted.range) as RangePreset;
  const persistedCustomRange = normalizeCustomRange(persisted.customRange);
  const persistedWindow = resolveTimeWindow(persistedRange, Date.now(), {
    customRange: persistedCustomRange ?? undefined,
    interval: persisted.interval,
    timeZone,
  });

  return {
    range: persistedRange,
    interval: persistedWindow.interval,
    customRange: persistedCustomRange,
    uiFilters,
    uiFilterDsl: undefined,
    scopePreference,
  };
}
function clampCustomRangeToMaxDays(
  range: CustomTimeRange | null,
  maxRangeDays?: number,
): CustomTimeRange | null {
  if (!range || !maxRangeDays) return range;
  const maxSpan = maxRangeDays * 24 * 60 * 60 * 1000;
  if (range.to - range.from <= maxSpan) return range;
  return {
    from: Math.max(0, range.to - maxSpan),
    to: range.to,
  };
}
function clampPresetForMaxDays(
  range: RangePreset,
  maxRangeDays?: number,
): RangePreset {
  if (!maxRangeDays) return range;
  if ((range === "6m" || range === "12m") && maxRangeDays <= 90) {
    return "90d";
  }
  if (range === "thisYear" && maxRangeDays <= 90) {
    return "90d";
  }
  return range;
}
export function DashboardQueryProvider({
  children,
  scopeKey = "",
  maxRangeDays,
  initialWindow,
  navigationPending = false,
  initialFilters,
  initialScopePreference,
}: DashboardQueryProviderProps) {
  const { timeZone: managedTimeZone } = useReportingTimeZone();
  const hydrated = useHydrated();
  const routeSearchParams = useLiveSearchParams();
  const routeSearchParamsKey = routeSearchParams.toString();
  // During the first client render after SSR, useSyncExternalStore may still
  // use its server snapshot (an empty search string) for hydration. Capture
  // the browser URL separately so the first analytics query cannot run with
  // an empty filter document and leave its unfiltered result in the cache.
  const initialRouteSearchParamsKeyRef = useRef<string | null>(null);
  if (initialRouteSearchParamsKeyRef.current === null) {
    initialRouteSearchParamsKeyRef.current =
      typeof window === "undefined"
        ? routeSearchParamsKey
        : window.location.search;
  }
  const routeQueryDocument = useMemo(
    () =>
      parseFilterDocumentFromSearchParams(
        new URLSearchParams(routeSearchParamsKey),
      ),
    [routeSearchParamsKey],
  );
  const initialRouteQueryDocument = useMemo(
    () =>
      parseFilterDocumentFromSearchParams(
        new URLSearchParams(initialRouteSearchParamsKeyRef.current ?? ""),
      ),
    [],
  );
  const initialCookieTimeZone =
    typeof document === "undefined"
      ? managedTimeZone
      : readReportingTimeZoneFromCookie(document.cookie);
  const initialWindowRef = useRef(initialWindow);
  const [timeZone, setTimeZone] = useState(
    () => initialWindowRef.current?.timeZone ?? initialCookieTimeZone,
  );
  const [initial] = useState(() =>
    buildInitialState(
      timeZone,
      initialWindowRef.current,
      initialScopePreference,
      initialFilters ?? initialRouteQueryDocument,
    ),
  );
  const [range, setRangeState] = useState<RangePreset>(
    clampPresetForMaxDays(initial.range, maxRangeDays),
  );
  const [interval, setIntervalState] = useState<DashboardInterval>(
    initial.interval,
  );
  const [customRange, setCustomRangeState] = useState<CustomTimeRange | null>(
    clampCustomRangeToMaxDays(initial.customRange, maxRangeDays),
  );
  const [uiFilters, setUiFiltersState] = useState<FilterDocument>(
    initial.uiFilters,
  );
  const [uiFilterDsl, setUiFilterDslState] = useState<string | undefined>(
    initial.uiFilterDsl,
  );
  const [scopePreference, setScopePreferenceState] =
    useState<FilterScopePreference>(initial.scopePreference);
  const [uiFilterDslDocumentKey, setUiFilterDslDocumentKey] = useState(() =>
    initial.uiFilterDsl ? filterDocumentKey(initial.uiFilters) : undefined,
  );
  const [appliedRoute, setAppliedRoute] = useState(() => ({
    scopeKey,
    searchKey: routeSearchParamsKey,
  }));
  // Sync selection before children render, not in passive effects. The URL
  // can already describe the next site while the old outlet is still mounted.
  const selectionChanged =
    appliedRoute.scopeKey !== scopeKey ||
    appliedRoute.searchKey !== routeSearchParamsKey;
  if (!navigationPending && selectionChanged) {
    const searchChanged = appliedRoute.searchKey !== routeSearchParamsKey;
    const realSiteChange =
      Boolean(appliedRoute.scopeKey) && appliedRoute.scopeKey !== scopeKey;
    setAppliedRoute({ scopeKey, searchKey: routeSearchParamsKey });
    if (searchChanged || realSiteChange) {
      const normalized = searchChanged
        ? normalizeFilters(routeQueryDocument)
        : EMPTY_FILTERS;
      const nextScope = normalized.root
        ? parseFilterScopePreference(new URLSearchParams(routeSearchParamsKey))
        : "auto";
      const nextFilters = attachFilterScopePreference(normalized, nextScope);
      const nextKey = filterDocumentKey(nextFilters);
      setScopePreferenceState(nextScope);
      if (filterDocumentKey(uiFilters) !== nextKey)
        setUiFiltersState(nextFilters);
      if (uiFilterDslDocumentKey !== nextKey || realSiteChange) {
        setUiFilterDslState(undefined);
        setUiFilterDslDocumentKey(undefined);
      }
    }
  }

  useEffect(() => {
    setTimeZone(managedTimeZone);
  }, [managedTimeZone]);
  // The SSR cookie may be stale or absent. Don't start a query with its
  // fallback zone while the client manager is resolving the reporting zone.
  const queryReady =
    hydrated &&
    timeZone === managedTimeZone &&
    !navigationPending &&
    !selectionChanged;

  const resolvedWindow = useMemo(
    () =>
      resolveTimeWindow(
        clampPresetForMaxDays(range, maxRangeDays),
        Date.now(),
        {
          customRange: customRange || undefined,
          interval,
          timeZone,
        },
      ),
    [range, maxRangeDays, customRange, interval, timeZone],
  );
  // Belongs to one page: the next one comes with a window of its own, and a
  // range that the viewer picks reads up to now.
  const [adopted, setAdopted] = useState<{
    window: TimeWindow;
    page: TimeWindow | undefined;
  } | null>(null);
  const serverWindow =
    adopted && adopted.page === initialWindow ? adopted.window : initialWindow;
  const canonicalWindow = useMemo(() => {
    // Navigation can supply a newer canonical server window. Reuse it
    // only when the current selection still matches.
    const snapshot = serverWindow;
    const initialCustomRange =
      snapshot?.preset === "custom"
        ? { from: snapshot.from, to: snapshot.to }
        : null;
    const isInitialSelection =
      snapshot &&
      range === snapshot.preset &&
      interval === snapshot.interval &&
      timeZone === snapshot.timeZone &&
      // An adopted window may follow a custom range of the page before.
      (snapshot !== initialWindow ||
        JSON.stringify(customRange) === JSON.stringify(initialCustomRange));
    return isInitialSelection ? snapshot : resolvedWindow;
  }, [
    customRange,
    initialWindow,
    serverWindow,
    interval,
    range,
    resolvedWindow,
    timeZone,
  ]);

  // A refresh is a user action, scoped to this canonical selection.
  // Never resurrect a previous refresh after switching selections or routes.
  const refreshToken = useMemo(
    () => ({ canonicalWindow, scopeKey }),
    [canonicalWindow, scopeKey],
  );
  const [refreshed, setRefreshed] = useState<{
    token: typeof refreshToken;
    window: TimeWindow;
  } | null>(null);
  const activeRefresh =
    refreshed?.token === refreshToken ? refreshed.window : null;
  const windowState = activeRefresh ?? canonicalWindow;
  const refreshWindow = useCallback(
    (explicitNow?: number) => {
      if (
        !queryReady ||
        canonicalWindow.preset === "custom" ||
        (canonicalWindow.preset === "yesterday" && explicitNow === undefined)
      )
        return;
      const now = explicitNow ?? Date.now();
      if (
        !Number.isSafeInteger(now) ||
        (explicitNow === undefined && now < windowState.to - 60_000) ||
        (activeRefresh &&
          now <= activeRefresh.to &&
          canonicalWindow.preset !== "yesterday")
      )
        return;
      const next = resolveTimeWindow(canonicalWindow.preset, now, {
        interval: canonicalWindow.interval,
        timeZone: canonicalWindow.timeZone,
        alignPresetNow: false,
      });
      if (next.to === windowState.to && next.from === windowState.from) return;
      setRefreshed({ token: refreshToken, window: next });
    },
    [
      queryReady,
      canonicalWindow,
      windowState.to,
      windowState.from,
      activeRefresh,
      refreshToken,
    ],
  );
  useEffect(() => {
    const clamped = clampIntervalForRange(
      interval,
      windowState.from,
      windowState.to,
    );
    if (clamped !== interval) {
      setIntervalState(clamped);
    }
  }, [interval, windowState.from, windowState.to]);

  useEffect(() => {
    if (typeof window === "undefined") return;

    writeDashboardQueryPreferences({
      range,
      interval: windowState.interval,
      customRange,
    });
  }, [range, windowState.interval, customRange]);

  useEffect(() => {
    if (typeof window === "undefined" || navigationPending) return;

    const params = new URLSearchParams(window.location.search);
    if (!params.has("scope")) return;
    if (parseFilterDocumentFromSearchParams(params).root) return;

    params.delete("scope");
    const search = params.toString();
    replaceUrlWithoutNavigation(
      `${window.location.pathname}${search ? `?${search}` : ""}${window.location.hash}`,
    );
  }, [routeSearchParamsKey, navigationPending]);

  const setRange = useCallback(
    (next: RangePreset) => {
      setAdopted(null);
      const clampedNext = clampPresetForMaxDays(next, maxRangeDays);
      if (next === "custom" && !customRange) {
        setRangeState(clampedNext);
        return;
      }
      const nextWindow = resolveTimeWindow(clampedNext, Date.now(), {
        customRange: customRange || undefined,
        interval: null,
        timeZone,
      });
      setRangeState(clampedNext);
      setIntervalState(finestIntervalForRange(nextWindow.from, nextWindow.to));
    },
    [customRange, maxRangeDays, timeZone],
  );

  const adoptWindow = useCallback(
    (next: TimeWindow) => {
      setRangeState(next.preset);
      setIntervalState(next.interval);
      setAdopted({ window: next, page: initialWindow });
    },
    [initialWindow],
  );

  const setCustomRange = useCallback(
    (next: CustomTimeRange | null) => {
      const normalized = clampCustomRangeToMaxDays(
        normalizeCustomRange(next),
        maxRangeDays,
      );
      setCustomRangeState(normalized);
      if (normalized) {
        setAdopted(null);
        setRangeState("custom");
        setIntervalState(
          finestIntervalForRange(normalized.from, normalized.to),
        );
      }
    },
    [maxRangeDays],
  );

  const setInterval = useCallback((next: DashboardInterval) => {
    setIntervalState(next);
  }, []);

  const setScopePreference = useCallback((next: FilterScopePreference) => {
    setScopePreferenceState(next);
    setUiFiltersState((current) =>
      attachFilterScopePreference(normalizeFilters(current), next),
    );
  }, []);

  const setUiFilters = useCallback(
    (next: FilterDocument, rawDsl?: string) => {
      const normalized = normalizeFilters(next);
      const nextScope =
        filterScopePreferenceFromDocument(next) ?? scopePreference;
      const scoped = attachFilterScopePreference(normalized, nextScope);
      const nextKey = filterDocumentKey(scoped);
      setUiFiltersState((current) =>
        filterDocumentKey(current) === nextKey ? current : scoped,
      );
      if (rawDsl !== undefined) {
        const persisted = persistedRawDsl(rawDsl);
        setUiFilterDslState(persisted);
        setUiFilterDslDocumentKey(persisted ? nextKey : undefined);
        return;
      }
      if (uiFilterDslDocumentKey !== nextKey) {
        setUiFilterDslState(undefined);
        setUiFilterDslDocumentKey(undefined);
      }
    },
    [scopePreference, uiFilterDslDocumentKey],
  );

  const clearUiFilters = useCallback(() => {
    setUiFiltersState(
      attachFilterScopePreference(EMPTY_FILTERS, scopePreference),
    );
    setUiFilterDslState(undefined);
    setUiFilterDslDocumentKey(undefined);
  }, [scopePreference]);

  const allowedIntervals = useMemo(
    () => allowedIntervalsForRange(windowState.from, windowState.to),
    [windowState.from, windowState.to],
  );

  const filters = useMemo(() => normalizeFilters(uiFilters), [uiFilters]);
  const timeQuery = useMemo<DashboardTimeQuery>(
    () => ({ range, queryReady, window: windowState }),
    [range, queryReady, windowState],
  );
  const queryData = useMemo<DashboardQueryData>(
    () => ({ ...timeQuery, filters, scopePreference }),
    [timeQuery, filters, scopePreference],
  );
  const contextValue = useMemo<DashboardQueryContextValue>(
    () => ({
      range,
      queryReady,
      window: windowState,
      filters,
      uiFilters,
      uiFilterDsl,
      scopePreference,
      customRange,
      setRange,
      adoptWindow,
      refreshWindow,
      setCustomRange,
      setInterval,
      setUiFilters,
      setScopePreference,
      clearUiFilters,
      allowedIntervals,
      timeZone,
      maxRangeDays,
    }),
    [
      range,
      queryReady,
      windowState,
      filters,
      uiFilters,
      uiFilterDsl,
      scopePreference,
      customRange,
      setRange,
      adoptWindow,
      refreshWindow,
      setCustomRange,
      setInterval,
      setUiFilters,
      setScopePreference,
      clearUiFilters,
      allowedIntervals,
      timeZone,
      maxRangeDays,
    ],
  );

  return (
    <DashboardQueryContext.Provider value={contextValue}>
      <DashboardQueryDataContext.Provider value={queryData}>
        <DashboardTimeQueryContext.Provider value={timeQuery}>
          <DashboardWindowContext.Provider value={windowState}>
            <DashboardTimeZoneContext.Provider value={timeZone}>
              <DashboardReadyContext.Provider value={queryReady}>
                <DashboardScopeContext.Provider value={scopePreference}>
                  {children}
                </DashboardScopeContext.Provider>
              </DashboardReadyContext.Provider>
            </DashboardTimeZoneContext.Provider>
          </DashboardWindowContext.Provider>
        </DashboardTimeQueryContext.Provider>
      </DashboardQueryDataContext.Provider>
    </DashboardQueryContext.Provider>
  );
}
function useDashboardQueryContext(): DashboardQueryContextValue {
  const context = useContext(DashboardQueryContext);
  if (!context) {
    const fallbackWindow = resolveTimeWindow(DEFAULT_RANGE);
    return {
      range: DEFAULT_RANGE,
      queryReady: !import.meta.env.SSR,
      window: fallbackWindow,
      filters: EMPTY_FILTERS,
      uiFilters: EMPTY_FILTERS,
      uiFilterDsl: undefined,
      scopePreference: "auto",
      customRange: null,
      setRange: () => {},
      adoptWindow: () => {},
      refreshWindow: () => {},
      setCustomRange: () => {},
      setInterval: () => {},
      setUiFilters: () => {},
      setScopePreference: () => {},
      clearUiFilters: () => {},
      allowedIntervals: ["hour", "day", "week", "month"],
      timeZone: fallbackWindow.timeZone,
      maxRangeDays: undefined,
    };
  }
  return context;
}
export function useDashboardQuery(): DashboardQueryData {
  const context = useContext(DashboardQueryDataContext);
  if (context) return context;
  return {
    range: DEFAULT_RANGE,
    queryReady: !import.meta.env.SSR,
    filters: EMPTY_FILTERS,
    window: resolveTimeWindow(DEFAULT_RANGE),
    scopePreference: "auto",
  };
}
export function useDashboardTimeQuery(): DashboardTimeQuery {
  return (
    useContext(DashboardTimeQueryContext) ?? {
      range: DEFAULT_RANGE,
      queryReady: !import.meta.env.SSR,
      window: resolveTimeWindow(DEFAULT_RANGE),
    }
  );
}
export function useDashboardTimeWindow(): TimeWindow {
  return useContext(DashboardWindowContext) ?? resolveTimeWindow(DEFAULT_RANGE);
}
export function useDashboardTimeZone(): string {
  return (
    useContext(DashboardTimeZoneContext) ??
    resolveTimeWindow(DEFAULT_RANGE).timeZone
  );
}
export function useDashboardQueryReady(): boolean {
  return useContext(DashboardReadyContext) ?? !import.meta.env.SSR;
}
export function useDashboardScopePreference(): FilterScopePreference {
  return useContext(DashboardScopeContext) ?? "auto";
}
export function useDashboardQueryControls() {
  return useDashboardQueryContext();
}

// Route-loader data can outlive the mounted page. Only its first committed
// mount may adopt it; a later mount must use the normal query cache or API.
const mountedDeferredReads = new WeakSet<DeferredPrivateReads>();

/** Bind an SSR handoff to its first hydrated selection. Changing global
 * filters, scope, comparison or time invalidates unused reads permanently
 * for this mounted page, even if the user switches back immediately.
 * Detail drawers and local pagination/sort changes are not global selection.
 */
export function useDashboardDeferredReadTransport(
  reads: DeferredPrivateReads | null | undefined,
) {
  const { queryReady, window, filters } = useDashboardQuery();
  const search = useLiveSearchParams();
  const selection = useMemo(() => {
    if (!reads || !queryReady) return null;
    const urlFilters = parseFilterDocumentFromSearchParams(search);
    const comparison = resolveDashboardComparisonQuery(search, window, filters);
    return JSON.stringify([
      window.from,
      window.to,
      window.interval,
      window.timeZone,
      filterQueryKey(filters),
      filterQueryKey(urlFilters),
      comparison?.mode,
      comparison ? filterQueryKey(comparison.filters) : null,
    ]);
  }, [reads, queryReady, window, filters, search]);
  const [binding, setBinding] = useState(() => ({
    reads,
    selection,
    retired: Boolean(reads && mountedDeferredReads.has(reads)),
  }));
  useEffect(() => {
    if (reads) mountedDeferredReads.add(reads);
  }, [reads]);
  let active = false;
  if (binding.reads !== reads) {
    const retired = Boolean(reads && mountedDeferredReads.has(reads));
    setBinding({ reads, selection, retired });
    active = !retired && selection !== null;
  } else if (!binding.retired && selection !== null) {
    if (binding.selection === null) {
      setBinding({ reads, selection, retired: false });
      active = true;
    } else if (binding.selection !== selection) {
      setBinding({ reads, selection: binding.selection, retired: true });
    } else active = true;
  }
  return useMemo(
    () =>
      active && reads ? createDeferredPrivateReadTransport(reads) : undefined,
    [active, reads],
  );
}
