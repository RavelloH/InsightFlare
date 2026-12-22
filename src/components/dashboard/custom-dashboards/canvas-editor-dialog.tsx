import { type ReactNode, useMemo, useState } from "react";
import { Button } from "@insightflare/ui/button";
import { Input } from "@insightflare/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@insightflare/ui/select";
import { RiBarChartBoxLine } from "@remixicon/react";
import { useQuery } from "@tanstack/react-query";

import {
  type CanvasCardSelection,
  DashboardRequestError,
} from "@/lib/custom-dashboards/client/api";
import type { DataSource } from "@/lib/custom-dashboards/contract/config";
import {
  buildPrivateCanvasObservedCard,
  buildPrivateCanvasPageEventConversionCard,
  buildPrivateCanvasTimeCard,
  type DashboardCardV2,
  type DashboardConfigV2,
  type DashboardQueryV2,
  privateCanvasEventKey,
  type PrivateCanvasObservedCapability,
  privateCanvasObservedHistogram,
  privateCanvasPageEventConversion,
  type PrivateCanvasPreviewCard,
  privateCanvasTimeGraph,
  type PrivateCanvasVisitProject,
  privateCanvasVisitProjectState,
} from "@/lib/custom-dashboards/contract/config-v2";
import type {
  CardSize,
  LayoutColumnCount,
} from "@/lib/custom-dashboards/contract/sizes";
import {
  getCanvasPreset,
  type PresetId,
} from "@/lib/custom-dashboards/contract/visualization-v2";
import { canvasCardSizes } from "@/lib/custom-dashboards/editor/canvas-draft";
import {
  canvasSchemaTables,
  inferCanvasCardSchema,
} from "@/lib/custom-dashboards/query/canvas-card-schema";
import { fetchFunnels } from "@/lib/dashboard/client/data";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";

import { useCanvasCardData } from "./canvas-card";
import { canvasDefaultTitle, canvasSeriesLabels } from "./canvas-card-heading";
import { ChartRail } from "./canvas-chart-rail";
import {
  observedCanvasNote,
  pageEventCanvasState,
  relabelCanvasDatasets,
} from "./canvas-column-labels";
import { useCanvasEditorChecks } from "./canvas-editor-checks";
import {
  DiscardChangesDialog,
  EditorActions,
  EditorHistoryBar,
  editorSectionOf,
  focusEditorSection,
  useEditorShortcuts,
} from "./canvas-editor-chrome";
import { canvasCopy } from "./canvas-editor-copy";
import type { HintAction } from "./canvas-editor-diagnostics";
import { type Copy, FieldMapping, PreviewHints } from "./canvas-editor-fields";
import { EditorIssueList } from "./canvas-editor-issues";
import {
  type RecipeFact,
  scopedVisitDifference,
  withScopedVisitSecondSource,
} from "./canvas-editor-model";
import {
  preferredSite,
  recommendedPresets,
  suggestedTitle,
} from "./canvas-editor-parts";
import {
  EditorPreviewPane,
  EditorSizeChoice,
  useCanvasEditorPreview,
} from "./canvas-editor-preview";
import { hasCanvasScaffold } from "./canvas-editor-scaffold";
import {
  BasicsSection,
  DataSection,
  FieldDisplaySection,
  LayersSection,
  PipelineSection,
  StyleSection,
} from "./canvas-editor-sections";
import {
  canvasDatasetLabeler,
  useCanvasEditorActions,
  useCanvasEditorDraft,
  useCanvasEditorSchema,
} from "./canvas-editor-state";
import { CanvasQueryEditor } from "./canvas-query-editor";
import {
  type CanvasReadHost,
  privateScopedCanvasDraftHost,
  privateScopedCanvasVisitProjectHost,
} from "./canvas-read-host";
import { CanvasTransformControls } from "./canvas-transform-controls";
import { CardEditorFrame, FormSection } from "./card-editor-frame";
import { type SourceCatalog, uniqueSiteNames } from "./source-catalog";
import { useEditorHistory } from "./use-editor-history";

export { changeCanvasPreset, makeCanvasQuery } from "./canvas-editor-model";
export { CANVAS_PREVIEW_DELAY_MS } from "./canvas-editor-preview";

function PortableCanvasEditorDialog({
  open,
  onOpenChange,
  initialCard,
  initialSize,
  initialFact = "visit",
  config,
  columns,
  catalog,
  locale,
  messages,
  host,
  selection,
  onSubmit,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly initialCard?: DashboardCardV2;
  readonly initialSize?: CardSize;
  /** What a new card's example reads: page visits, or custom events. */
  readonly initialFact?: RecipeFact;
  readonly config: DashboardConfigV2;
  readonly columns: LayoutColumnCount;
  readonly catalog: SourceCatalog;
  readonly locale: Locale;
  readonly messages: AppMessages;
  readonly host: CanvasReadHost;
  readonly selection: CanvasCardSelection;
  readonly onSubmit: (card: DashboardCardV2, size: CardSize) => void;
}) {
  const copy: Copy = (key) => canvasCopy(locale, key);
  const dashboardCopy = messages.customDashboards;
  const site = preferredSite(config, catalog);
  // The funnel chart starts from one of the site's funnels.
  const siteFunnels = useQuery({
    queryKey: ["custom-dashboard", "editor-funnels", site ?? ""],
    queryFn: ({ signal }) => fetchFunnels(site ?? "", { signal }),
    enabled: open && Boolean(site),
    staleTime: 60_000,
  });
  const funnelId = siteFunnels.data?.data.items[0]?.id;
  const { history, card, setCard, size, setSize, dirty } = useCanvasEditorDraft(
    { initialCard, initialSize, site, initialFact },
  );
  const { undo, redo } = history;
  const allowed = canvasCardSizes(card);
  const siteNames = useMemo(
    () => uniqueSiteNames(catalog.sites),
    [catalog.sites],
  );
  const shown = useCanvasEditorPreview({
    open,
    card,
    size,
    config,
    columns,
    host,
    selection,
    siteNames,
    locale,
    copy,
  });
  const { read } = shown;
  const { datasets, fields, resolvers } = useCanvasEditorSchema({
    card,
    setCard,
    read: shown.changed ? undefined : read.data?.datasets,
    locale,
  });
  const loaded = Boolean(read.data) && !shown.changed && !read.isFetching;
  const labelOf = canvasDatasetLabeler(card, copy);
  const actions = useCanvasEditorActions({
    card,
    setCard,
    size,
    setSize,
    fields,
    site,
    funnelId,
    initialFact,
    fromExample: !initialCard,
    copy,
  });
  const { currentPreset, currentFact, changeVisual } = actions;
  const exampleFor = (preset: PresetId | undefined) =>
    Boolean(
      site &&
      preset &&
      hasCanvasScaffold(preset, { fact: currentFact, funnelId }),
    );
  const seriesLabels = useMemo(
    () => canvasSeriesLabels(card, catalog.label, messages, datasets),
    [card, catalog.label, messages, datasets],
  );
  const recommended = useMemo(() => recommendedPresets(datasets), [datasets]);
  const checks = useCanvasEditorChecks({
    card,
    size,
    allowed,
    preset: currentPreset,
    hasExample: exampleFor(currentPreset),
    preview: shown,
    fields,
    recommended,
    resolvers,
    datasetLabel: labelOf,
    initial: { card: initialCard, size: initialSize },
    locale,
    messages,
    copy,
    onSubmit,
  });
  const runHint = (action: HintAction) => {
    if (action.kind === "example") actions.applyExample();
    else if (action.kind === "chart") actions.choosePreset(action.preset);
    else setSize(action.size);
  };
  // The calculation steps open on their own for cards that use them, and
  // for a problem located inside them.
  const [stepsOpen, setStepsOpen] = useState(() => card.transforms.length > 0);
  /** Brings the control a problem is about into view and focus. */
  const locate = (path: readonly PropertyKey[]) => {
    const section = editorSectionOf(path);
    const at = path[0] === "visualization" ? path.slice(1) : path;
    if (at[0] === "transforms") setStepsOpen(true);
    focusEditorSection(section);
  };
  const renderQuery = (query: DashboardQueryV2, index: number) => (
    <CanvasQueryEditor
      query={query}
      index={index}
      catalog={catalog}
      messages={messages}
      locale={locale}
      removable
      onChange={(next) => actions.changeQuery(query, next)}
      onRemove={() => actions.removeData([query.id])}
    />
  );
  const [confirmClose, setConfirmClose] = useState(false);
  /** Closing with unsaved edits asks first. */
  const requestClose = (next: boolean) => {
    if (next) return onOpenChange(true);
    if (dirty) setConfirmClose(true);
    else onOpenChange(false);
  };
  useEditorShortcuts(open, { submit: checks.submit, undo, redo });
  const visual = card.visualization;
  const family = currentPreset
    ? getCanvasPreset(currentPreset)?.family
    : undefined;

  return (
    <>
      <CardEditorFrame
        open={open}
        onOpenChange={requestClose}
        rail={
          <ChartRail
            value={currentPreset}
            recommended={recommended}
            fields={fields}
            locale={locale}
            copy={copy}
            onChange={actions.choosePreset}
          />
        }
        footerStart={
          <EditorHistoryBar
            canUndo={history.canUndo}
            canRedo={history.canRedo}
            onUndo={() => {
              actions.clearRemoval();
              history.undo();
            }}
            onRedo={history.redo}
            status={actions.removal}
            copy={copy}
          />
        }
        icon={RiBarChartBoxLine}
        title={
          initialCard
            ? dashboardCopy.editor.editTitle
            : dashboardCopy.editor.addTitle
        }
        description={copy("dialogDescription")}
        labels={{
          configure: dashboardCopy.editor.configure,
          preview: dashboardCopy.editor.preview,
        }}
        configure={
          <>
            <DataSection
              card={card}
              presetId={currentPreset}
              renderQuery={renderQuery}
              copy={copy}
            />
            <PipelineSection
              card={card}
              shown={currentPreset !== "text"}
              canAddQuery={Boolean(site)}
              renderQuery={renderQuery}
              onAddQuery={actions.addQuery}
              advancedOpen={stepsOpen}
              onAdvancedOpenChange={setStepsOpen}
              fields={fields}
              locale={locale}
              catalog={catalog}
              datasetLabel={labelOf}
              onTransformsChange={actions.changeTransforms}
              onCardChange={setCard}
              copy={copy}
            />
            {visual.mode === "preset" ? (
              <FieldMapping
                visual={visual}
                fields={fields}
                loaded={loaded}
                datasetLabel={labelOf}
                locale={locale}
                copy={copy}
                onChange={changeVisual}
                onExample={
                  exampleFor(visual.presetId) ? actions.applyExample : undefined
                }
              />
            ) : null}
            <StyleSection
              visual={visual}
              locale={locale}
              onChange={changeVisual}
              copy={copy}
            />
            <FieldDisplaySection
              visual={visual}
              fields={fields}
              datasetLabel={labelOf}
              locale={locale}
              onChange={changeVisual}
              copy={copy}
            />
            <LayersSection
              visual={visual}
              family={family}
              fields={fields}
              datasetLabel={labelOf}
              locale={locale}
              onChange={changeVisual}
              copy={copy}
            />
            <BasicsSection
              card={card}
              titlePlaceholder={
                suggestedTitle(card, messages, locale) ||
                dashboardCopy.editor.titlePlaceholder
              }
              labels={{
                section: dashboardCopy.editor.sectionBasics,
                title: dashboardCopy.editor.titleLabel,
              }}
              onCardChange={setCard}
              copy={copy}
            />
          </>
        }
        preview={
          <EditorPreviewPane
            state={shown}
            size={size}
            title={
              shown.card.title ||
              suggestedTitle(shown.card, messages, locale) ||
              canvasDefaultTitle(shown.card, messages, shown.datasets)
            }
            locale={locale}
            messages={messages}
            seriesLabels={seriesLabels}
            copy={copy}
            notes={
              <>
                <PreviewHints
                  hints={checks.hints}
                  label={messages.customDashboards.canvas.hints.listLabel}
                  onAction={runHint}
                />
                <EditorSizeChoice
                  size={size}
                  allowed={allowed}
                  labels={dashboardCopy.sizes}
                  label={dashboardCopy.editor.size}
                  onChange={setSize}
                  copy={copy}
                />
                <EditorIssueList
                  issues={checks.dataIssues}
                  locale={locale}
                  showDetail
                  onLocate={locate}
                />
              </>
            }
          />
        }
        notice={
          checks.submitIssues.length ? (
            <EditorIssueList
              key={checks.submitAttempt}
              autoFocus
              issues={checks.submitIssues}
              locale={locale}
              showDetail
              onLocate={locate}
            />
          ) : null
        }
        footer={
          <EditorActions
            adding={!initialCard}
            canApply={allowed.includes(size)}
            onCancel={() => requestClose(false)}
            onApply={checks.submit}
            labels={dashboardCopy.editor}
          />
        }
      />
      <DiscardChangesDialog
        open={confirmClose}
        onOpenChange={setConfirmClose}
        onDiscard={() => onOpenChange(false)}
        copy={copy}
      />
    </>
  );
}

export type ScopedCardEdit =
  | { readonly kind: "project"; readonly project: PrivateCanvasVisitProject }
  | { readonly kind: "draft"; readonly card: PrivateCanvasPreviewCard };

type ScopedProjectEditorProps = {
  readonly mode: "scoped-project";
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly initialCard: PrivateCanvasPreviewCard;
  readonly size: CardSize;
  readonly viewer: string;
  readonly teamId: string;
  readonly dashboardId: string;
  readonly revision: number;
  readonly catalog: SourceCatalog;
  readonly locale: Locale;
  readonly messages: AppMessages;
  readonly selection: CanvasCardSelection;
  readonly saving: boolean;
  readonly renderSecondSource?: (
    source: DataSource,
    approve: (source: DataSource) => void,
    permits: (source: DataSource) => boolean,
  ) => ReactNode;
  readonly onSubmit: (edit: ScopedCardEdit) => void;
};

export function CanvasEditorDialog(
  props:
    | (Parameters<typeof PortableCanvasEditorDialog>[0] & {
        readonly mode?: "portable";
      })
    | ScopedProjectEditorProps,
) {
  return props.mode === "scoped-project" ? (
    <ScopedProjectEditor {...props} />
  ) : (
    <PortableCanvasEditorDialog {...props} />
  );
}

/** A restricted configuration of the same editor frame, transformer controls,
 * field mapping, history and preview. Source and visual family stay locked. */
function ScopedProjectEditor({
  open,
  onOpenChange,
  initialCard,
  size,
  viewer,
  teamId,
  dashboardId,
  revision,
  catalog,
  locale,
  messages,
  selection,
  saving,
  renderSecondSource,
  onSubmit,
}: ScopedProjectEditorProps) {
  const copy: Copy = (key) => canvasCopy(locale, key);
  const dashboard = messages.customDashboards;
  const history = useEditorHistory(() => initialCard);
  const card = history.value;
  const visual = card.visualization;
  const draft = useMemo(() => privateCanvasVisitProjectState(card), [card]);
  const difference = useMemo(() => scopedVisitDifference(card), [card]);
  const [choosingSecond, setChoosingSecond] = useState(false);
  const histogram = useMemo(() => privateCanvasObservedHistogram(card), [card]);
  const conversion = useMemo(
    () => privateCanvasPageEventConversion(card),
    [card],
  );
  const [targetDraft, setTargetDraft] = useState<string | null>(null);
  const target = targetDraft ?? conversion?.definition.eventKey ?? "custom:";
  const split = target.indexOf(":");
  const namespace = target.slice(0, split),
    name = target.slice(split + 1);
  const hasPendingTarget =
    targetDraft !== null && target !== conversion?.definition.eventKey;
  const timeGrid = useMemo(() => privateCanvasTimeGraph(card), [card]);
  const supported = Boolean(
    draft || difference || histogram || timeGrid || conversion,
  );
  // Do not replace an existing Project or dual-source graph in one click.
  const canChooseHistogram = Boolean(histogram || (draft && !draft.project));
  const chooseHistogram = (capability: PrivateCanvasObservedCapability) => {
    const query = card.queries[0];
    if (
      !query ||
      !canChooseHistogram ||
      histogram?.definition.capability === capability
    )
      return;
    const preset =
      histogram && visual.mode === "preset" && visual.presetId === "table"
        ? "table"
        : getCanvasPreset("category-bar")?.allowedSizes.includes(size)
          ? "category-bar"
          : "table";
    const next = buildPrivateCanvasObservedCard(
      card.id,
      card.title,
      query.source,
      capability,
      preset,
      query.id,
    );
    if (next)
      history.set(
        { ...next, description: card.description },
        { checkpoint: true },
      );
  };
  const base = useMemo(
    () => privateCanvasVisitProjectState(initialCard),
    [initialCard],
  );
  const host = useMemo(
    () =>
      difference || histogram || timeGrid || conversion
        ? privateScopedCanvasDraftHost(
            viewer,
            teamId,
            dashboardId,
            revision,
            card,
          )
        : privateScopedCanvasVisitProjectHost(
            viewer,
            teamId,
            dashboardId,
            revision,
            card.id,
            draft?.project ?? null,
          ),
    [
      viewer,
      teamId,
      dashboardId,
      revision,
      card,
      draft,
      difference,
      histogram,
      timeGrid,
      conversion,
    ],
  );
  const read = useCanvasCardData({
    host,
    card,
    selection,
    enabled: open && supported,
  });
  const terminalPreview =
    read.error instanceof DashboardRequestError &&
    (read.error.code === "dashboard_revision_conflict" ||
      read.error.code === "dashboard_not_found")
      ? read.error.code
      : null;
  const response =
    supported && read.fetchStatus === "idle" && !read.isError
      ? read.data
      : undefined;
  const datasets = useMemo(
    () => relabelCanvasDatasets(card, response?.datasets ?? [], locale),
    [card, response, locale],
  );
  const fields = useMemo(
    () =>
      relabelCanvasDatasets(
        card,
        canvasSchemaTables(
          inferCanvasCardSchema(card),
          response?.datasets ?? [],
        ),
        locale,
      ).flatMap(({ id, columns }) =>
        columns.map((column) => ({ datasetId: id, column })),
      ),
    [card, response, locale],
  );
  const seriesLabels = useMemo(
    () => canvasSeriesLabels(card, catalog.label, messages, datasets),
    [card, catalog.label, messages, datasets],
  );
  const labelOf = (id: string) =>
    id === base?.queryId
      ? copy("scopedVisitMetricViews")
      : dashboard.canvas.transforms.project;
  const status = !supported
    ? "unavailable"
    : read.isError
      ? "error"
      : !response
        ? "loading"
        : response.status === "ok"
          ? "ready"
          : "unavailable";
  const dirty = JSON.stringify(card) !== JSON.stringify(initialCard);
  const changed =
    JSON.stringify(draft?.project) !== JSON.stringify(base?.project);
  const signedValue =
    difference &&
    response?.datasets.find((d) => d.id === difference.formula.id)?.rows[0]
      ?.values[difference.output.fieldId];
  const observedData =
    histogram && response?.datasets.find((d) => d.id === histogram.id);
  const observedReady = !!(
    histogram &&
    observedData?.kind === "table" &&
    observedData.metadata.completeness === "complete" &&
    observedData.metadata.precision === "exact" &&
    !observedData.metadata.truncated &&
    !observedData.metadata.cursor &&
    observedData.columns.some((c) => c.id === "band") &&
    observedData.columns.some(
      (c) =>
        c.id ===
        (histogram.definition.source === "session"
          ? "observedSessions"
          : "observedVisitors"),
    ) &&
    response?.queries.some(
      (q) => q.queryId === histogram.id && q.status === "ok",
    )
  );
  const observedNoteKey =
    histogram &&
    observedCanvasNote(
      histogram.definition.source,
      observedReady && response?.status === "ok" ? observedData : undefined,
    );
  const timed =
    timeGrid && response?.datasets.find((d) => d.id === timeGrid.op.id);
  const timeReady =
    timeGrid &&
    timed?.kind === "table" &&
    timed.metadata.completeness === "complete" &&
    (timed.metadata.precision === "exact" ||
      (timeGrid.op.kind === "compareStoredPeriods" &&
        timed.metadata.precision === "approximate" &&
        !!timed.metadata.visitPeriodComparison?.roundedQuotients) ||
      (timeGrid.op.kind === "runningHourlyMean" &&
        timed.metadata.precision === "approximate" &&
        !!timed.metadata.prefixMean?.roundedQuotients)) &&
    !timed.metadata.truncated &&
    !timed.metadata.cursor &&
    (timeGrid.op.kind === "fillTimeGaps"
      ? timed.metadata.zeroFill?.kind === "stored-visit-absence"
      : timeGrid.op.kind === "compareStoredPeriods"
        ? timed.metadata.visitPeriodComparison?.kind ===
          "stored-visit-equal-elapsed"
        : timeGrid.op.kind === "runningHourlyMean"
          ? timed.metadata.prefixMean?.kind === "stored-visit-hour-prefix"
          : timed.metadata.timeResample?.kind ===
            "stored-visit-hour-to-local-day") &&
    response?.queries.some(
      (q) => q.queryId === timeGrid.query.id && q.status === "ok",
    );
  const conversionData =
    conversion && response?.datasets.find((d) => d.id === conversion.id);
  const conversionState = pageEventCanvasState(conversionData || undefined);
  const conversionReady =
    conversionState &&
    response?.queries.some(
      (q) =>
        q.queryId === (conversion ? conversion.id : undefined) &&
        q.status === "ok",
    );
  const canApply = Boolean(
    dirty &&
    (!conversion || !hasPendingTarget) &&
    !saving &&
    !choosingSecond &&
    response?.status === "ok" &&
    (difference
      ? signedValue?.kind === "value" &&
        typeof signedValue.value === "number" &&
        Number.isSafeInteger(signedValue.value)
      : conversion
        ? conversionReady
        : timeGrid
          ? timeReady
          : histogram
            ? observedReady
            : draft?.project && changed),
  );
  const submit = () => {
    if (!canApply) return;
    if (difference || histogram || timeGrid || conversion)
      onSubmit({ kind: "draft", card });
    else if (draft?.project)
      onSubmit({ kind: "project", project: draft.project });
  };
  const [confirmClose, setConfirmClose] = useState(false);
  const requestClose = (next: boolean) => {
    if (next) return onOpenChange(true);
    if (saving) return;
    if (dirty) setConfirmClose(true);
    else onOpenChange(false);
  };
  useEditorShortcuts(open && !saving, {
    submit,
    undo: history.undo,
    redo: history.redo,
  });

  return (
    <>
      <CardEditorFrame
        open={open}
        onOpenChange={requestClose}
        icon={RiBarChartBoxLine}
        title={dashboard.editor.editTitle}
        description={copy(
          conversion
            ? "pageEventEvidence"
            : timeGrid?.op.kind === "compareStoredPeriods"
              ? "timeGridPeriodEvidence"
              : timeGrid
                ? "timeGridEvidence"
                : histogram
                  ? "observedEvidence"
                  : difference
                    ? "scopedDifferenceDescription"
                    : "scopedProjectSourceLocked",
        )}
        labels={{
          configure: dashboard.editor.configure,
          preview: dashboard.editor.preview,
        }}
        footerStart={
          <EditorHistoryBar
            canUndo={history.canUndo && !saving}
            canRedo={history.canRedo && !saving}
            onUndo={history.undo}
            onRedo={history.redo}
            status={null}
            copy={copy}
          />
        }
        configure={
          <fieldset
            disabled={saving || Boolean(terminalPreview)}
            className="grid gap-4"
          >
            <FormSection title={copy("pipeline")} section="pipeline">
              <p className="text-sm text-muted-foreground">
                {catalog.label(initialCard.queries[0]!.source)}
              </p>
              {(timeGrid || (draft && !draft.project)) && !choosingSecond && (
                <div
                  role="group"
                  aria-label={copy("timeGridLabel")}
                  className="flex flex-wrap gap-2"
                >
                  {(
                    [
                      "fillTimeGaps",
                      "resampleTime",
                      "runningHourlyMean",
                      "compareStoredPeriods",
                    ] as const
                  ).map((mode) => (
                    <Button
                      key={mode}
                      type="button"
                      size="sm"
                      variant={
                        timeGrid?.op.kind === mode ? "secondary" : "outline"
                      }
                      disabled={
                        mode === "compareStoredPeriods" &&
                        card.queries[0]?.source.type === "site"
                      }
                      aria-pressed={timeGrid?.op.kind === mode}
                      onClick={() => {
                        if (timeGrid?.op.kind === mode) return;
                        const next = buildPrivateCanvasTimeCard(
                          card,
                          mode,
                          getCanvasPreset("time-bar")?.allowedSizes.includes(
                            size,
                          )
                            ? "time-bar"
                            : "table",
                        );
                        if (next) history.set(next, { checkpoint: true });
                      }}
                    >
                      {copy(
                        mode === "compareStoredPeriods"
                          ? "timeGridPrior"
                          : mode === "fillTimeGaps"
                            ? "timeGridHours"
                            : mode === "runningHourlyMean"
                              ? "timeGridMean"
                              : "timeGridDays",
                      )}
                    </Button>
                  ))}
                </div>
              )}
              {(conversion || (draft && !draft.project)) && !choosingSecond && (
                <div
                  className="grid gap-2"
                  role="group"
                  aria-label={copy("pageEventIntersection")}
                >
                  <p className="text-sm text-muted-foreground">
                    {copy("pageEventEvidence")}
                  </p>
                  <div className="flex flex-wrap gap-2">
                    <Select
                      value={namespace}
                      onValueChange={(n) => setTargetDraft(n + ":" + name)}
                    >
                      <SelectTrigger aria-label={copy("pageEventNamespace")}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="custom">custom</SelectItem>
                        <SelectItem value="system">system</SelectItem>
                      </SelectContent>
                    </Select>
                    <Input
                      aria-label={copy("pageEventName")}
                      value={name}
                      placeholder={
                        namespace === "custom" ? "checkout" : "@purchase"
                      }
                      aria-invalid={
                        !!name &&
                        !privateCanvasEventKey.safeParse(target).success
                      }
                      onChange={(e) =>
                        setTargetDraft(namespace + ":" + e.target.value)
                      }
                    />
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={
                        !privateCanvasEventKey.safeParse(target).success ||
                        target === conversion?.definition.eventKey
                      }
                      onClick={() => {
                        const q = card.queries[0];
                        if (!q) return;
                        const next = buildPrivateCanvasPageEventConversionCard(
                          card.id,
                          card.title,
                          q.source,
                          target,
                          q.id,
                        );
                        if (next) {
                          history.set(
                            { ...next, description: card.description },
                            { checkpoint: true },
                          );
                          setTargetDraft(null);
                        }
                      }}
                    >
                      {copy("pageEventIntersection")}
                    </Button>
                  </div>
                </div>
              )}
              {canChooseHistogram && !choosingSecond && (
                <div
                  role="group"
                  aria-label={copy("observedGrain")}
                  className="flex flex-wrap gap-2"
                >
                  {(
                    [
                      [
                        "session.observed_views_histogram",
                        "observedSessionDistribution",
                      ],
                      [
                        "visitor.observed_sessions_histogram",
                        "observedVisitorDistribution",
                      ],
                    ] as const
                  ).map(([capability, label]) => (
                    <Button
                      key={capability}
                      type="button"
                      size="sm"
                      variant={
                        histogram?.definition.capability === capability
                          ? "secondary"
                          : "outline"
                      }
                      aria-pressed={
                        histogram?.definition.capability === capability
                      }
                      onClick={() => chooseHistogram(capability)}
                    >
                      {copy(label)}
                    </Button>
                  ))}
                </div>
              )}
              {renderSecondSource &&
                supported &&
                !histogram &&
                !timeGrid &&
                !conversion &&
                (choosingSecond ? (
                  renderSecondSource(
                    card.queries[1]?.source ?? card.queries[0]!.source,
                    (source) => {
                      const next = withScopedVisitSecondSource(card, source);
                      if (!next) return;
                      if (JSON.stringify(next) !== JSON.stringify(card))
                        history.set(next, { checkpoint: true });
                      setChoosingSecond(false);
                    },
                    (source) =>
                      Boolean(withScopedVisitSecondSource(card, source)),
                  )
                ) : (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="w-fit"
                    onClick={() => setChoosingSecond(true)}
                  >
                    {copy(
                      difference
                        ? "scopedEditSecondSource"
                        : "scopedAddSecondSource",
                    )}
                  </Button>
                ))}
              {choosingSecond && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="w-fit"
                  onClick={() => setChoosingSecond(false)}
                >
                  {dashboard.editor.cancel}
                </Button>
              )}
              {difference ? (
                <CanvasTransformControls
                  scope="scoped-alignment"
                  card={card}
                  locale={locale}
                  sourceLabels={[
                    catalog.label(card.queries[0]!.source),
                    catalog.label(card.queries[1]!.source),
                  ]}
                  orderLabel={copy("scopedDifferenceOrder")}
                  onChange={(transforms) =>
                    history.set({ ...card, transforms }, { checkpoint: true })
                  }
                />
              ) : histogram || timeGrid || conversion ? null : (
                <CanvasTransformControls
                  scope="scoped-project"
                  card={card}
                  fields={fields}
                  locale={locale}
                  datasetLabel={labelOf}
                  onChange={(transforms) =>
                    history.set(
                      {
                        ...card,
                        transforms,
                        visualization:
                          !transforms.length &&
                          base?.queryId &&
                          card.visualization.mode === "preset"
                            ? {
                                ...card.visualization,
                                bindings: {
                                  value: [
                                    {
                                      datasetId: base.queryId,
                                      fieldId: "views",
                                    },
                                  ],
                                },
                              }
                            : card.visualization,
                      },
                      { checkpoint: true },
                    )
                  }
                />
              )}
            </FormSection>
            {!difference &&
            !histogram &&
            !timeGrid &&
            !conversion &&
            visual.mode === "preset" ? (
              <FieldMapping
                visual={visual}
                fields={fields}
                loaded={Boolean(response)}
                datasetLabel={labelOf}
                locale={locale}
                copy={copy}
                onChange={(visualization) =>
                  history.set({ ...card, visualization }, { checkpoint: true })
                }
              />
            ) : null}
          </fieldset>
        }
        preview={
          <EditorPreviewPane
            state={{
              read,
              card,
              status,
              datasets,
              reference: [],
              requested: supported && !terminalPreview,
              pending: read.isFetching,
              changed: false,
              invalid: !supported,
              note: conversion
                ? copy(
                    conversionState === "observed-rounded"
                      ? "pageEventRounded"
                      : "pageEventEvidence",
                  )
                : observedNoteKey
                  ? copy(observedNoteKey)
                  : supported
                    ? copy("scopedVisitsCardNote")
                    : undefined,
            }}
            size={size}
            emptyNotice={
              conversionState === "empty-subject"
                ? copy("observedEmptyScope")
                : observedNoteKey && observedNoteKey !== "observedEvidence"
                  ? copy(observedNoteKey)
                  : undefined
            }
            title={card.title || copy("scopedVisitMetricViews")}
            locale={locale}
            messages={messages}
            seriesLabels={seriesLabels}
            notes={null}
            copy={copy}
          />
        }
        notice={
          terminalPreview ? (
            <p role="alert" className="text-sm text-muted-foreground">
              {terminalPreview === "dashboard_not_found"
                ? dashboard.notFound
                : dashboard.toasts.conflict}
            </p>
          ) : timeGrid && response?.status !== "ok" && response ? (
            <p role="status" className="text-sm text-muted-foreground">
              {copy(
                timeGrid.op.kind === "compareStoredPeriods"
                  ? "timeGridPeriodEvidence"
                  : "timeGridEvidence",
              )}{" "}
              {response.queries[0]?.status === "error"
                ? response.queries[0].code
                : response.transformIssues[0]?.issue.message}
            </p>
          ) : !supported && card.transforms.length ? (
            <p className="text-sm text-muted-foreground">
              {copy("scopedProjectIncomplete")}
            </p>
          ) : null
        }
        footer={
          <EditorActions
            adding={false}
            canApply={canApply}
            onCancel={() => requestClose(false)}
            onApply={submit}
            labels={dashboard.editor}
          />
        }
      />
      <DiscardChangesDialog
        open={confirmClose}
        onOpenChange={setConfirmClose}
        onDiscard={() => onOpenChange(false)}
        copy={copy}
      />
    </>
  );
}
