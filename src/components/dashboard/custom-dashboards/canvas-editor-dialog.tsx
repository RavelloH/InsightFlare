import { useMemo, useState } from "react";
import {
  RiArrowRightLine,
  RiBarChartBoxLine,
  RiLayoutMasonryLine,
} from "@remixicon/react";
import { useQuery } from "@tanstack/react-query";

import { type CanvasCardSelection } from "@/lib/custom-dashboards/client/api";
import {
  type DashboardCardV2,
  type DashboardConfigV2,
  type DashboardQueryV2,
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
import { fetchFunnels } from "@/lib/dashboard/client/data";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";

import { canvasDefaultTitle, canvasSeriesLabels } from "./canvas-card-heading";
import { ChartRail } from "./canvas-chart-rail";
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
import { type RecipeFact } from "./canvas-editor-model";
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
import { type CanvasReadHost } from "./canvas-read-host";
import { CardEditorFrame } from "./card-editor-frame";
import { CardPresetGallery } from "./card-preset-gallery";
import { type SourceCatalog, uniqueSiteNames } from "./source-catalog";

export { changeCanvasPreset, makeCanvasQuery } from "./canvas-editor-model";
export { CANVAS_PREVIEW_DELAY_MS } from "./canvas-editor-preview";

/** The shortest way to a finished card, above the settings it fills in. */
function PresetEntry({
  messages,
  onBrowse,
}: {
  readonly messages: AppMessages;
  readonly onBrowse: () => void;
}) {
  const copy = messages.customDashboards.presets;
  return (
    <button
      type="button"
      onClick={onBrowse}
      className="group flex w-full items-center gap-3 border border-border bg-muted/20 p-3 text-left transition-colors hover:border-primary/50 hover:bg-primary/5 focus-visible:outline-1 focus-visible:outline-ring"
    >
      <span className="flex size-10 shrink-0 items-center justify-center border border-border bg-card text-muted-foreground transition-colors group-hover:border-primary/50 group-hover:text-primary">
        <RiLayoutMasonryLine className="size-5" aria-hidden />
      </span>
      <span className="min-w-0 flex-1 space-y-0.5">
        <span className="block text-sm font-medium">{copy.open}</span>
        <span className="block text-xs text-muted-foreground">
          {copy.openHint}
        </span>
      </span>
      <RiArrowRightLine
        aria-hidden
        className="size-4 shrink-0 text-muted-foreground transition-[color,translate] group-hover:translate-x-0.5 group-hover:text-primary"
      />
    </button>
  );
}

export function CanvasEditorDialog({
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
  const { history, card, setCard, size, setSize, replaceCard, dirty } =
    useCanvasEditorDraft({ initialCard, initialSize, site, initialFact });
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
  const [galleryOpen, setGalleryOpen] = useState(false);
  // The gallery lies over the editor, which must not act on its keys.
  useEditorShortcuts(open && !galleryOpen, {
    submit: checks.submit,
    undo,
    redo,
  });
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
            <PresetEntry
              messages={messages}
              onBrowse={() => setGalleryOpen(true)}
            />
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
      <CardPresetGallery
        open={galleryOpen}
        onOpenChange={setGalleryOpen}
        catalog={catalog}
        selection={selection}
        site={site}
        // The editor's own example is nothing to lose.
        replaces={Boolean(initialCard) || dirty}
        locale={locale}
        messages={messages}
        onUse={(next, nextSize) => {
          actions.clearRemoval();
          setStepsOpen(next.transforms.length > 0);
          replaceCard(next, nextSize);
        }}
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
