import { useMemo, useState } from "react";
import { RiBarChartBoxLine } from "@remixicon/react";
import { useQuery } from "@tanstack/react-query";

import type { CanvasCardSelection } from "@/lib/custom-dashboards/client/api";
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
import {
  canvasCardSizes,
  projectLegacyCanvasCard,
} from "@/lib/custom-dashboards/editor/canvas-draft";
import { fetchFunnels } from "@/lib/dashboard/client/data";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";

import {
  legacyCanvasDefaultTitle,
  legacyCanvasSourceLabels,
} from "./canvas-card-heading";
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
  StyleSections,
} from "./canvas-editor-sections";
import {
  canvasDatasetLabeler,
  useCanvasEditorActions,
  useCanvasEditorDraft,
  useCanvasEditorSchema,
} from "./canvas-editor-state";
import { CanvasQueryEditor } from "./canvas-query-editor";
import type { CanvasReadHost } from "./canvas-read-host";
import { CardEditorFrame } from "./card-editor-frame";
import type { SourceCatalog } from "./source-catalog";

export { changeCanvasPreset, makeCanvasQuery } from "./canvas-editor-model";
export { CANVAS_PREVIEW_DELAY_MS } from "./canvas-editor-preview";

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
  const legacyCopy = messages.customDashboards;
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
  const legacyCard = useMemo(() => projectLegacyCanvasCard(card), [card]);
  const legacy = Boolean(legacyCard);
  const shown = useCanvasEditorPreview({
    open,
    card,
    size,
    config,
    columns,
    host,
    selection,
    locale,
    legacy,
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
  const legacySourceLabels = useMemo(
    () =>
      legacyCanvasSourceLabels(card, legacyCard, catalog.label, {
        messages,
        datasets,
      }),
    [card, legacyCard, catalog.label, messages, datasets],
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
    legacy,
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
  // The pipeline opens on its own for cards that use it, and for a problem
  // located inside it.
  const [pipelineOpen, setPipelineOpen] = useState(
    () => card.queries.length > 1 || card.transforms.length > 0,
  );
  /** Brings the control a problem is about into view and focus. */
  const locate = (path: readonly PropertyKey[]) => {
    const section = editorSectionOf(path);
    if (section === "pipeline") setPipelineOpen(true);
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
          initialCard ? legacyCopy.editor.editTitle : legacyCopy.editor.addTitle
        }
        description={copy("dialogDescription")}
        labels={{
          configure: legacyCopy.editor.configure,
          preview: legacyCopy.editor.preview,
        }}
        configure={
          <>
            <DataSection
              card={card}
              presetId={currentPreset}
              canAddQuery={Boolean(site)}
              pipelineOpen={pipelineOpen}
              onPipelineOpenChange={setPipelineOpen}
              renderQuery={renderQuery}
              onAddQuery={actions.addQuery}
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
            <StyleSections
              visual={visual}
              family={family}
              fields={fields}
              locale={locale}
              datasetLabel={labelOf}
              onChange={changeVisual}
              copy={copy}
            />
            <BasicsSection
              card={card}
              titlePlaceholder={
                (legacy ? "" : suggestedTitle(card, messages, locale)) ||
                legacyCopy.editor.titlePlaceholder
              }
              labels={{
                section: legacyCopy.editor.sectionBasics,
                title: legacyCopy.editor.titleLabel,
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
              (legacy ? "" : suggestedTitle(shown.card, messages, locale)) ||
              legacyCanvasDefaultTitle(
                legacyCard,
                messages,
                shown.chart.datasets,
              )
            }
            locale={locale}
            messages={messages}
            legacy={legacy}
            legacySourceLabels={legacySourceLabels}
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
                  labels={legacyCopy.sizes}
                  label={legacyCopy.editor.size}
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
            labels={legacyCopy.editor}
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
