import {
  lazy,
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
  RiCalendarCheckLine,
  RiCheckLine,
  RiCloseLine,
  RiDeleteBinLine,
  RiEditLine,
  RiFileCopyLine,
  RiFullscreenLine,
  RiFunctionLine,
  RiLayoutGridLine,
  RiLayoutMasonryLine,
  RiMoreLine,
  RiSettings3Line,
  RiShareForwardLine,
} from "@remixicon/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import {
  useDashboardQuery,
  useDashboardQueryControls,
} from "@/components/dashboard/shell/dashboard-query-provider";
import {
  LeaveDialog,
  useLeaveGuard,
} from "@/components/dashboard/site-pages/settings/leave-guard";
import {
  canvasDashboardDetailQueryOptions,
  createCanvasDashboard,
  dashboardKeys,
  DashboardRequestError,
  deleteDashboard,
  updateCanvasDashboard,
} from "@/lib/custom-dashboards/client/api";
import {
  archiveCustomAnalysis,
  copyCustomAnalysis,
  createCustomAnalysis,
  customAnalysisKeys,
  CustomAnalysisRequestError,
  updateCustomAnalysis,
} from "@/lib/custom-dashboards/client/custom-analyses";
import {
  type DashboardCardV2,
  type DashboardConfigV2,
  dashboardConfigV2Schema,
} from "@/lib/custom-dashboards/contract/config-v2";
import type { CustomAnalysisDetail } from "@/lib/custom-dashboards/contract/custom-analysis";
import { type CanvasDashboardDetail } from "@/lib/custom-dashboards/contract/resource-v2";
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
import {
  currentDashboardOpening,
  type DashboardOpening,
  type DashboardOpeningReads,
  showDashboard,
} from "@/lib/custom-dashboards/route-loader";
import { fetchFunnels } from "@/lib/dashboard/client/data";
import {
  replaceUrlWithoutNavigation,
  useLiveSearchParams,
} from "@/lib/dashboard/client/history";
import { filterQueryKey } from "@/lib/dashboard/filter-query-key";
import { serializeDashboardSearchParams } from "@/lib/dashboard/filter-state";
import {
  attachFilterScopePreference,
  formatFilterDsl,
} from "@/lib/filter-contract";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";
import { navigateWithTransition } from "@/lib/page-transition";
import Link, { useRouter, useSearchParams } from "@/lib/router";
import { cn } from "@/lib/utils";

import { AddCardDialog } from "./add-card-dialog";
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
import {
  type CanvasExpandTrigger,
  rememberCanvasExpand,
  restoreCanvasExpand,
} from "./canvas-expand-focus";
import { canvasHeaderIcon } from "./canvas-preset-glyph";
import {
  type CanvasReadHost,
  dashboardCanvasReadHost,
} from "./canvas-read-host";
import { filterFromCanvasMark } from "./canvas-selection-client";
import { scheduleCardRead, siteGoalsQueryOptions } from "./card-data";
import { CardChromeProvider } from "./card-shell";
import { DashboardGrid } from "./dashboard-grid";
import { HoverHint } from "./hover-hint";
import type { AddCardItem } from "./new-card-dashboard";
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
import {
  type ShownPeriod,
  useCanvasSavedDefaults,
  useShownPeriod,
} from "./use-saved-defaults";

const CanvasEditorDialog = lazy(() =>
  import("./canvas-editor-dialog").then(({ CanvasEditorDialog }) => ({
    default: CanvasEditorDialog,
  })),
);

const MetricDialog = lazy(() =>
  import("./metric-dialog").then(({ MetricDialog }) => ({
    default: MetricDialog,
  })),
);

const ADD_TILE =
  "flex h-20 w-full items-center justify-center gap-2 border border-dashed border-border text-sm text-muted-foreground transition-colors hover:border-primary/60 hover:bg-primary/5 hover:text-foreground focus-visible:outline-1 focus-visible:outline-ring";

export interface DashboardPageLinks {
  /** Where to go after deleting (workspace or team home). */
  readonly home: string;
  /** One of this page's own kind, unless the team, or none, is named. */
  readonly dashboard: (id: string, teamId?: string | null) => string;
  readonly copyDestination?: (id: string, teamId: string | null) => string;
}

interface ProjectCanvasSurface {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly config: DashboardConfigV2;
  readonly revision: string;
  readonly teamId: null;
  readonly visibility: "private";
  readonly canEdit: boolean;
  readonly canDelete: boolean;
  readonly project: {
    readonly siteId: string;
    readonly host: CanvasReadHost;
    readonly catalog: SourceCatalog;
    readonly fixed?: { copyHref?: string; notices?: React.ReactNode };
    readonly unsaved?: { cancel: () => void };
  };
}

function errorToast(messages: AppMessages, error: unknown) {
  const copy = messages.customDashboards.toasts;
  if (error instanceof DashboardRequestError) {
    if (error.code === "dashboard_source_out_of_scope")
      return toast.error(copy.outOfScope);
    if (error.code === "dashboard_incomplete_card")
      return toast.error(copy.incomplete);
  }
  if (
    error instanceof CustomAnalysisRequestError &&
    error.code === "resource_limit"
  )
    return toast.error(copy.analysisLimit);
  return toast.error(copy.saveFailed);
}

function EditableCard({
  card,
  size,
  columns,
  config,
  messages,
  onChange,
  onEdit,
  onCopy,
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
  readonly onCopy: () => void;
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
  // A dialog opens once the menu has closed; opened sooner, the menu takes
  // focus back and closes it.
  const afterMenu = useRef<(() => void) | null>(null);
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
                    const next = afterMenu.current;
                    if (!next) return;
                    afterMenu.current = null;
                    event.preventDefault();
                    next();
                  }}
                >
                  <DropdownMenuItem
                    onSelect={() => {
                      afterMenu.current = onEdit;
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
                  <DropdownMenuItem
                    onSelect={() => {
                      afterMenu.current = onCopy;
                    }}
                  >
                    <RiShareForwardLine />
                    {copy.cardActions.copyTo}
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

export function DashboardBody({
  dashboard,
  userId,
  locale,
  messages,
  catalog,
  links,
  opening,
  openedPeriod,
  appliedDefaults,
}: {
  readonly dashboard: CanvasDashboardDetail | ProjectCanvasSurface;
  readonly userId: string;
  readonly locale: Locale;
  readonly messages: AppMessages;
  readonly catalog: SourceCatalog;
  readonly links: DashboardPageLinks;
  /** First cards read ahead; undefined until that is known. */
  readonly opening: DashboardOpeningReads | null | undefined;
  readonly openedPeriod: ShownPeriod;
  readonly appliedDefaults: { current: string | null };
}) {
  const copy = messages.customDashboards;
  const project = "project" in dashboard ? dashboard.project : null;
  const nativeDashboard = "project" in dashboard ? null : dashboard;
  const router = useRouter();
  const searchParams = useSearchParams();
  const queryClient = useQueryClient();
  const [history, dispatchHistory] = useReducer(
    draftHistoryReducer<DashboardConfigV2>,
    dashboard.canEdit && (project?.unsaved || searchParams.get("edit") === "1")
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
  // Null until it is first asked for.
  const [addingMetric, setAddingMetric] = useState<boolean | null>(null);
  const [copying, setCopying] = useState<AddCardItem | null>(null);
  const [copyingOpen, setCopyingOpen] = useState(false);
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
  const dirty =
    editing && (Boolean(project?.unsaved) || draft !== dashboard.config);
  const cards = useMemo(
    () => new Map(config.cards.map((card) => [card.id, card])),
    [config.cards],
  );
  const canvasSelection = useCanvasCardSelection();
  const projectHost = project?.host;
  const nativeRevision = nativeDashboard?.revision;
  const canvasHost = useMemo(
    () =>
      projectHost ??
      dashboardCanvasReadHost(userId, dashboard.id, nativeRevision!),
    [projectHost, userId, dashboard.id, nativeRevision],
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
        savedCard={project?.unsaved ? undefined : savedCards.get(card.id)}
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
    opening,
    openedPeriod,
    project?.fixed || project?.unsaved
      ? "keep"
      : project
        ? "project"
        : "dashboard",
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
    if (!dirty || project) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty, project]);
  const leave = useLeaveGuard(Boolean(project) && dirty);

  const detailKey = project
    ? customAnalysisKeys.detail(userId, project.siteId, dashboard.id)
    : dashboardKeys.canvasDetail(userId, dashboard.id);
  const listKey = project
    ? customAnalysisKeys.lists(userId, project.siteId)
    : [...dashboardKeys.all(userId), "list"];
  const store = (next: CanvasDashboardDetail | CustomAnalysisDetail) => {
    if ("siteId" in next) {
      queryClient.setQueryData(
        customAnalysisKeys.detail(userId, next.siteId, next.id),
        next,
      );
    } else {
      queryClient.setQueryData(dashboardKeys.canvasDetail(userId, next.id), {
        dashboard: next,
      });
    }
    void queryClient.invalidateQueries({ queryKey: listKey });
  };
  const onConflict = useCallback(() => {
    // Keep the draft: the user decides whether to reload and lose it.
    toast.error(copy.toasts.conflict, {
      action: {
        label: copy.toasts.reload,
        onClick: () => {
          setDraft(null);
          void queryClient.invalidateQueries({
            queryKey: detailKey,
          });
        },
      },
    });
  }, [copy.toasts, detailKey, queryClient, setDraft]);

  const save = useMutation({
    mutationFn: async (
      input: Omit<
        Parameters<typeof updateCanvasDashboard>[1],
        "expectedRevision"
      >,
    ) => {
      if ("project" in dashboard) {
        const { name, description, config } = input;
        const canvas =
          config === undefined
            ? undefined
            : dashboardConfigV2Schema.parse(config);
        const next = dashboard.project.unsaved
          ? await createCustomAnalysis(dashboard.project.siteId, {
              name: name ?? dashboard.name,
              description: description ?? dashboard.description,
              config: canvas ?? dashboard.config,
            })
          : await updateCustomAnalysis(
              dashboard.project.siteId,
              dashboard.id,
              dashboard.revision,
              { name, description, config: canvas },
            );
        return { dashboard: next };
      }
      return updateCanvasDashboard(dashboard.id, {
        ...input,
        expectedRevision: dashboard.revision,
      });
    },
    onSuccess: ({ dashboard: next }) => {
      store(next);
      toast.success(copy.toasts.saved);
      if (project?.unsaved) {
        const target = links.dashboard(next.id);
        leave.allowLeavingTo(target.split("?")[0]!);
        navigateWithTransition(router, target);
      }
    },
    onError: (error) =>
      (error instanceof DashboardRequestError &&
        error.code === "dashboard_revision_conflict") ||
      (error instanceof CustomAnalysisRequestError && error.status === 409)
        ? onConflict()
        : errorToast(messages, error),
  });
  const remove = useMutation({
    mutationFn: async () => {
      if ("project" in dashboard)
        await archiveCustomAnalysis(
          dashboard.project.siteId,
          dashboard.id,
          dashboard.revision,
        );
      else await deleteDashboard(dashboard.id);
    },
    onSuccess: () => {
      queryClient.removeQueries({ queryKey: detailKey });
      void queryClient.invalidateQueries({ queryKey: listKey });
      toast.success(copy.toasts.deleted);
      navigateWithTransition(router, links.home);
    },
    onError: (error) => errorToast(messages, error),
  });
  const duplicate = useMutation({
    mutationFn: async () => {
      if ("project" in dashboard) {
        const next = await copyCustomAnalysis(
          dashboard.project.siteId,
          dashboard.id,
          dashboard.revision,
          copyName,
        );
        return { dashboard: next };
      }
      return createCanvasDashboard({
        teamId: dashboard.teamId,
        name: copyName.trim(),
        description: dashboard.description,
        icon: dashboard.icon,
        visibility: "private",
        config: freshCanvasCopy(copyPlan.config),
      });
    },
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
    nativeDashboard && !nativeDashboard.isOwner
      ? formatI18nTemplate(copy.owner, { name: nativeDashboard.ownerName })
      : "",
  ].filter(Boolean);
  const automatic = isAutomaticLayout(config.layout, columns);

  const viewActions = (
    <>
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
          {(!project || dashboard.canEdit) && (
            <DropdownMenuItem
              disabled={duplicate.isPending}
              onSelect={() => {
                duplicateAfterMenu.current = true;
              }}
            >
              <RiFileCopyLine />
              {copy.actions.duplicate}
            </DropdownMenuItem>
          )}
          {dashboard.canDelete ? (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                variant="destructive"
                onSelect={() => setDeleteOpen(true)}
              >
                <RiDeleteBinLine />
                {project
                  ? messages.customAnalyses.archive
                  : copy.actions.delete}
              </DropdownMenuItem>
            </>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  );
  useEffect(() => {
    if (!editing || editorTarget || addingMetric) return;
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
  }, [addingMetric, editing, editorTarget, redo, undo]);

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
          if (project?.unsaved) project.unsaved.cancel();
          else setDraft(null);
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
          save.mutate({ config: draft }, { onSuccess: () => setDraft(null) });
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
            {project?.fixed
              ? project.fixed.copyHref && (
                  <Button asChild>
                    <Link href={project.fixed.copyHref}>
                      {messages.customAnalyses.copyOfficial}
                    </Link>
                  </Button>
                )
              : editing
                ? editActions
                : viewActions}
          </AutoTransition>
        }
      />
      {project?.fixed?.notices}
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
          // The first cards were read for the default range; hand them over
          // only once that range is applied, so the first render matches them.
          <DashboardReadTransportProvider
            ready={rangeApplied}
            reads={
              !hasRefreshed && rangeApplied && currentRange === defaultRange
                ? opening?.reads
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
                    onCopy={() => {
                      setCopying({
                        cards: [{ card, size: placement.size }],
                        name: canvasDefaultTitle(card, messages),
                      });
                      setCopyingOpen(true);
                    }}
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
            <div className="grid gap-2 sm:auto-cols-fr sm:grid-flow-col">
              <button
                type="button"
                onClick={() => setEditorTarget({})}
                className={ADD_TILE}
              >
                <RiAddLine className="size-4" aria-hidden />
                {copy.actions.addCardTile}
              </button>
              {project && (
                <button
                  type="button"
                  onClick={() => setAddingMetric(true)}
                  className={ADD_TILE}
                >
                  <RiFunctionLine className="size-4" aria-hidden />
                  {messages.customAnalyses.metric.add}
                </button>
              )}
            </div>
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

      {project && addingMetric !== null && (
        <Suspense fallback={null}>
          <MetricDialog
            open={addingMetric}
            onOpenChange={setAddingMetric}
            viewer={userId}
            siteId={project.siteId}
            selection={canvasSelection}
            locale={locale}
            messages={messages}
            onAdd={(_, { card, size }) =>
              setDraft((current) =>
                putCanvasCard(current ?? dashboard.config, card, size, columns),
              )
            }
          />
        </Suspense>
      )}

      <AddCardDialog
        item={copying}
        open={copyingOpen}
        onOpenChange={setCopyingOpen}
        userId={userId}
        currentId={dashboard.id}
        catalog={project?.catalog ?? catalog}
        dashboardHref={
          dirty ? undefined : (links.copyDestination ?? links.dashboard)
        }
        messages={messages}
      />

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

      {project && (
        <LeaveDialog
          blocker={leave.blocker}
          copy={messages.siteSettings.unsaved}
        />
      )}
      <AlertDialog open={deleteOpen} onOpenChange={setDeleteOpen}>
        <AlertDialogContent size="sm">
          <AlertDialogHeader>
            <AlertDialogTitle icon={RiDeleteBinLine}>
              {project
                ? messages.customAnalyses.archive
                : copy.deleteDialog.title}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {dashboard.visibility === "team"
                ? copy.deleteDialog.sharedDescription
                : project
                  ? messages.customAnalyses.archiveDescription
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
              {project
                ? messages.customAnalyses.archive
                : copy.deleteDialog.confirm}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
  return content;
}

/** How long the page waits for what was started ahead; it then reads the rest
 * itself. The server gives up earlier, so only a lost connection takes this
 * long. */
const OPENING_LIMIT_MS = 20_000;

function useOpeningReads(
  opening: DashboardOpening | null,
): DashboardOpeningReads | null | undefined {
  const [started, setStarted] = useState<
    DashboardOpeningReads | null | undefined
  >(opening ? undefined : null);
  useEffect(() => {
    if (!opening) return;
    let current = true;
    // One limit for the answer and for every card in it.
    const limit = new Promise<null>((resolve) => {
      setTimeout(() => resolve(null), OPENING_LIMIT_MS);
    });
    void Promise.race([opening.reads.catch(() => null), limit]).then(
      (value) => {
        if (!current) return;
        setStarted(
          value && {
            ...value,
            reads: Object.fromEntries(
              Object.entries(value.reads).map(([key, read]) => [
                key,
                Promise.race([read, limit]),
              ]),
            ),
          },
        );
      },
    );
    return () => {
      current = false;
    };
  }, [opening]);
  return started;
}

export function CustomDashboardPage({
  dashboardId,
  opening: routeOpening,
  userId,
  locale,
  messages,
  teams,
  links,
}: {
  readonly dashboardId: string;
  /** The config and first cards from SSR; null on client navigation. */
  readonly opening?: DashboardOpening | null;
  readonly userId: string;
  readonly locale: Locale;
  readonly messages: AppMessages;
  /** Teams whose sites this dashboard may read (one team for team scope). */
  readonly teams: readonly CatalogTeam[];
  readonly links: DashboardPageLinks;
}) {
  const copy = messages.customDashboards;
  const appliedDefaults = useRef<string | null>(null);
  const [opening] = useState(
    () => routeOpening ?? currentDashboardOpening(dashboardId),
  );
  useEffect(() => showDashboard(dashboardId, opening), [dashboardId, opening]);
  const openingReads = useOpeningReads(opening);
  const [openedPeriod] = useState(useShownPeriod());
  const query = useQuery(
    canvasDashboardDetailQueryOptions(
      userId,
      dashboardId,
      opening?.deferred,
      opening?.startedAt,
    ),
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
          opening={
            openingReads &&
            openingReads.revision !== query.data.dashboard.revision
              ? null
              : openingReads
          }
          appliedDefaults={appliedDefaults}
          openedPeriod={openedPeriod}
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
