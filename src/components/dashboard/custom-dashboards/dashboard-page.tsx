import {
  lazy,
  type ReactNode,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@insightflare/ui/alert-dialog";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Button } from "@insightflare/ui/button";
import { Checkbox } from "@insightflare/ui/checkbox";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@insightflare/ui/dropdown-menu";
import { Input } from "@insightflare/ui/input";
import { Label } from "@insightflare/ui/label";
import { PageHeading } from "@insightflare/ui/page-heading";
import {
  ResponsiveDialog,
  ResponsiveDialogBody,
  ResponsiveDialogContent,
  ResponsiveDialogFooter,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
} from "@insightflare/ui/responsive-dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@insightflare/ui/select";
import { Spinner } from "@insightflare/ui/spinner";
import {
  RiAddLine,
  RiArrowGoBackLine,
  RiArrowGoForwardLine,
  RiBarChartBoxLine,
  RiCalendarCheckLine,
  RiCheckLine,
  RiCloseLine,
  RiDeleteBinLine,
  RiEditLine,
  RiFileCopyLine,
  RiFullscreenLine,
  RiLayoutGridLine,
  RiLayoutMasonryLine,
  RiMoreLine,
  RiSettings3Line,
} from "@remixicon/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import {
  useDashboardQuery,
  useDashboardQueryControls,
} from "@/components/dashboard/shell/dashboard-query-provider";
import {
  addPrivateCanvasVisitCard,
  canvasDashboardDetailQueryOptions,
  createCanvasDashboard,
  dashboardKeys,
  DashboardRequestError,
  deleteDashboard,
  previewPrivateCanvasObservedActivity,
  privateScopedCanvasDashboardDetailQueryOptions,
  savePrivateCanvasCardSource,
  savePrivateCanvasDraft,
  savePrivateCanvasVisitProject,
  updateCanvasDashboard,
} from "@/lib/custom-dashboards/client/api";
import {
  type CanvasCardSelection,
  canvasDashboardNavigationHref,
} from "@/lib/custom-dashboards/contract/canvas-http";
import {
  DASHBOARD_LIMITS,
  type DataSource,
} from "@/lib/custom-dashboards/contract/config";
import {
  type DashboardCardV2,
  type DashboardConfigV2,
  isPrivateCanvasAuthoredVisitMetric,
  keepsPrivateScopedCanvasSource,
  PRIVATE_SCOPED_DASHBOARD_STORAGE_VERSION,
  type PrivateCanvasAuthoredVisitMetric,
  privateCanvasConversionCard,
  privateCanvasEventKey,
  privateCanvasObservedHistogram,
  privateCanvasPageEventConversion,
  type PrivateCanvasPreviewCard,
  privateCanvasSourcePreviewQuery,
  privateCanvasTimeGraph,
  privateCanvasVisitProjectState,
  samePrivateCanvasSource,
  withPrivateCanvasPreviewSource,
} from "@/lib/custom-dashboards/contract/config-v2";
import {
  type CanvasDashboardDetail,
  type DashboardTransportDetail,
  PRIVATE_CANVAS_OBSERVED_CAPABILITIES,
  privateCanvasObservedPreviewIdentity,
  type PrivateCanvasObservedPreviewRequest,
  privateCanvasObservedSelectionBlocked,
  type PrivateScopedCanvasDashboardResponse,
} from "@/lib/custom-dashboards/contract/resource-v2";
import {
  BASE_LAYOUT_COLUMNS,
  type CardSize,
  type LayoutColumnCount,
} from "@/lib/custom-dashboards/contract/sizes";
import {
  canvasCardSizes,
  dashboardCanvasCopySources,
  duplicateCanvasCard,
  freshCanvasCopy,
  moveCanvasCard,
  planCanvasCopy,
  putCanvasCard,
  removeCanvasCard,
  resetCanvasLayout,
  resizeCanvasCard,
} from "@/lib/custom-dashboards/editor/canvas-draft";
import type { CopyResource } from "@/lib/custom-dashboards/editor/draft";
import {
  draftHistoryReducer,
  emptyDraftHistory,
} from "@/lib/custom-dashboards/editor/history";
import {
  effectiveLayoutItems,
  isAutomaticLayout,
} from "@/lib/custom-dashboards/layout/solver";
import { withoutCanvasTimeBrush } from "@/lib/custom-dashboards/query/canvas-selection";
import { fetchFunnels } from "@/lib/dashboard/client/data";
import {
  replaceUrlWithoutNavigation,
  useLiveSearchParams,
} from "@/lib/dashboard/client/history";
import type { DeferredPrivateReads } from "@/lib/dashboard/client/request";
import { filterQueryKey } from "@/lib/dashboard/filter-query-key";
import {
  DASHBOARD_FILTER_CONTROL_KEYS,
  serializeDashboardSearchParams,
} from "@/lib/dashboard/filter-state";
import {
  analyticsFilterRegistry,
  attachFilterScopePreference,
  FILTER_DOCUMENT_VERSION,
  formatFilterDsl,
  parseFilterDsl,
} from "@/lib/filter-contract";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";
import { navigateWithTransition } from "@/lib/page-transition";
import { useRouter, useSearchParams } from "@/lib/router";
import { cn } from "@/lib/utils";

import { DashboardAutoRefreshControl } from "./auto-refresh-control";
import {
  activeDashboardRefreshQueries,
  refetchUnchangedDashboardQueries,
  refreshSelection,
  type RefreshSnapshot,
} from "./auto-refresh-state";
import { CanvasCard, useCanvasCardSelection } from "./canvas-card";
import { canvasDefaultTitle } from "./canvas-card-heading";
import { canvasChartLabel, canvasCopy } from "./canvas-editor-copy";
import type { ScopedCardEdit } from "./canvas-editor-dialog";
import { scopedVisitDifference } from "./canvas-editor-model";
import {
  type CanvasExpandTrigger,
  rememberCanvasExpand,
  restoreCanvasExpand,
} from "./canvas-expand-focus";
import { AdvancedOptions, Choice } from "./canvas-form-parts";
import { canvasPresetHeaderGlyph } from "./canvas-preset-glyph";
import {
  dashboardCanvasReadHost,
  privateScopedCanvasSourcePreviewHost,
  privateScopedDashboardCanvasReadHost,
} from "./canvas-read-host";
import { filterFromCanvasMark } from "./canvas-selection-client";
import { scheduleCardRead, siteGoalsQueryOptions } from "./card-data";
import { CardChromeProvider } from "./card-shell";
import { DashboardGrid } from "./dashboard-grid";
import { HoverHint } from "./hover-hint";
import { DashboardReadTransportProvider } from "./read-transport";
import {
  DashboardSettingsFields,
  type DashboardSettingsForm,
} from "./settings-fields";
import {
  type CatalogTeam,
  type SourceCatalog,
  uniqueSiteNames,
  useSourceCatalog,
} from "./source-catalog";

const CanvasEditorDialog = lazy(() =>
  import("./canvas-editor-dialog").then(({ CanvasEditorDialog }) => ({
    default: CanvasEditorDialog,
  })),
);

export interface DashboardPageLinks {
  /** Only this team route mounts the scoped reader after conversion. */
  readonly scopedTeamId?: string;
  /** Where to go after deleting (workspace or team home). */
  readonly home: string;
  readonly dashboard: (id: string) => string;
}

/** Explicit link filters take precedence over saved defaults; unrelated
 * route state (such as edit) must not suppress the default. */
function hasExplicitFilter(search: URLSearchParams): boolean {
  return [...search.keys()].some(
    (key) =>
      key.startsWith("filter[") ||
      key === "scope" ||
      key === "geoCountry" ||
      key === "geoRegion" ||
      key === "geoCity" ||
      (DASHBOARD_FILTER_CONTROL_KEYS as readonly string[]).includes(key),
  );
}

function errorToast(messages: AppMessages, error: unknown) {
  const copy = messages.customDashboards.toasts;
  if (error instanceof DashboardRequestError) {
    if (error.code === "dashboard_source_out_of_scope")
      return toast.error(copy.outOfScope);
    if (error.code === "dashboard_incomplete_card")
      return toast.error(copy.incomplete);
  }
  return toast.error(copy.saveFailed);
}

/** The card's chart glyph, the same one the chart list shows. */
function canvasHeaderIcon(
  card: Pick<PrivateCanvasPreviewCard, "visualization">,
) {
  const id =
    card.visualization.mode === "preset"
      ? card.visualization.presetId
      : card.visualization.presetHint;
  if (id === "metric" || id === "metric-list" || id === "text") return null;
  return (id && canvasPresetHeaderGlyph(id)) || RiBarChartBoxLine;
}

function EditableCard({
  card,
  size,
  columns,
  config,
  messages,
  onChange,
  onEdit,
  onDragStart,
  onDrop,
  children,
}: {
  readonly card: DashboardCardV2;
  readonly size: CardSize;
  readonly columns: LayoutColumnCount;
  readonly config: DashboardConfigV2;
  readonly messages: AppMessages;
  readonly onChange: (config: DashboardConfigV2) => void;
  readonly onEdit: () => void;
  readonly onDragStart: () => void;
  readonly onDrop: () => void;
  readonly children: React.ReactNode;
}) {
  const copy = messages.customDashboards;
  const order = effectiveLayoutItems(config.layout, columns).map(
    (item) => item.cardId,
  );
  const index = order.indexOf(card.id);
  const [over, setOver] = useState(false);
  const [lifted, setLifted] = useState(false);
  const editAfterMenu = useRef(false);
  return (
    <div
      className={cn(
        "group/card relative h-full cursor-grab outline-offset-2 transition-opacity active:cursor-grabbing",
        over && "outline-2 outline-primary",
        lifted && "opacity-40",
      )}
      draggable
      onDoubleClick={(event) => {
        // The card's own menu (portalled, but bubbling through React) and
        // buttons keep their double-clicks.
        const target = event.target as HTMLElement;
        if (target.closest("button, [role=menu], [role=menuitem]")) return;
        onEdit();
      }}
      onDragStart={(event) => {
        event.dataTransfer.effectAllowed = "move";
        setLifted(true);
        onDragStart();
      }}
      onDragEnd={() => setLifted(false)}
      onDragOver={(event) => {
        event.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(event) => {
        event.preventDefault();
        setOver(false);
        onDrop();
      }}
    >
      <CardChromeProvider
        value={{
          icon: canvasHeaderIcon(card),
          actions: (
            // One menu instead of separate edit/more buttons, so the title
            // keeps its width; double-clicking a card also opens the editor.
            <>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label={copy.actions.more}
                  >
                    <RiMoreLine />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  align="end"
                  onCloseAutoFocus={(event) => {
                    // The editor opens once the menu has closed; opened
                    // sooner, the menu takes focus back and closes it.
                    if (!editAfterMenu.current) return;
                    editAfterMenu.current = false;
                    event.preventDefault();
                    onEdit();
                  }}
                >
                  <DropdownMenuItem
                    onSelect={() => {
                      editAfterMenu.current = true;
                    }}
                  >
                    <RiEditLine />
                    {copy.cardActions.edit}
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuSub>
                    <DropdownMenuSubTrigger>
                      {copy.cardActions.size}
                    </DropdownMenuSubTrigger>
                    <DropdownMenuSubContent>
                      {canvasCardSizes(card).map((item) => (
                        <DropdownMenuItem
                          key={item}
                          onSelect={() =>
                            onChange(
                              resizeCanvasCard(config, card.id, item, columns),
                            )
                          }
                        >
                          {item === size ? (
                            <RiCheckLine />
                          ) : (
                            <span className="size-4" />
                          )}
                          {(copy.sizes as Record<string, string>)[item]}
                        </DropdownMenuItem>
                      ))}
                    </DropdownMenuSubContent>
                  </DropdownMenuSub>
                  <DropdownMenuItem
                    disabled={index <= 0}
                    onSelect={() =>
                      onChange(
                        moveCanvasCard(config, card.id, index - 1, columns),
                      )
                    }
                  >
                    {copy.cardActions.moveEarlier}
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    disabled={index < 0 || index >= order.length - 1}
                    onSelect={() =>
                      onChange(
                        moveCanvasCard(config, card.id, index + 1, columns),
                      )
                    }
                  >
                    {copy.cardActions.moveLater}
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    onSelect={() =>
                      onChange(duplicateCanvasCard(config, card.id))
                    }
                  >
                    <RiFileCopyLine />
                    {copy.cardActions.duplicate}
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    variant="destructive"
                    onSelect={() => onChange(removeCanvasCard(config, card.id))}
                  >
                    <RiDeleteBinLine />
                    {copy.cardActions.remove}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </>
          ),
        }}
      >
        {/* Arranging never reloads data: the card body is inert while editing;
            the header actions stay interactive. */}
        <div className="h-full select-none [&_[data-slot=card]>div]:pointer-events-none">
          {children}
        </div>
      </CardChromeProvider>
    </div>
  );
}

function CopyResourceSelect({
  resource,
  messages,
  onChange,
}: {
  resource: CopyResource;
  messages: AppMessages;
  onChange: (value: string) => void;
}) {
  const copy = messages.customDashboards;
  const siteId = resource.siteId ?? "";
  const goals = useQuery(
    siteGoalsQueryOptions(siteId, resource.kind === "goal" && Boolean(siteId)),
  );
  const funnels = useQuery({
    queryKey: ["custom-dashboard", "editor-funnels", siteId],
    queryFn: ({ signal }) =>
      scheduleCardRead(signal, () => fetchFunnels(siteId, { signal })),
    enabled: resource.kind === "funnel" && Boolean(siteId),
    staleTime: 60_000,
  });
  const options =
    resource.kind === "goal"
      ? (goals.data?.data.items ?? [])
      : (funnels.data?.data.items ?? []);
  return (
    <div className="space-y-1.5">
      <Label>
        {resource.cardTitle ||
          (resource.kind === "goal" ? copy.editor.goal : copy.editor.funnel)}
      </Label>
      {siteId ? (
        <Select
          value={resource.selectedId || undefined}
          onValueChange={onChange}
        >
          <SelectTrigger className="w-full">
            <SelectValue
              placeholder={
                resource.kind === "goal"
                  ? copy.editor.goalPlaceholder
                  : copy.editor.funnelPlaceholder
              }
            />
          </SelectTrigger>
          <SelectContent>
            {options.map((item) => (
              <SelectItem key={item.id} value={item.id}>
                {item.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      ) : (
        <p className="text-xs text-destructive">
          {copy.copyDialog.incompatibleResource}
        </p>
      )}
    </div>
  );
}

function useCanvasSavedDefaults(
  dashboardId: string,
  defaults: DashboardConfigV2["defaults"],
  searchParams: URLSearchParams,
  appliedDefaults: { current: string | null },
) {
  const { range: currentRange } = useDashboardQuery();
  const { setRange, setUiFilters, setScopePreference } =
    useDashboardQueryControls();
  const defaultRange = defaults.range.preset;
  const [rangeApplied, setRangeApplied] = useState(
    () => appliedDefaults.current === dashboardId,
  );
  useEffect(() => {
    if (appliedDefaults.current !== dashboardId) {
      appliedDefaults.current = dashboardId;
      if (currentRange !== defaultRange) setRange(defaultRange);
      if (!hasExplicitFilter(searchParams)) {
        const { filterDsl, scopePreference } = defaults;
        try {
          const filters = filterDsl.trim()
            ? parseFilterDsl(filterDsl, analyticsFilterRegistry, {
                audience: "private-dashboard",
              })
            : { version: FILTER_DOCUMENT_VERSION, root: null };
          const scope = filters.root ? scopePreference : "auto";
          setUiFilters(attachFilterScopePreference(filters, scope), filterDsl);
          setScopePreference(scope);
        } catch {
          // Keep historical configurations editable without inheriting another dashboard's filter.
          setUiFilters({ version: FILTER_DOCUMENT_VERSION, root: null }, "");
          setScopePreference("auto");
        }
      }
    }
    setRangeApplied(true);
    // The ref guard applies defaults once per dashboard; later runs (new
    // search params, setters, defaults after a save) only confirm the range.
  }, [
    appliedDefaults,
    currentRange,
    defaults,
    dashboardId,
    defaultRange,
    searchParams,
    setRange,
    setScopePreference,
    setUiFilters,
  ]);
  return rangeApplied;
}

function DashboardBody({
  dashboard,
  userId,
  locale,
  messages,
  catalog,
  links,
  reads,
  appliedDefaults,
}: {
  readonly dashboard: CanvasDashboardDetail;
  readonly userId: string;
  readonly locale: Locale;
  readonly messages: AppMessages;
  readonly catalog: SourceCatalog;
  readonly links: DashboardPageLinks;
  readonly reads?: DeferredPrivateReads | null;
  readonly appliedDefaults: { current: string | null };
}) {
  const copy = messages.customDashboards;
  const router = useRouter();
  const searchParams = useSearchParams();
  const queryClient = useQueryClient();
  const [history, dispatchHistory] = useReducer(
    draftHistoryReducer<DashboardConfigV2>,
    dashboard.canEdit && searchParams.get("edit") === "1"
      ? dashboard.config
      : null,
    emptyDraftHistory<DashboardConfigV2>,
  );
  const draft = history.present;
  const setDraft = useCallback(
    (
      next:
        | DashboardConfigV2
        | null
        | ((current: DashboardConfigV2 | null) => DashboardConfigV2 | null),
    ) =>
      dispatchHistory(
        typeof next === "function"
          ? { type: "update", update: next }
          : { type: "set", next },
      ),
    [],
  );
  const undo = useCallback(() => dispatchHistory({ type: "undo" }), []);
  const redo = useCallback(() => dispatchHistory({ type: "redo" }), []);
  const [columns, setColumns] =
    useState<LayoutColumnCount>(BASE_LAYOUT_COLUMNS);
  const [editorTarget, setEditorTarget] = useState<{
    card?: DashboardCardV2;
    size?: CardSize;
  } | null>(null);
  // The editor stays mounted with its last card while it animates closed.
  const [lastEditorTarget, setLastEditorTarget] = useState(editorTarget);
  // Each opening gets a fresh editor instance (keyed), so its draft starts
  // from the card without a reset effect or a stale first frame.
  const [editorSession, setEditorSession] = useState(0);
  if (editorTarget && editorTarget !== lastEditorTarget) {
    setLastEditorTarget(editorTarget);
    setEditorSession((session) => session + 1);
  }
  const [settingsOpen, setSettingsOpen] = useState(false);
  // A dialog opened while the menu is still closing loses focus to the
  // menu and closes at once; open it only after the menu has closed.
  const settingsAfterMenu = useRef(false);
  const duplicateAfterMenu = useRef(false);
  const [duplicateOpen, setDuplicateOpen] = useState(false);
  const [copyName, setCopyName] = useState("");
  const [sourceReplacements, setSourceReplacements] = useState<
    Record<string, string>
  >({});
  const [resourceReplacements, setResourceReplacements] = useState<
    Record<string, string>
  >({});
  const copySources = useMemo(
    () => dashboardCanvasCopySources(dashboard.config),
    [dashboard.config],
  );
  const copyPlan = useMemo(
    () =>
      planCanvasCopy(
        dashboard.config,
        sourceReplacements,
        resourceReplacements,
      ),
    [dashboard.config, sourceReplacements, resourceReplacements],
  );
  const allCopySourcesReadable = copySources.every(({ key, source }) =>
    source.type === "site"
      ? catalog.sites.some(
          (site) => site.id === (sourceReplacements[key] ?? source.siteId),
        )
      : catalog.teams.some(
          (team) => team.id === (sourceReplacements[key] ?? source.teamId),
        ),
  );
  const [settings, setSettings] = useState<DashboardSettingsForm>({
    name: dashboard.name,
    description: dashboard.description,
    visibility: dashboard.visibility,
  });
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [dragging, setDragging] = useState<string | null>(null);
  const expandTrigger = useRef<CanvasExpandTrigger | null>(null);
  const [expanded, setExpanded] = useState<{
    card: DashboardCardV2;
    size: CardSize;
  } | null>(null);
  // The card outlives the open state so the dialog keeps it while closing.
  const [expandOpen, setExpandOpen] = useState(false);

  const editing = draft !== null;
  const config = draft ?? dashboard.config;
  const dirty = editing && draft !== dashboard.config;
  const cards = useMemo(
    () => new Map(config.cards.map((card) => [card.id, card])),
    [config.cards],
  );
  const canvasSelection = useCanvasCardSelection();
  const canvasHost = useMemo(
    () => dashboardCanvasReadHost(userId, dashboard.id, dashboard.revision),
    [userId, dashboard.id, dashboard.revision],
  );
  const savedCards = useMemo(
    () => new Map(dashboard.config.cards.map((card) => [card.id, card])),
    [dashboard.config.cards],
  );
  const siteNames = useMemo(
    () => uniqueSiteNames(catalog.sites),
    [catalog.sites],
  );
  const renderCard = (card: DashboardCardV2, size: CardSize, focus = false) => {
    return (
      <CanvasCard
        card={card}
        size={size}
        locale={locale}
        messages={messages}
        host={canvasHost}
        selection={canvasSelection}
        sourceLabel={catalog.label}
        siteNames={siteNames}
        onSelect={(mark, datasets) => {
          const scoped = filterFromCanvasMark(
            mark,
            card,
            datasets,
            currentFilters,
          );
          if (scoped)
            setUiFilters(
              attachFilterScopePreference(scoped.filter, currentScope),
              formatFilterDsl(scoped.filter),
            );
          else toast.info(canvasCopy(locale, "selectionNotApplicable"));
        }}
        draftConfig={draft ?? undefined}
        savedCard={savedCards.get(card.id)}
        focus={focus}
      />
    );
  };

  // Each visit gets its saved defaults. A revision-only remount (saving
  // settings/cards) must keep the viewer's temporary analysis selection.
  const defaultRange = dashboard.config.defaults.range.preset;
  const {
    range: currentRange,
    window: currentWindow,
    queryReady,
    filters: currentFilters,
    scopePreference: currentScope,
  } = useDashboardQuery();
  const { setUiFilters, refreshWindow } = useDashboardQueryControls();
  const defaultFilters = withoutCanvasTimeBrush(currentFilters);
  const hasTemporaryBrush = defaultFilters !== currentFilters;
  const rangeApplied = useCanvasSavedDefaults(
    dashboard.id,
    dashboard.config.defaults,
    searchParams,
    appliedDefaults,
  );

  const liveSearch = useLiveSearchParams().toString();
  const selection = refreshSelection(
    currentWindow,
    JSON.stringify([liveSearch, filterQueryKey(currentFilters), currentScope]),
  );
  const [refreshSnapshot, setRefreshSnapshot] =
    useState<RefreshSnapshot | null>(null);
  const [hasRefreshed, setHasRefreshed] = useState(false);
  const refreshPending = useRef(false);
  const activeRefreshSnapshot =
    refreshSnapshot?.selection === selection ? refreshSnapshot : null;
  useEffect(() => {
    if (refreshSnapshot && !activeRefreshSnapshot) setRefreshSnapshot(null);
  }, [refreshSnapshot, activeRefreshSnapshot]);
  const refresh = useCallback(() => {
    if (editing || !queryReady || !rangeApplied || refreshPending.current)
      return false;
    const previous = activeDashboardRefreshQueries(queryClient);
    if (previous.some((query) => query.state.fetchStatus !== "idle"))
      return false;
    const at = Date.now();
    refreshPending.current = true;
    setHasRefreshed(true);
    setRefreshSnapshot({
      at,
      selection,
      previous: new Map(previous.map((query) => [query.queryHash, query])),
    });
    refreshWindow(at);
    return true;
  }, [
    editing,
    queryReady,
    rangeApplied,
    queryClient,
    selection,
    refreshWindow,
  ]);
  useEffect(() => {
    if (!refreshSnapshot) return;
    // Wait for the committed query observers to adopt their new time keys.
    // Only keys that did not move need an explicit refetch.
    const timer = window.setTimeout(() => {
      refreshPending.current = false;
      if (activeRefreshSnapshot && !editing && queryReady)
        void refetchUnchangedDashboardQueries(
          queryClient,
          activeRefreshSnapshot,
        );
    }, 0);
    return () => {
      window.clearTimeout(timer);
      refreshPending.current = false;
    };
  }, [
    refreshSnapshot,
    activeRefreshSnapshot,
    editing,
    queryReady,
    queryClient,
  ]);

  // ?edit=1 only opens the editor once (after creation); drop it so a reload
  // or a shared link shows the saved dashboard.
  useEffect(() => {
    if (searchParams.get("edit") !== "1") return;
    const params = new URLSearchParams(searchParams);
    params.delete("edit");
    const query = serializeDashboardSearchParams(params);
    const path = links.dashboard(dashboard.id);
    replaceUrlWithoutNavigation(query ? `${path}?${query}` : path);
  }, [dashboard.id, links, searchParams]);

  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  const store = useCallback(
    (next: CanvasDashboardDetail) => {
      queryClient.setQueryData(dashboardKeys.canvasDetail(userId, next.id), {
        dashboard: next,
      });
      void queryClient.invalidateQueries({
        queryKey: [...dashboardKeys.all(userId), "list"],
      });
    },
    [queryClient, userId],
  );
  const onConflict = useCallback(() => {
    // Keep the draft: the user decides whether to reload and lose it.
    toast.error(copy.toasts.conflict, {
      action: {
        label: copy.toasts.reload,
        onClick: () => {
          setDraft(null);
          void queryClient.invalidateQueries({
            queryKey: dashboardKeys.canvasDetail(userId, dashboard.id),
          });
        },
      },
    });
  }, [copy.toasts, dashboard.id, queryClient, setDraft, userId]);

  const save = useMutation({
    mutationFn: (input: Parameters<typeof updateCanvasDashboard>[1]) =>
      updateCanvasDashboard(dashboard.id, input),
    onSuccess: ({ dashboard: next }) => {
      store(next);
      toast.success(copy.toasts.saved);
    },
    onError: (error) =>
      error instanceof DashboardRequestError &&
      error.code === "dashboard_revision_conflict"
        ? onConflict()
        : errorToast(messages, error),
  });
  const remove = useMutation({
    mutationFn: () => deleteDashboard(dashboard.id),
    onSuccess: () => {
      queryClient.removeQueries({
        queryKey: dashboardKeys.canvasDetail(userId, dashboard.id),
      });
      void queryClient.invalidateQueries({
        queryKey: [...dashboardKeys.all(userId), "list"],
      });
      toast.success(copy.toasts.deleted);
      navigateWithTransition(router, links.home);
    },
    onError: (error) => errorToast(messages, error),
  });
  const duplicate = useMutation({
    mutationFn: () =>
      createCanvasDashboard({
        teamId: dashboard.teamId,
        name: copyName.trim(),
        description: dashboard.description,
        icon: dashboard.icon,
        visibility: "private",
        config: freshCanvasCopy(copyPlan.config),
      }),
    onSuccess: ({ dashboard: next }) => {
      setDuplicateOpen(false);
      store(next);
      toast.success(copy.toasts.duplicated);
      navigateWithTransition(router, links.dashboard(next.id));
    },
    onError: (error) => errorToast(messages, error),
  });

  const meta = [
    dashboard.description,
    dashboard.visibility === "team" ? copy.shared : "",
    dashboard.isOwner
      ? ""
      : formatI18nTemplate(copy.owner, { name: dashboard.ownerName }),
  ].filter(Boolean);
  const automatic = isAutomaticLayout(config.layout, columns);

  const conversionTeam =
    links.scopedTeamId === dashboard.teamId &&
    dashboard.canEdit &&
    dashboard.isOwner &&
    dashboard.visibility === "private" &&
    dashboard.storedConfigVersion === 2
      ? catalog.teams.find((team) => team.id === dashboard.teamId)
      : undefined;
  const convertible = conversionTeam
    ? privateCanvasConversionCard(dashboard.config)
    : null;
  const [conversionOpen, setConversionOpen] = useState(false);
  const [conversionSource, setConversionSource] = useState<DataSource | null>(
    null,
  );
  const convert = useMutation({
    mutationFn: (source: DataSource) => {
      if (!convertible || !conversionTeam || source.type === "site")
        throw new Error("invalid_dashboard");
      return savePrivateCanvasCardSource(
        dashboard.id,
        convertible.card.id,
        {
          expectedRevision: dashboard.revision,
          source,
        },
        "convert",
      );
    },
    onSuccess: () => {
      const params = new URLSearchParams(searchParams);
      params.delete("edit");
      const href = canvasDashboardNavigationHref(
        links.dashboard(dashboard.id) + "?" + params.toString(),
        {
          privateScopedConfigVersion: PRIVATE_SCOPED_DASHBOARD_STORAGE_VERSION,
        },
      );
      setConversionOpen(false);
      void queryClient.invalidateQueries({
        queryKey: dashboardKeys.list(userId, dashboard.teamId),
        exact: true,
      });
      queryClient.removeQueries({
        queryKey: dashboardKeys.canvasDetail(userId, dashboard.id),
        exact: true,
      });
      navigateWithTransition(router, href, { replace: true });
    },
    onError: async (error) => {
      if (
        error instanceof DashboardRequestError &&
        error.code === "dashboard_revision_conflict"
      ) {
        toast.error(copy.toasts.conflict);
        setConversionOpen(false);
        await queryClient.invalidateQueries({
          queryKey: dashboardKeys.canvasDetail(userId, dashboard.id),
          exact: true,
        });
      } else {
        errorToast(messages, error);
      }
    },
  });

  const viewActions = (
    <>
      {convertible && conversionTeam && !catalog.loading ? (
        <Button
          type="button"
          variant="outline"
          onClick={() => {
            setConversionSource(null);
            setConversionOpen(true);
          }}
        >
          {canvasCopy(locale, "convertSource")}
        </Button>
      ) : null}
      {dashboard.canEdit ? (
        <Button type="button" onClick={() => setDraft(dashboard.config)}>
          <RiEditLine data-icon="inline-start" />
          {copy.actions.edit}
        </Button>
      ) : null}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="outline"
            size="icon"
            aria-label={copy.actions.more}
          >
            <RiMoreLine />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          onCloseAutoFocus={(event) => {
            if (duplicateAfterMenu.current) {
              duplicateAfterMenu.current = false;
              event.preventDefault();
              setCopyName(
                formatI18nTemplate(copy.copySuffix, {
                  name: dashboard.name,
                }).slice(0, 120),
              );
              setSourceReplacements({});
              setResourceReplacements({});
              setDuplicateOpen(true);
              return;
            }
            if (!settingsAfterMenu.current) return;
            settingsAfterMenu.current = false;
            event.preventDefault();
            setSettingsOpen(true);
          }}
        >
          {dashboard.canEdit &&
          currentRange !== "custom" &&
          currentRange !== dashboard.config.defaults.range.preset ? (
            <DropdownMenuItem
              disabled={save.isPending}
              onSelect={() =>
                save.mutate(
                  {
                    expectedRevision: dashboard.revision,
                    config: {
                      ...dashboard.config,
                      defaults: {
                        ...dashboard.config.defaults,
                        range: { preset: currentRange },
                      },
                    },
                  },
                  {
                    onSuccess: () =>
                      toast.success(copy.toasts.defaultRangeSaved),
                  },
                )
              }
            >
              <RiCalendarCheckLine />
              {copy.actions.saveDefaultRange}
            </DropdownMenuItem>
          ) : null}
          {hasTemporaryBrush ? (
            <DropdownMenuItem
              onSelect={() =>
                setUiFilters(defaultFilters, formatFilterDsl(defaultFilters))
              }
            >
              <RiCloseLine />
              {canvasCopy(locale, "clearTimeBrush")}
            </DropdownMenuItem>
          ) : null}
          {dashboard.canEdit &&
          (formatFilterDsl(defaultFilters) !==
            dashboard.config.defaults.filterDsl ||
            currentScope !== dashboard.config.defaults.scopePreference) ? (
            <DropdownMenuItem
              disabled={save.isPending}
              onSelect={() =>
                save.mutate(
                  {
                    expectedRevision: dashboard.revision,
                    config: {
                      ...dashboard.config,
                      defaults: {
                        ...dashboard.config.defaults,
                        filterDsl: formatFilterDsl(defaultFilters),
                        scopePreference: defaultFilters.root
                          ? currentScope
                          : "auto",
                      },
                    },
                  },
                  {
                    onSuccess: () =>
                      toast.success(copy.toasts.defaultFiltersSaved),
                  },
                )
              }
            >
              <RiCheckLine />
              {hasTemporaryBrush
                ? canvasCopy(locale, "saveFiltersWithoutTimeBrush")
                : copy.actions.saveDefaultFilters}
            </DropdownMenuItem>
          ) : null}
          {dashboard.canEdit ? (
            <DropdownMenuItem
              onSelect={() => {
                settingsAfterMenu.current = true;
              }}
            >
              <RiSettings3Line />
              {copy.actions.settings}
            </DropdownMenuItem>
          ) : null}
          <DropdownMenuItem
            disabled={duplicate.isPending}
            onSelect={() => {
              duplicateAfterMenu.current = true;
            }}
          >
            <RiFileCopyLine />
            {copy.actions.duplicate}
          </DropdownMenuItem>
          {dashboard.canDelete ? (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                variant="destructive"
                onSelect={() => setDeleteOpen(true)}
              >
                <RiDeleteBinLine />
                {copy.actions.delete}
              </DropdownMenuItem>
            </>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  );
  useEffect(() => {
    if (!editing || editorTarget) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest("input, textarea, select, [contenteditable='true']"))
        return;
      const key = event.key.toLowerCase();
      if (key === "z" && !event.shiftKey) {
        event.preventDefault();
        undo();
      } else if ((key === "z" && event.shiftKey) || key === "y") {
        event.preventDefault();
        redo();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [editing, editorTarget, redo, undo]);

  const editActions = (
    <>
      <Button
        type="button"
        variant="outline"
        onClick={() => setEditorTarget({})}
      >
        <RiAddLine data-icon="inline-start" />
        {copy.actions.addCard}
      </Button>
      <Button
        type="button"
        variant="outline"
        disabled={save.isPending}
        onClick={() => {
          if (dirty && !window.confirm(copy.unsavedChanges)) return;
          setDraft(null);
        }}
      >
        <RiCloseLine data-icon="inline-start" />
        {copy.actions.cancel}
      </Button>
      <Button
        type="button"
        disabled={save.isPending}
        onClick={() => {
          if (!draft) return;
          if (!dirty) {
            setDraft(null);
            return;
          }
          save.mutate(
            { expectedRevision: dashboard.revision, config: draft },
            { onSuccess: () => setDraft(null) },
          );
        }}
      >
        {save.isPending ? (
          <Spinner data-icon="inline-start" />
        ) : (
          <RiCheckLine data-icon="inline-start" />
        )}
        {save.isPending ? copy.actions.saving : copy.actions.save}
      </Button>
    </>
  );

  const content = (
    <div className="space-y-4">
      <DashboardAutoRefreshControl
        dashboardId={dashboard.id}
        userId={userId}
        messages={messages}
        paused={editing || !queryReady || !rangeApplied}
        onRefresh={refresh}
      />
      <PageHeading
        title={dashboard.name}
        subtitle={meta.join(" · ")}
        actions={
          <AutoTransition
            transitionKey={editing ? "edit" : "view"}
            type="fade"
            duration={0.18}
            initial={false}
            className="flex flex-wrap items-center justify-end gap-2"
          >
            {editing ? editActions : viewActions}
          </AutoTransition>
        }
      />
      <AutoResizer initial={false} duration={0.2}>
        <AutoTransition
          transitionKey={editing ? "editing" : "viewing"}
          type="fade"
          duration={0.18}
          initial={false}
        >
          {editing ? (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border border-border bg-muted/40 py-1.5 pr-1.5 pl-3 text-xs text-muted-foreground">
              <RiLayoutGridLine className="size-4 shrink-0" aria-hidden />
              <span className="min-w-0 flex-1">
                <span className="text-foreground">
                  {formatI18nTemplate(copy.editing, {
                    columns,
                    mode: automatic ? copy.layoutAuto : copy.layoutCustom,
                  })}
                </span>
                <span className="hidden md:inline">
                  {" · "}
                  {copy.editingHint}
                </span>
              </span>
              <div className="flex items-center gap-1">
                <AutoTransition
                  transitionKey={automatic ? "automatic" : "custom"}
                  type="fade"
                  duration={0.18}
                  initial={false}
                >
                  {!automatic ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={() =>
                        setDraft((current) =>
                          current
                            ? resetCanvasLayout(current, columns)
                            : current,
                        )
                      }
                    >
                      <RiLayoutMasonryLine data-icon="inline-start" />
                      {copy.actions.resetLayout}
                    </Button>
                  ) : (
                    <span />
                  )}
                </AutoTransition>
                <HoverHint content={`${copy.actions.undo} (Ctrl+Z)`}>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    disabled={history.past.length === 0}
                    aria-label={copy.actions.undo}
                    onClick={undo}
                  >
                    <RiArrowGoBackLine />
                  </Button>
                </HoverHint>
                <HoverHint content={`${copy.actions.redo} (Ctrl+Shift+Z)`}>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    disabled={history.future.length === 0}
                    aria-label={copy.actions.redo}
                    onClick={redo}
                  >
                    <RiArrowGoForwardLine />
                  </Button>
                </HoverHint>
              </div>
            </div>
          ) : (
            <span />
          )}
        </AutoTransition>
      </AutoResizer>
      <AutoTransition
        transitionKey={config.cards.length === 0 ? "empty" : "grid"}
        type="fade"
        duration={0.18}
        initial={false}
      >
        {config.cards.length === 0 ? (
          <p className="border border-dashed border-border px-4 py-10 text-center text-sm text-muted-foreground">
            {copy.empty}
          </p>
        ) : (
          // SSR planned card reads for the default range; hand them over only
          // once that range is applied so the first render matches them.
          <DashboardReadTransportProvider
            ready={rangeApplied}
            reads={
              !hasRefreshed && rangeApplied && currentRange === defaultRange
                ? reads
                : null
            }
          >
            <DashboardGrid
              layout={config.layout}
              onColumnsChange={setColumns}
              renderCard={(placement) => {
                const card = cards.get(placement.cardId);
                if (!card) return null;
                const body = renderCard(card, placement.size);
                if (!draft) {
                  return (
                    <div className="group/card h-full">
                      <CardChromeProvider
                        value={{
                          icon: canvasHeaderIcon(card),
                          actions: (
                            <HoverHint content={copy.card.expand}>
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon-xs"
                                className="opacity-0 transition-opacity group-hover/card:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100"
                                aria-label={copy.card.expand}
                                data-canvas-expand-dashboard={dashboard.id}
                                data-canvas-expand-card={card.id}
                                onClick={(event) => {
                                  expandTrigger.current = rememberCanvasExpand(
                                    event.currentTarget,
                                    dashboard.id,
                                    card.id,
                                  );
                                  setExpanded({ card, size: placement.size });
                                  setExpandOpen(true);
                                }}
                              >
                                <RiFullscreenLine />
                              </Button>
                            </HoverHint>
                          ),
                        }}
                      >
                        {body}
                      </CardChromeProvider>
                    </div>
                  );
                }
                return (
                  <EditableCard
                    card={card}
                    size={placement.size}
                    columns={columns}
                    config={draft}
                    messages={messages}
                    onChange={setDraft}
                    onEdit={() =>
                      setEditorTarget({ card, size: placement.size })
                    }
                    onDragStart={() => setDragging(card.id)}
                    onDrop={() => {
                      if (!dragging || dragging === card.id) return;
                      const order = effectiveLayoutItems(
                        draft.layout,
                        columns,
                      ).map((item) => item.cardId);
                      setDraft(
                        moveCanvasCard(
                          draft,
                          dragging,
                          order.indexOf(card.id),
                          columns,
                        ),
                      );
                      setDragging(null);
                    }}
                  >
                    {body}
                  </EditableCard>
                );
              }}
            />
          </DashboardReadTransportProvider>
        )}
      </AutoTransition>

      <AutoResizer initial={false} duration={0.2}>
        <AutoTransition
          transitionKey={editing ? "editing" : "viewing"}
          type="fade"
          duration={0.18}
          initial={false}
        >
          {editing ? (
            <button
              type="button"
              onClick={() => setEditorTarget({})}
              className="flex h-20 w-full items-center justify-center gap-2 border border-dashed border-border text-sm text-muted-foreground transition-colors hover:border-primary/60 hover:bg-primary/5 hover:text-foreground focus-visible:outline-1 focus-visible:outline-ring"
            >
              <RiAddLine className="size-4" aria-hidden />
              {copy.actions.addCardTile}
            </button>
          ) : (
            <span />
          )}
        </AutoTransition>
      </AutoResizer>

      {lastEditorTarget ? (
        <Suspense fallback={null}>
          <CanvasEditorDialog
            key={editorSession}
            open={editorTarget !== null}
            onOpenChange={(open) => {
              if (!open) setEditorTarget(null);
            }}
            initialCard={lastEditorTarget.card}
            initialSize={lastEditorTarget.size}
            config={config}
            columns={columns}
            catalog={catalog}
            locale={locale}
            messages={messages}
            host={canvasHost}
            selection={canvasSelection}
            onSubmit={(card, size) => {
              setDraft((current) =>
                putCanvasCard(current ?? dashboard.config, card, size, columns),
              );
              setEditorTarget(null);
            }}
          />
        </Suspense>
      ) : null}

      <ResponsiveDialog open={expandOpen} onOpenChange={setExpandOpen}>
        <ResponsiveDialogContent
          // Fade only: charts measure themselves while a zoom is still
          // running, then jump to their real size.
          desktopClassName="max-w-6xl px-0 data-open:zoom-in-100 data-closed:zoom-out-100"
          // Focusing the first control would open its tooltip.
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            (event.currentTarget as HTMLElement).focus();
          }}
          onCloseAutoFocus={(event) => {
            const trigger = expandTrigger.current;
            expandTrigger.current = null;
            if (!trigger) return;
            event.preventDefault();
            restoreCanvasExpand(
              trigger,
              event.target instanceof Node ? event.target : null,
            );
          }}
        >
          <ResponsiveDialogHeader className="md:px-4">
            <ResponsiveDialogTitle icon={RiFullscreenLine}>
              {expanded?.card.title ||
                (expanded && canvasDefaultTitle(expanded.card, messages)) ||
                (expanded?.card.visualization.mode === "preset"
                  ? canvasChartLabel(
                      expanded.card.visualization.presetId,
                      locale,
                    )
                  : copy.card.expand)}
            </ResponsiveDialogTitle>
          </ResponsiveDialogHeader>
          <ResponsiveDialogBody className="px-0">
            {expanded ? (
              <div key={expanded.card.id} className="h-[min(75dvh,46rem)]">
                {renderCard(expanded.card, expanded.size, true)}
              </div>
            ) : null}
          </ResponsiveDialogBody>
        </ResponsiveDialogContent>
      </ResponsiveDialog>

      <ResponsiveDialog open={duplicateOpen} onOpenChange={setDuplicateOpen}>
        <ResponsiveDialogContent desktopClassName="max-w-lg">
          <ResponsiveDialogHeader>
            <ResponsiveDialogTitle icon={RiFileCopyLine}>
              {copy.actions.duplicate}
            </ResponsiveDialogTitle>
          </ResponsiveDialogHeader>
          <ResponsiveDialogBody>
            <div className="space-y-4">
              <div className="space-y-1.5">
                <Label>{copy.settings.name}</Label>
                <Input
                  value={copyName}
                  maxLength={120}
                  onChange={(event) => setCopyName(event.target.value)}
                />
              </div>
              {/* Mappings appear as replacements change what needs one. */}
              <AutoResizer initial={false} duration={0.2}>
                <div className="space-y-4">
                  {copySources.length ? (
                    <p className="text-xs text-muted-foreground">
                      {copy.copyDialog.description}
                    </p>
                  ) : null}
                  {copySources.map(({ key, source, uses }) => {
                    const original =
                      source.type === "site" ? source.siteId : source.teamId;
                    const options =
                      source.type === "site" ? catalog.sites : catalog.teams;
                    const selected = sourceReplacements[key] ?? original;
                    return (
                      <div className="space-y-1.5" key={key}>
                        <Label>
                          {catalog.label(source)} · {uses}
                        </Label>
                        <Select
                          value={
                            options.some((item) => item.id === selected)
                              ? selected
                              : undefined
                          }
                          onValueChange={(id) =>
                            setSourceReplacements((previous) => ({
                              ...previous,
                              [key]: id,
                            }))
                          }
                        >
                          <SelectTrigger className="w-full">
                            <SelectValue placeholder={copy.editor.source} />
                          </SelectTrigger>
                          <SelectContent>
                            {options.map((item) => (
                              <SelectItem key={item.id} value={item.id}>
                                {item.name}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>
                    );
                  })}
                  {copyPlan.invalidSource ? (
                    <p className="text-xs text-destructive">
                      {copy.copyDialog.invalidSource}
                    </p>
                  ) : null}
                  {copyPlan.resources.length ? (
                    <p className="text-xs text-muted-foreground">
                      {copy.copyDialog.resources}
                    </p>
                  ) : null}
                  {copyPlan.resources.map((resource) => (
                    <CopyResourceSelect
                      key={resource.key}
                      resource={resource}
                      messages={messages}
                      onChange={(value) =>
                        setResourceReplacements((previous) => ({
                          ...previous,
                          [resource.key]: value,
                        }))
                      }
                    />
                  ))}
                </div>
              </AutoResizer>
            </div>
          </ResponsiveDialogBody>
          <ResponsiveDialogFooter>
            <Button variant="outline" onClick={() => setDuplicateOpen(false)}>
              {copy.actions.cancel}
            </Button>
            <Button
              disabled={
                duplicate.isPending ||
                catalog.loading ||
                !allCopySourcesReadable ||
                !copyPlan.complete ||
                !copyName.trim()
              }
              onClick={() => duplicate.mutate()}
            >
              {copy.actions.duplicate}
            </Button>
          </ResponsiveDialogFooter>
        </ResponsiveDialogContent>
      </ResponsiveDialog>

      <ResponsiveDialog open={settingsOpen} onOpenChange={setSettingsOpen}>
        <ResponsiveDialogContent desktopClassName="max-w-md">
          <ResponsiveDialogHeader>
            <ResponsiveDialogTitle icon={RiSettings3Line}>
              {copy.settings.title}
            </ResponsiveDialogTitle>
          </ResponsiveDialogHeader>
          <ResponsiveDialogBody>
            <DashboardSettingsFields
              form={settings}
              onChange={setSettings}
              canShare={dashboard.teamId !== null}
              messages={messages}
            />
          </ResponsiveDialogBody>
          <ResponsiveDialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => setSettingsOpen(false)}
            >
              {copy.actions.cancel}
            </Button>
            <Button
              type="button"
              disabled={save.isPending || !settings.name.trim()}
              onClick={() =>
                save.mutate(
                  {
                    expectedRevision: dashboard.revision,
                    name: settings.name.trim(),
                    description: settings.description,
                    ...(dashboard.teamId !== null
                      ? { visibility: settings.visibility }
                      : {}),
                  },
                  { onSuccess: () => setSettingsOpen(false) },
                )
              }
            >
              {copy.settings.save}
            </Button>
          </ResponsiveDialogFooter>
        </ResponsiveDialogContent>
      </ResponsiveDialog>

      {convertible && conversionTeam ? (
        <ResponsiveDialog
          open={conversionOpen}
          onOpenChange={setConversionOpen}
        >
          <ResponsiveDialogContent desktopClassName="max-w-md">
            <ResponsiveDialogHeader>
              <ResponsiveDialogTitle icon={RiSettings3Line}>
                {canvasCopy(locale, "convertSource")}
              </ResponsiveDialogTitle>
            </ResponsiveDialogHeader>
            {conversionSource ? (
              <>
                <p className="text-sm">
                  {canvasCopy(locale, "convertSourceWarning")}
                </p>
                <p className="text-sm font-medium">
                  {catalog.label(conversionSource)}
                </p>
                <ResponsiveDialogFooter>
                  <Button
                    variant="outline"
                    disabled={convert.isPending}
                    onClick={() => setConversionSource(null)}
                  >
                    {copy.actions.cancel}
                  </Button>
                  <Button
                    disabled={convert.isPending}
                    onClick={() => convert.mutate(conversionSource)}
                  >
                    {canvasCopy(locale, "confirmConversion")}
                  </Button>
                </ResponsiveDialogFooter>
              </>
            ) : (
              <PrivateCanvasSourceChooser
                source={convertible.source}
                catalog={catalog}
                team={conversionTeam}
                locale={locale}
                messages={messages}
                onPreview={setConversionSource}
                conversion
              />
            )}
          </ResponsiveDialogContent>
        </ResponsiveDialog>
      ) : null}
      <AlertDialog open={deleteOpen} onOpenChange={setDeleteOpen}>
        <AlertDialogContent size="sm">
          <AlertDialogHeader>
            <AlertDialogTitle icon={RiDeleteBinLine}>
              {copy.deleteDialog.title}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {dashboard.visibility === "team"
                ? copy.deleteDialog.sharedDescription
                : copy.deleteDialog.description}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={remove.isPending}>
              {copy.actions.cancel}
            </AlertDialogCancel>
            <Button
              type="button"
              variant="destructive"
              disabled={remove.isPending}
              onClick={() => remove.mutate()}
            >
              {remove.isPending ? <Spinner /> : <RiDeleteBinLine />}
              {copy.deleteDialog.confirm}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
  return content;
}

type PrivateScopedDashboard = PrivateScopedCanvasDashboardResponse["dashboard"];

type ScopedSourceChoice = {
  readonly wholeTeam: boolean;
  readonly siteIds: readonly string[];
};

type PrivateVisitCardDraft = {
  readonly revision: number;
  readonly open: boolean;
  readonly title: string;
  readonly metric:
    | PrivateCanvasAuthoredVisitMetric
    | "event.count_by_site"
    | "event.count_by_hour";
  readonly eventKey?: string;
  readonly choice: ScopedSourceChoice;
};
const defaultScopedSourceChoice: ScopedSourceChoice = {
  wholeTeam: true,
  siteIds: [],
};

/** Refresh may hide the editor without discarding a draft. A settled result
 * is required to validate its original authority, revision and entire source;
 * never restore only the accessible part of an explicit selection. */
export function retainsPrivateVisitCardDraft(
  draft: PrivateVisitCardDraft,
  view:
    | { readonly status: "pending" | "unavailable" }
    | {
        readonly status: "ready";
        readonly revision: number;
        readonly catalog: SourceCatalog;
      },
): boolean {
  if (view.status !== "ready") return view.status === "pending";
  if (draft.revision !== view.revision) return false;
  if (view.catalog.loading) return true;
  if (view.catalog.unavailable) return false;
  return draft.choice.siteIds.every((id) =>
    view.catalog.sites.some(
      (site) => site.id === id && site.teamId === view.catalog.scopeTeamId,
    ),
  );
}

/** Only a typed authoring rejection invalidates a draft without a successful
 * detail recheck. Network/server failures are not evidence of lost access. */
export function terminalPrivateVisitDraftError(error: unknown) {
  if (!(error instanceof DashboardRequestError)) return null;
  if (error.status === 409 && error.code === "dashboard_revision_conflict")
    return "revision";
  if (error.status === 404 && error.code === "dashboard_not_found")
    return "authority";
  if (error.status === 400 && error.code === "dashboard_source_out_of_scope")
    return "source";
  return null;
}

function PrivateCanvasSourceChooser({
  source,
  catalog,
  team,
  locale,
  messages,
  onPreview,
  conversion = false,
  previewDisabled = false,
  actionLabel,
  onEdit,
  renderAfter,
  controlledChoice,
  acceptSource,
}: {
  readonly source: DataSource;
  readonly catalog: SourceCatalog;
  readonly team: CatalogTeam;
  readonly locale: Locale;
  readonly messages: AppMessages;
  readonly onPreview: (source: DataSource) => void;
  readonly conversion?: boolean;
  readonly previewDisabled?: boolean;
  readonly actionLabel?: string;
  readonly onEdit?: () => void;
  readonly renderAfter?: (source: DataSource | null) => ReactNode;
  readonly acceptSource?: (source: DataSource) => boolean;
  readonly controlledChoice?: {
    readonly value: ScopedSourceChoice;
    readonly onChange: (value: ScopedSourceChoice) => void;
  };
}) {
  const copy = messages.customDashboards.editor;
  const [internalChoice, setInternalChoice] = useState<ScopedSourceChoice>(
    () => ({
      wholeTeam: source.type === "team",
      siteIds:
        source.type === "site"
          ? [source.siteId]
          : source.type === "sites"
            ? source.siteIds
            : [],
    }),
  );
  const { wholeTeam, siteIds } = controlledChoice?.value ?? internalChoice;
  const updateChoice = controlledChoice?.onChange ?? setInternalChoice;
  const sites = catalog.sites.filter((site) => site.teamId === team.id);
  const selected = siteIds.filter((id) => sites.some((site) => site.id === id));
  const editableIds = acceptSource ? siteIds : selected;
  const incomplete = Boolean(
    acceptSource && !wholeTeam && selected.length !== siteIds.length,
  );
  const chosen: DataSource | null = wholeTeam
    ? { type: "team", teamId: team.id }
    : selected.length > 1
      ? { type: "sites", siteIds: [...selected].sort() }
      : selected[0]
        ? { type: "site", siteId: selected[0] }
        : null;
  return (
    <div className="grid max-w-md gap-3">
      <Choice
        label={canvasCopy(locale, "scope")}
        value={wholeTeam ? "team" : "sites"}
        options={[
          { id: "team", label: copy.wholeTeam },
          { id: "sites", label: copy.sectionSources },
        ]}
        onChange={(value) => {
          onEdit?.();
          updateChoice({ wholeTeam: value === "team", siteIds });
        }}
      />
      {!wholeTeam ? (
        <fieldset className="grid max-h-48 gap-2 overflow-auto">
          <legend className="sr-only">{copy.sectionSources}</legend>
          {sites.map((site) => (
            <Label key={site.id} className="flex items-center gap-2">
              <Checkbox
                checked={selected.includes(site.id)}
                disabled={
                  editableIds.length >= DASHBOARD_LIMITS.sitesPerSource &&
                  !editableIds.includes(site.id)
                }
                onCheckedChange={(checked) => {
                  onEdit?.();
                  updateChoice({
                    wholeTeam,
                    siteIds:
                      checked === true
                        ? [...editableIds, site.id]
                        : editableIds.filter((id) => id !== site.id),
                  });
                }}
              />
              {site.name}
            </Label>
          ))}
        </fieldset>
      ) : null}
      {incomplete && (
        <p role="alert" className="text-sm text-muted-foreground">
          {messages.customDashboards.toasts.outOfScope}
        </p>
      )}
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="w-fit"
        disabled={
          previewDisabled ||
          !chosen ||
          incomplete ||
          (conversion && chosen.type === "site") ||
          (acceptSource && !acceptSource(chosen))
        }
        onClick={() => chosen && onPreview(chosen)}
      >
        {actionLabel ??
          (conversion ? canvasCopy(locale, "reviewSource") : copy.preview)}
      </Button>
      {renderAfter?.(chosen)}
    </div>
  );
}

export function ObservedActivityResult({
  dashboardId,
  request,
  requestKey,
  attempt,
  locale,
}: {
  readonly dashboardId: string;
  readonly request: PrivateCanvasObservedPreviewRequest;
  readonly requestKey: string;
  readonly attempt: number;
  readonly locale: Locale;
}) {
  const preview = useQuery({
    queryKey: ["private-canvas-observed-preview", requestKey, attempt],
    queryFn: ({ signal }) =>
      previewPrivateCanvasObservedActivity(dashboardId, request, signal),
    gcTime: 0,
    staleTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
  });
  const copy = (key: Parameters<typeof canvasCopy>[1]) =>
    canvasCopy(locale, key);
  if (preview.isPending || preview.isFetching)
    return (
      <div role="status">
        <Spinner className="size-4" />
      </div>
    );
  if (preview.isError || !preview.data) {
    const error = preview.error;
    return (
      <p role="status" className="text-sm text-muted-foreground">
        {copy(
          error instanceof DashboardRequestError &&
            error.code === "dashboard_observed_preview_out_of_budget"
            ? "observedBudget"
            : error instanceof DashboardRequestError &&
                error.code === "dashboard_observed_preview_incompatible"
              ? "observedUnsupported"
              : "observedUnavailable",
        )}
      </p>
    );
  }
  const result = preview.data;
  const { status, capability, timeRange } = result;
  const session = capability.grain === "session";
  const format = new Intl.NumberFormat(locale);
  const copyLabel = copy(
    session ? "observedSessionCount" : "observedVisitorCount",
  );
  const scopeWindow = formatI18nTemplate(copy("observedWindow"), {
    from: timeRange.from,
    to: timeRange.to,
    zone: timeRange.timeZone,
  });
  return (
    <div
      className="grid gap-2 border-t border-border pt-3 text-sm"
      role="status"
    >
      <p className="break-words text-xs text-muted-foreground">{scopeWindow}</p>
      {status === "empty" ? (
        <p>
          {copy(
            result.reason === "empty_subject"
              ? "observedEmptyScope"
              : session
                ? "observedEmptySessions"
                : "observedEmptyVisitors",
          )}
        </p>
      ) : (
        <>
          <p>
            {copyLabel}:{" "}
            <span className="font-medium tabular-nums">
              {format.format(
                "observedSessionCount" in result
                  ? result.observedSessionCount
                  : result.observedVisitorCount,
              )}
            </span>
          </p>
          <table className="w-full border-collapse text-start">
            <thead>
              <tr className="border-b border-border text-xs text-muted-foreground">
                <th scope="col" className="py-1 text-start font-medium">
                  {copy("observedBand")}
                </th>
                <th scope="col" className="py-1 text-end font-medium">
                  {copyLabel}
                </th>
              </tr>
            </thead>
            <tbody>
              {Object.entries(capability.bands).map(([key, { min, max }]) => {
                const buckets: Readonly<Record<string, number>> =
                  result.buckets;
                const label =
                  max === null
                    ? `${format.format(min)}+`
                    : min === max
                      ? format.format(min)
                      : `${format.format(min)}–${format.format(max)}`;
                return (
                  <tr key={key} className="border-b border-border">
                    <th
                      scope="row"
                      className="py-1.5 text-start font-normal tabular-nums"
                    >
                      {label}
                    </th>
                    <td className="py-1.5 text-end tabular-nums">
                      {format.format(buckets[key]!)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {!session ? (
            <p className="text-xs text-muted-foreground">
              {copy("observedZeroVisitors")}
            </p>
          ) : null}
        </>
      )}
    </div>
  );
}

function PrivateCanvasObservedActivity({
  dashboard,
  team,
  userId,
  catalog,
  initialSource,
  selection,
  ready,
  locale,
  messages,
}: {
  readonly dashboard: PrivateScopedDashboard;
  readonly team: CatalogTeam;
  readonly userId: string;
  readonly catalog: SourceCatalog;
  readonly initialSource: DataSource;
  readonly selection: CanvasCardSelection;
  readonly ready: boolean;
  readonly locale: Locale;
  readonly messages: AppMessages;
}) {
  const [capability, setCapability] = useState<
    PrivateCanvasObservedPreviewRequest["capability"] | null
  >(null);
  const [submitted, setSubmitted] = useState<{
    key: string;
    attempt: number;
  } | null>(null);
  const attempt = useRef(0);
  const copy = (key: Parameters<typeof canvasCopy>[1]) =>
    canvasCopy(locale, key);
  const blocked = privateCanvasObservedSelectionBlocked(
    selection,
    dashboard.config.defaults,
  );
  const timeRange = selection.timeRange;
  const [sessionId, visitorId] = PRIVATE_CANVAS_OBSERVED_CAPABILITIES;
  const grants = catalog.sites
    .filter(({ teamId }) => teamId === team.id)
    .map(({ id }) => id);
  const requestFor = (
    source: DataSource | null,
  ): PrivateCanvasObservedPreviewRequest | null => {
    if (
      !source ||
      !capability ||
      blocked ||
      !ready ||
      timeRange?.kind !== "absolute" ||
      !timeRange.timeZone
    )
      return null;
    return {
      capability,
      source,
      timeRange: { ...timeRange, timeZone: timeRange.timeZone },
      ...(selection.filterDsl !== undefined
        ? { filterDsl: selection.filterDsl }
        : {}),
      ...(selection.scopePreference !== undefined
        ? { scopePreference: selection.scopePreference }
        : {}),
      ...(selection.comparison ? { comparison: selection.comparison } : {}),
      ...(selection.reference ? { reference: selection.reference } : {}),
    };
  };
  const keyFor = (request: PrivateCanvasObservedPreviewRequest) =>
    privateCanvasObservedPreviewIdentity(
      userId,
      dashboard.id,
      dashboard.revision,
      grants,
      request,
    );
  return (
    <AdvancedOptions label={copy("observedActivity")}>
      <div
        className="grid max-w-md gap-2"
        data-private-canvas-observed-preview=""
      >
        <p className="text-xs text-muted-foreground">
          {copy("observedEvidence")} {copy("sourcePreviewHint")}
        </p>
        <Choice
          label={copy("observedGrain")}
          placeholder={copy("observedChoose")}
          value={capability ?? ""}
          options={[
            { id: sessionId, label: copy("observedSessionDistribution") },
            { id: visitorId, label: copy("observedVisitorDistribution") },
          ]}
          onChange={(value) => {
            setSubmitted(null);
            if (value === sessionId || value === visitorId)
              setCapability(value);
          }}
        />
        {blocked ? (
          <p role="status" className="text-xs text-muted-foreground">
            {copy("observedUnsupported")}
          </p>
        ) : null}
        <PrivateCanvasSourceChooser
          source={initialSource}
          catalog={catalog}
          team={team}
          locale={locale}
          messages={messages}
          previewDisabled={!capability || blocked || !ready}
          onEdit={() => setSubmitted(null)}
          onPreview={(source) => {
            const request = requestFor(source);
            if (request)
              setSubmitted({
                key: keyFor(request),
                attempt: ++attempt.current,
              });
          }}
          renderAfter={(source) => {
            const request = requestFor(source);
            if (!request || submitted?.key !== keyFor(request)) return null;
            return (
              <ObservedActivityResult
                key={JSON.stringify([submitted.key, submitted.attempt])}
                dashboardId={dashboard.id}
                request={request}
                requestKey={submitted.key}
                attempt={submitted.attempt}
                locale={locale}
              />
            );
          }}
        />
      </div>
    </AdvancedOptions>
  );
}

/** Same dashboard headline, grid, header controls and renderers, without
 * mounting the V2 editing, copy or save state. */
function PrivateScopedCanvasBody({
  dashboard,
  team,
  userId,
  locale,
  messages,
  appliedDefaults,
  catalog,
  visitDraft,
  onVisitDraftChange,
}: {
  readonly dashboard: PrivateScopedDashboard;
  readonly team: CatalogTeam;
  readonly userId: string;
  readonly locale: Locale;
  readonly messages: AppMessages;
  readonly appliedDefaults: { current: string | null };
  readonly catalog: SourceCatalog;
  readonly visitDraft: PrivateVisitCardDraft | null;
  readonly onVisitDraftChange: (draft: PrivateVisitCardDraft | null) => void;
}) {
  const searchParams = useSearchParams();
  const rangeApplied = useCanvasSavedDefaults(
    dashboard.id,
    dashboard.config.defaults,
    searchParams,
    appliedDefaults,
  );
  const { queryReady } = useDashboardQuery();
  const selection = useCanvasCardSelection();
  const scopedSiteName = useMemo(() => {
    const names = new Map(catalog.sites.map(({ id, name }) => [id, name]));
    return (id: string) => names.get(id);
  }, [catalog.sites]);
  const host = useMemo(
    () =>
      privateScopedDashboardCanvasReadHost(
        userId,
        dashboard.teamId,
        dashboard.id,
        dashboard.revision,
      ),
    [userId, dashboard.teamId, dashboard.id, dashboard.revision],
  );
  const cards = useMemo(
    () => new Map(dashboard.config.cards.map((card) => [card.id, card])),
    [dashboard.config.cards],
  );
  const candidates = dashboard.config.cards.flatMap((card) => {
    const query = privateCanvasSourcePreviewQuery(card);
    return query ? [{ card, query }] : [];
  });
  const [previewCardId, setPreviewCardId] = useState<string | null>(null);
  const candidate =
    candidates.find(({ card }) => card.id === previewCardId) ?? candidates[0];
  const [preview, setPreview] = useState<{
    readonly card: PrivateCanvasPreviewCard;
    readonly source: DataSource;
  } | null>(null);
  const previewHost = useMemo(
    () =>
      preview
        ? privateScopedCanvasSourcePreviewHost(
            userId,
            dashboard.teamId,
            dashboard.id,
            dashboard.revision,
            preview.card.id,
            preview.source,
          )
        : null,
    [userId, dashboard.teamId, dashboard.id, dashboard.revision, preview],
  );
  const editorCopy = messages.customDashboards.editor;
  const queryClient = useQueryClient();
  const refreshSavedSource = async () => {
    await Promise.all([
      queryClient.invalidateQueries({
        queryKey: dashboardKeys.privateScopedCanvasDetail(
          userId,
          team.id,
          dashboard.id,
        ),
        exact: true,
      }),
      queryClient.invalidateQueries({
        queryKey: dashboardKeys.list(userId, team.id),
        exact: true,
      }),
    ]);
  };
  const saveSource = useMutation({
    mutationFn: ({ card, source }: NonNullable<typeof preview>) =>
      savePrivateCanvasCardSource(dashboard.id, card.id, {
        expectedRevision: dashboard.revision,
        source,
      }),
    onSuccess: async () => {
      await refreshSavedSource();
      toast.success(messages.customDashboards.toasts.saved);
    },
    onError: async (error) => {
      if (
        error instanceof DashboardRequestError &&
        error.code === "dashboard_revision_conflict"
      )
        toast.error(messages.customDashboards.toasts.conflict);
      else errorToast(messages, error);
      await refreshSavedSource();
    },
  });
  const activeDraft: PrivateVisitCardDraft = visitDraft ?? {
    revision: dashboard.revision,
    open: false,
    title: "",
    metric: "views",
    choice: defaultScopedSourceChoice,
  };
  const addVisit = useMutation({
    retry: false,
    mutationFn: (source: Exclude<DataSource, { type: "site" }>) =>
      addPrivateCanvasVisitCard(dashboard.id, {
        expectedRevision: dashboard.revision,
        title: activeDraft.title.trim(),
        ...(activeDraft.metric === "event.count_by_site" ||
        activeDraft.metric === "event.count_by_hour"
          ? { metric: activeDraft.metric, eventKey: activeDraft.eventKey ?? "" }
          : activeDraft.metric === "visitors"
            ? { metric: "visitors" as const }
            : {}),
        source,
      }),
    onSuccess: async () => {
      onVisitDraftChange(null);
      await refreshSavedSource();
      toast.success(messages.customDashboards.toasts.saved);
    },
    onError: (error) => {
      const terminal = terminalPrivateVisitDraftError(error);
      if (!terminal) {
        errorToast(messages, error);
        return;
      }
      onVisitDraftChange(null);
      const copy = messages.customDashboards;
      toast.error(
        terminal === "revision"
          ? copy.toasts.conflict
          : terminal === "authority"
            ? copy.notFound
            : copy.toasts.outOfScope,
        {
          action: {
            label: copy.toasts.reload,
            onClick: () => void refreshSavedSource(),
          },
        },
      );
      // The same authenticated detail read removes protected data when the
      // write has already confirmed loss of dashboard authority.
      if (terminal === "authority") void refreshSavedSource();
    },
  });
  const [editTarget, setEditTarget] = useState<{
    cardId: string;
    revision: number;
  } | null>(null);
  const projectCardId =
    editTarget?.revision === dashboard.revision ? editTarget.cardId : null;
  const targetProjectCard = projectCardId
    ? cards.get(projectCardId)
    : undefined;
  const targetProjectSize = dashboard.config.layout.items.find(
    (item) => item.cardId === projectCardId,
  )?.size;
  const saveProject = useMutation({
    retry: false,
    mutationFn: ({
      cardId,
      revision,
      edit,
    }: {
      cardId: string;
      revision: number;
      edit: ScopedCardEdit;
    }) =>
      edit.kind === "project"
        ? savePrivateCanvasVisitProject(
            dashboard.id,
            cardId,
            revision,
            edit.project,
          )
        : savePrivateCanvasDraft(dashboard.id, revision, edit.card),
    onSuccess: async () => {
      setEditTarget(null);
      await refreshSavedSource();
      toast.success(messages.customDashboards.toasts.saved);
    },
    onError: (error) => {
      const terminal = terminalPrivateVisitDraftError(error);
      if (!terminal) return errorToast(messages, error);
      setEditTarget(null);
      const copy = messages.customDashboards;
      toast.error(
        terminal === "authority"
          ? copy.notFound
          : terminal === "source"
            ? copy.toasts.outOfScope
            : copy.toasts.conflict,
        {
          action: {
            label: copy.toasts.reload,
            onClick: () => void refreshSavedSource(),
          },
        },
      );
      if (terminal === "authority") void refreshSavedSource();
    },
  });
  const previewCard = preview ? cards.get(preview.card.id) : undefined;
  const savedSource = previewCard
    ? privateCanvasSourcePreviewQuery(previewCard)?.source
    : undefined;
  const keepsScopedSource = preview
    ? keepsPrivateScopedCanvasSource(
        dashboard.config,
        preview.card.id,
        preview.source,
      )
    : true;
  const canSaveSource =
    preview &&
    savedSource &&
    keepsScopedSource &&
    !samePrivateCanvasSource(savedSource, preview.source);
  const canAddVisit = dashboard.config.cards.length < DASHBOARD_LIMITS.cards;
  const previewHint = canvasCopy(locale, "sourcePreviewHint");
  const sources = catalog.loading
    ? []
    : [
        ...new Set(
          dashboard.config.cards.flatMap((card) =>
            card.queries.map((query) => catalog.label(query.source)),
          ),
        ),
      ];
  return (
    <div className="space-y-4" data-private-scoped-canvas="">
      <PageHeading
        title={dashboard.name}
        subtitle={[
          dashboard.description,
          canAddVisit
            ? canvasCopy(locale, "scopedVisitsEditing")
            : candidates.length
              ? canvasCopy(locale, "sourceEditingOnly")
              : messages.siteAnnotations.readOnly,
          ...sources,
        ]
          .filter(Boolean)
          .join(" · ")}
      />

      {!catalog.loading &&
      !catalog.unavailable &&
      canAddVisit &&
      !terminalPrivateVisitDraftError(addVisit.error) ? (
        <AdvancedOptions
          label={canvasCopy(locale, "addScopedVisits")}
          open={activeDraft.open}
          onOpenChange={(open) => onVisitDraftChange({ ...activeDraft, open })}
        >
          <fieldset
            disabled={
              addVisit.isPending ||
              saveSource.isPending ||
              saveProject.isPending
            }
            className="grid max-w-md gap-3"
          >
            <p className="text-sm text-muted-foreground">
              {canvasCopy(locale, "scopedVisitsHelp")}
            </p>
            <Choice
              label={canvasCopy(locale, "scopedVisitMetric")}
              value={activeDraft.metric}
              options={[
                {
                  id: "views",
                  label: canvasCopy(locale, "scopedVisitMetricViews"),
                },
                {
                  id: "visitors",
                  label: canvasCopy(locale, "siteLocalDistinctVisitors"),
                },
                {
                  id: "event.count_by_site",
                  label: canvasCopy(locale, "eventRankMetric"),
                },
                {
                  id: "event.count_by_hour",
                  label: canvasCopy(locale, "eventHourMetric"),
                },
              ]}
              onChange={(metric) => {
                if (
                  isPrivateCanvasAuthoredVisitMetric(metric) ||
                  metric === "event.count_by_site" ||
                  metric === "event.count_by_hour"
                )
                  onVisitDraftChange({ ...activeDraft, metric });
              }}
            />
            {activeDraft.metric === "event.count_by_site" ||
            activeDraft.metric === "event.count_by_hour" ? (
              <Label className="grid gap-1.5">
                {canvasCopy(locale, "eventRankKey")}
                <Input
                  aria-label={canvasCopy(locale, "eventRankKey")}
                  placeholder="custom:signup"
                  value={activeDraft.eventKey ?? ""}
                  maxLength={255}
                  onChange={(e) =>
                    onVisitDraftChange({
                      ...activeDraft,
                      eventKey: e.target.value,
                    })
                  }
                />
                <span className="text-sm text-muted-foreground">
                  {canvasCopy(
                    locale,
                    activeDraft.metric === "event.count_by_hour"
                      ? "eventHourHint"
                      : "eventRankHint",
                  )}
                </span>
              </Label>
            ) : null}
            {activeDraft.metric === "visitors" ? (
              <p className="text-sm text-muted-foreground">
                {canvasCopy(locale, "scopedVisitorsCardNote")}
              </p>
            ) : null}
            <Label className="grid gap-1.5">
              {canvasCopy(locale, "scopedVisitsTitle")}
              <Input
                value={activeDraft.title}
                onChange={(event) =>
                  onVisitDraftChange({
                    ...activeDraft,
                    title: event.target.value,
                  })
                }
                maxLength={DASHBOARD_LIMITS.titleLength}
              />
            </Label>
            <PrivateCanvasSourceChooser
              source={{ type: "team", teamId: team.id }}
              catalog={catalog}
              team={team}
              locale={locale}
              messages={messages}
              conversion
              previewDisabled={
                ((activeDraft.metric === "event.count_by_site" ||
                  activeDraft.metric === "event.count_by_hour") &&
                  !privateCanvasEventKey.safeParse(activeDraft.eventKey)
                    .success) ||
                addVisit.isPending ||
                saveSource.isPending ||
                saveProject.isPending
              }
              actionLabel={canvasCopy(
                locale,
                activeDraft.metric === "event.count_by_site" ||
                  activeDraft.metric === "event.count_by_hour"
                  ? activeDraft.metric === "event.count_by_hour"
                    ? "eventHourSave"
                    : "eventRankSave"
                  : activeDraft.metric === "visitors"
                    ? "saveScopedVisitors"
                    : "saveScopedVisits",
              )}
              controlledChoice={{
                value: activeDraft.choice,
                onChange: (choice) =>
                  onVisitDraftChange({ ...activeDraft, choice }),
              }}
              onPreview={(source) => {
                if (source.type !== "site" && !addVisit.isPending)
                  addVisit.mutate(source);
              }}
            />
          </fieldset>
        </AdvancedOptions>
      ) : null}

      {candidate && !catalog.loading ? (
        <div className="space-y-2 border border-border p-3">
          <AdvancedOptions
            label={editorCopy.preview + " · " + canvasCopy(locale, "scope")}
          >
            {!preview ? (
              <p className="text-sm text-muted-foreground">{previewHint}</p>
            ) : null}
            {candidates.length > 1 ? (
              <div className="max-w-md">
                <Choice
                  label={editorCopy.data}
                  value={candidate.card.id}
                  options={candidates.map(({ card, query }, index) => ({
                    id: card.id,
                    label:
                      canvasDefaultTitle(card, messages) ||
                      formatI18nTemplate(canvasCopy(locale, "queryLabel"), {
                        index: index + 1,
                      }) +
                        " · " +
                        catalog.label(query.source),
                  }))}
                  onChange={(id) => {
                    setPreview(null);
                    setPreviewCardId(id);
                  }}
                />
              </div>
            ) : null}
            <PrivateCanvasSourceChooser
              key={candidate.card.id}
              source={candidate.query.source}
              catalog={catalog}
              team={team}
              locale={locale}
              messages={messages}
              onPreview={(source) => {
                const card = withPrivateCanvasPreviewSource(
                  candidate.card,
                  source,
                );
                const canonicalSource = card?.queries[0]?.source;
                if (card && canonicalSource)
                  setPreview({ card, source: canonicalSource });
              }}
            />
          </AdvancedOptions>
          <PrivateCanvasObservedActivity
            key={JSON.stringify([
              candidate.card.id,
              selection,
              catalog.sites.map(({ id }) => id).sort(),
              rangeApplied,
              queryReady,
            ])}
            dashboard={dashboard}
            team={team}
            userId={userId}
            catalog={catalog}
            initialSource={candidate.query.source}
            selection={selection}
            ready={rangeApplied && queryReady}
            locale={locale}
            messages={messages}
          />
          {preview ? (
            <div className="flex flex-wrap items-center gap-2">
              <p role="status" className="text-sm text-muted-foreground">
                {editorCopy.preview}: {catalog.label(preview.source)} ·{" "}
                {previewHint}
              </p>
              {canSaveSource ? (
                <Button
                  type="button"
                  size="sm"
                  disabled={
                    saveSource.isPending ||
                    addVisit.isPending ||
                    saveProject.isPending
                  }
                  onClick={() => saveSource.mutate(preview)}
                >
                  {saveSource.isPending ? <Spinner /> : null}
                  {canvasCopy(locale, "saveSource")}
                </Button>
              ) : null}
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={saveSource.isPending}
                onClick={() => setPreview(null)}
              >
                {canvasCopy(locale, "restoreSavedSource")}
              </Button>
              {!keepsScopedSource ? (
                <p className="text-sm text-muted-foreground">
                  {canvasCopy(locale, "keepScopedSource")}
                </p>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
      <DashboardReadTransportProvider
        ready={rangeApplied && queryReady}
        reads={null}
      >
        <DashboardGrid
          layout={dashboard.config.layout}
          renderCard={(placement) => {
            const activePreview =
              preview?.card.id === placement.cardId ? preview : null;
            const card = activePreview?.card ?? cards.get(placement.cardId);
            if (!card) return null;
            const canEditProject =
              !activePreview &&
              !catalog.loading &&
              !catalog.unavailable &&
              Boolean(
                privateCanvasVisitProjectState(card) ||
                scopedVisitDifference(card) ||
                privateCanvasObservedHistogram(card) ||
                privateCanvasPageEventConversion(card) ||
                privateCanvasTimeGraph(card),
              );
            return (
              <CardChromeProvider
                value={{
                  icon: canvasHeaderIcon(card),
                  actions: canEditProject ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      aria-label={editorCopy.editTitle}
                      data-edit-scoped-visit-project={card.id}
                      disabled={
                        addVisit.isPending ||
                        saveSource.isPending ||
                        saveProject.isPending
                      }
                      onClick={() =>
                        setEditTarget({
                          cardId: card.id,
                          revision: dashboard.revision,
                        })
                      }
                    >
                      <RiEditLine />
                    </Button>
                  ) : undefined,
                }}
              >
                <CanvasCard
                  card={card}
                  size={placement.size}
                  locale={locale}
                  messages={messages}
                  host={activePreview && previewHost ? previewHost : host}
                  selection={selection}
                  sourceLabel={catalog.label}
                  scopedSiteName={scopedSiteName}
                />
              </CardChromeProvider>
            );
          }}
        />
      </DashboardReadTransportProvider>
      {editTarget &&
      targetProjectCard &&
      targetProjectSize &&
      rangeApplied &&
      queryReady &&
      !catalog.loading &&
      !catalog.unavailable &&
      (privateCanvasVisitProjectState(targetProjectCard) ||
        scopedVisitDifference(targetProjectCard) ||
        privateCanvasPageEventConversion(targetProjectCard) ||
        privateCanvasObservedHistogram(targetProjectCard) ||
        privateCanvasTimeGraph(targetProjectCard)) ? (
        <Suspense fallback={null}>
          <CanvasEditorDialog
            key={`${targetProjectCard.id}:${editTarget.revision}`}
            mode="scoped-project"
            open
            onOpenChange={(open) => {
              if (!open) setEditTarget(null);
            }}
            initialCard={targetProjectCard}
            size={targetProjectSize}
            viewer={userId}
            teamId={team.id}
            dashboardId={dashboard.id}
            revision={editTarget.revision}
            catalog={catalog}
            locale={locale}
            messages={messages}
            selection={selection}
            saving={saveProject.isPending}
            renderSecondSource={(source, approve, permits) => (
              <PrivateCanvasSourceChooser
                source={source}
                catalog={catalog}
                team={team}
                locale={locale}
                messages={messages}
                conversion
                actionLabel={canvasCopy(locale, "scopedUseSecondSource")}
                onPreview={approve}
                acceptSource={permits}
                previewDisabled={saveProject.isPending}
              />
            )}
            onSubmit={(edit) =>
              saveProject.mutate({
                cardId: targetProjectCard.id,
                revision: editTarget.revision,
                edit,
              })
            }
          />
        </Suspense>
      ) : null}
    </div>
  );
}

type PrivateScopedCanvasPageProps = {
  readonly dashboardId: string;
  readonly userId: string;
  readonly team: CatalogTeam;
  readonly locale: Locale;
  readonly messages: AppMessages;
};

export function PrivateScopedCanvasPage(props: PrivateScopedCanvasPageProps) {
  const { userId, team, dashboardId } = props;
  // Draft input (not dashboard data) belongs only to this authenticated view.
  return (
    <PrivateScopedCanvasOwner
      key={JSON.stringify([userId, team.id, dashboardId])}
      {...props}
    />
  );
}

function PrivateScopedCanvasOwner({
  dashboardId,
  userId,
  team,
  locale,
  messages,
}: PrivateScopedCanvasPageProps) {
  const copy = messages.customDashboards;
  const appliedDefaults = useRef<string | null>(null);
  const [visitDraft, setVisitDraft] = useState<PrivateVisitCardDraft | null>(
    null,
  );
  const query = useQuery({
    ...privateScopedCanvasDashboardDetailQueryOptions(
      userId,
      team.id,
      dashboardId,
    ),
    enabled: typeof window !== "undefined",
  });
  const state =
    query.isPending || query.fetchStatus !== "idle"
      ? "loading"
      : query.isError || !query.data
        ? query.error instanceof DashboardRequestError &&
          query.error.status === 404
          ? "missing"
          : "error"
        : "ready";
  const teamCatalog = useMemo(
    () => (state === "ready" ? [team] : []),
    [state, team],
  );
  const catalog = useSourceCatalog(userId, teamCatalog, team.id);
  const current = state === "ready" ? query.data?.dashboard : undefined;
  const draftValid =
    !visitDraft ||
    retainsPrivateVisitCardDraft(
      visitDraft,
      current
        ? { status: "ready", revision: current.revision, catalog }
        : { status: state === "loading" ? "pending" : "unavailable" },
    );
  // Drop a definitively invalid draft before children render; do not leave
  // old title/source text available to a later successful recheck.
  if (!draftValid) setVisitDraft(null);
  // Do not retain the previous sources or chart tree in an exit animation
  // while current authorization is being checked.
  if (current)
    return (
      <PrivateScopedCanvasBody
        key={`${current.id}:${current.revision}`}
        dashboard={current}
        userId={userId}
        team={team}
        locale={locale}
        messages={messages}
        appliedDefaults={appliedDefaults}
        catalog={catalog}
        visitDraft={draftValid ? visitDraft : null}
        onVisitDraftChange={setVisitDraft}
      />
    );
  if (state === "loading")
    return (
      <div className="flex min-h-64 items-center justify-center">
        <Spinner className="size-6" />
      </div>
    );
  return (
    <p className="py-16 text-center text-sm text-muted-foreground">
      {state === "missing" ? copy.notFound : copy.loadFailed}
    </p>
  );
}

export function CustomDashboardPage({
  dashboardId,
  deferred,
  reads,
  userId,
  locale,
  messages,
  teams,
  links,
}: {
  readonly dashboardId: string;
  /** SSR snapshot of the config; null on client navigation. */
  readonly deferred?: Promise<{
    dashboard: DashboardTransportDetail;
  } | null> | null;
  /** First-screen card reads streamed by SSR. */
  readonly reads?: DeferredPrivateReads | null;
  readonly userId: string;
  readonly locale: Locale;
  readonly messages: AppMessages;
  /** Teams whose sites this dashboard may read (one team for team scope). */
  readonly teams: readonly CatalogTeam[];
  readonly links: DashboardPageLinks;
}) {
  const copy = messages.customDashboards;
  const appliedDefaults = useRef<string | null>(null);
  const query = useQuery(
    canvasDashboardDetailQueryOptions(userId, dashboardId, deferred),
  );
  const teamId = query.data?.dashboard.teamId;
  const catalogTeams = useMemo(
    () => (teamId ? teams.filter((team) => team.id === teamId) : teams),
    [teamId, teams],
  );
  const catalog = useSourceCatalog(userId, catalogTeams, teamId ?? null);
  const state = query.data
    ? "ready"
    : query.isError
      ? query.error instanceof DashboardRequestError &&
        query.error.status === 404
        ? "missing"
        : "error"
      : "loading";
  return (
    <AutoTransition transitionKey={state} type="fade" duration={0.18}>
      {state === "ready" && query.data ? (
        <DashboardBody
          key={`${query.data.dashboard.id}:${query.data.dashboard.revision}`}
          dashboard={query.data.dashboard}
          userId={userId}
          locale={locale}
          messages={messages}
          catalog={catalog}
          links={links}
          reads={reads}
          appliedDefaults={appliedDefaults}
        />
      ) : state === "loading" ? (
        <div className="flex min-h-64 items-center justify-center">
          <Spinner className="size-6" />
        </div>
      ) : (
        <p className="py-16 text-center text-sm text-muted-foreground">
          {state === "missing" ? copy.notFound : copy.loadFailed}
        </p>
      )}
    </AutoTransition>
  );
}
