import { useMemo, useState } from "react";
import { Button } from "@insightflare/ui/button";
import {
  RiAddLine,
  RiBarChartBoxLine,
  RiCheckLine,
  RiCloseLine,
} from "@remixicon/react";
import { useQuery } from "@tanstack/react-query";

import type { DatasetColumn } from "@/lib/analytics/dataset";
import type { CanvasCardSelection } from "@/lib/custom-dashboards/client/api";
import {
  type DashboardCardV2,
  dashboardCardV2Schema,
  type DashboardConfigV2,
  type DashboardQueryV2,
} from "@/lib/custom-dashboards/contract/config-v2";
import type {
  CardSize,
  LayoutColumnCount,
} from "@/lib/custom-dashboards/contract/sizes";
import {
  compileCanvasVisualization,
  getCanvasPreset,
  type PresetId,
} from "@/lib/custom-dashboards/contract/visualization-v2";
import {
  canvasCardSizes,
  projectLegacyCanvasCard,
} from "@/lib/custom-dashboards/editor/canvas-draft";
import { newEditorId } from "@/lib/custom-dashboards/editor/draft";
import {
  canvasSchemaKey,
  canvasSchemaResolvers,
  canvasSchemaTables,
  inferCanvasCardSchema,
} from "@/lib/custom-dashboards/query/canvas-card-schema";
import { fetchFunnels } from "@/lib/dashboard/client/data";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";

import {
  legacyCanvasDefaultTitle,
  legacyCanvasSourceLabels,
} from "./canvas-card-heading";
import { ChartRail } from "./canvas-chart-rail";
import { relabelCanvasDatasets } from "./canvas-column-labels";
import {
  canvasChartLabel,
  canvasCopy,
  canvasFieldLabel,
  canvasRoleLabel,
} from "./canvas-editor-copy";
import {
  diagnoseEditor,
  type DiagnosticRead,
  type HintAction,
} from "./canvas-editor-diagnostics";
import { type Copy, FieldMapping, PreviewHints } from "./canvas-editor-fields";
import {
  type EditorIssue,
  EditorIssueList,
  readIssues,
  schemaIssues,
  visualIssues,
} from "./canvas-editor-issues";
import {
  autoBindVisual,
  blankCanvasCard,
  changeCanvasPreset,
  makeCanvasQuery,
  queryFact,
  type RecipeFact,
  removeCanvasDataset,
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
import {
  hasCanvasScaffold,
  scaffoldCanvasCard,
} from "./canvas-editor-scaffold";
import {
  BasicsSection,
  DataSection,
  DiscardChangesDialog,
  EditorHistoryBar,
  editorSectionOf,
  focusEditorSection,
  StyleSections,
  useEditorShortcuts,
} from "./canvas-editor-sections";
import { CanvasQueryEditor } from "./canvas-query-editor";
import type { CanvasReadHost } from "./canvas-read-host";
import { CardEditorFrame } from "./card-editor-frame";
import type { SourceCatalog } from "./source-catalog";
import { useEditorHistory } from "./use-editor-history";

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
  // A new card starts with a working example on the dashboard's site, so the
  // preview shows a real chart from the first frame.
  // Every edit is undoable within this editing session.
  const history = useEditorHistory<DashboardCardV2>(
    () =>
      initialCard ??
      (site
        ? scaffoldCanvasCard(blankCanvasCard(), "line", {
            siteId: site,
            fact: initialFact,
          })
        : null) ??
      blankCanvasCard(),
  );
  const card = history.value;
  const { undo, redo } = history;
  const setCard = history.set;
  // What the session started from, to ask before discarding changes.
  const [opened] = useState(() => JSON.stringify(card));
  // The queries of the example the editor filled in, while the user has not
  // changed them: picking another chart then brings that chart's example.
  const [example, setExample] = useState<string | null>(() =>
    initialCard ? null : JSON.stringify(card.queries),
  );
  const [size, setSize] = useState<CardSize>(() => {
    const sizes = canvasCardSizes(card);
    const preferred =
      initialSize ??
      (card.visualization.mode === "preset"
        ? getCanvasPreset(card.visualization.presetId)?.defaultSize
        : undefined);
    return preferred && sizes.includes(preferred)
      ? preferred
      : (sizes[0] ?? "cube");
  });
  const [openedSize] = useState(size);
  // Problems from the last press of Done. They stay up only while the card
  // and size are the ones that were checked; `attempt` refocuses the list.
  const [submitted, setSubmitted] = useState<{
    card: DashboardCardV2;
    size: CardSize;
    issues: readonly EditorIssue[];
    attempt: number;
  } | null>(null);

  const currentPreset =
    card.visualization.mode === "preset"
      ? card.visualization.presetId
      : card.visualization.presetHint;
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
  const changedPreview = shown.changed;
  // Fields come from the card's static schema (the same column builders the
  // read uses), so they are known before any read and follow every edit at
  // once; a pivot's data-named columns join when its read arrives.
  const schema = useMemo(
    () => inferCanvasCardSchema(card),
    // Only the data definition decides the schema.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [card.queries, card.transforms, card.legacy],
  );
  const schemaKey = useMemo(() => canvasSchemaKey(schema), [schema]);
  // Columns are named in words, from the form's own settings and the query.
  const datasets = useMemo(
    () =>
      relabelCanvasDatasets(
        card,
        canvasSchemaTables(
          schema,
          changedPreview ? [] : (read.data?.datasets ?? []),
        ),
        locale,
      ),
    [schema, changedPreview, read.data, card, locale],
  );
  const fields = useMemo<{ datasetId: string; column: DatasetColumn }[]>(
    () =>
      (datasets ?? []).flatMap((dataset) =>
        dataset.columns.map((column) => ({
          datasetId: dataset.id,
          column: { ...column, label: canvasFieldLabel(column, locale) },
        })),
      ),
    [datasets, locale],
  );
  const loaded = Boolean(read.data) && !changedPreview && !read.isFetching;

  // When an edit changes what the data provides, the chart's required places
  // that are still empty are filled and fields the data no longer has are
  // dropped. Opening a card or reading its data never rebinds anything, so a
  // card saved without edits stays exactly as it was.
  const [boundSchema, setBoundSchema] = useState(schemaKey);
  if (boundSchema !== schemaKey) {
    setBoundSchema(schemaKey);
    if (card.visualization.mode === "preset") {
      const next = autoBindVisual(
        card.visualization,
        fields,
        "required",
        [...schema.values()]
          .filter((item) => item.status === "known")
          .map((item) => item.id),
      );
      if (next !== card.visualization)
        setCard({ ...card, visualization: next });
    }
  }

  const labelOf = (id: string) => {
    const query = card.queries.findIndex((item) => item.id === id);
    if (query >= 0)
      return (
        card.queries[query]?.label ||
        formatI18nTemplate(copy("queryLabel"), { index: query + 1 })
      );
    const step = card.transforms.findIndex((item) => item.id === id);
    return step >= 0
      ? formatI18nTemplate(copy("stepLabel"), { index: step + 1 })
      : id;
  };
  // The example follows what the first query reads, once the user has
  // switched between visits and events.
  const currentFact =
    (card.queries[0] ? queryFact(card.queries[0]) : undefined) ?? initialFact;
  const choosePreset = (id: PresetId) => {
    let next: DashboardCardV2 = {
      ...card,
      visualization: autoBindVisual(
        changeCanvasPreset(card.visualization, id),
        fields,
        "all",
      ),
    };
    // With no data yet, or only the example, the chart brings its own.
    const untouched =
      !card.queries.length || example === JSON.stringify(card.queries);
    const withExample =
      untouched && site
        ? scaffoldCanvasCard(next, id, {
            siteId: site,
            fact: currentFact,
            funnelId,
          })
        : null;
    if (withExample) next = withExample;
    if (withExample) setExample(JSON.stringify(withExample.queries));
    const sizes = canvasCardSizes(next);
    if (!sizes.includes(size)) {
      const preferred = getCanvasPreset(id)?.defaultSize;
      setSize(
        preferred && sizes.includes(preferred)
          ? preferred
          : (sizes[0] ?? "fat"),
      );
    }
    setCard(next);
  };
  const applyExample = () => {
    if (!currentPreset || !site) return;
    const next = scaffoldCanvasCard(card, currentPreset, {
      siteId: site,
      fact: currentFact,
      funnelId,
    });
    if (!next) return;
    setExample(JSON.stringify(next.queries));
    setCard(next);
  };
  const changeVisual = (visualization: DashboardCardV2["visualization"]) =>
    setCard({ ...card, visualization });
  const addQuery = () => {
    if (!site) return;
    setCard({
      ...card,
      queries: [
        ...card.queries,
        makeCanvasQuery(site, "explore", newEditorId("q")),
      ],
    });
  };

  const legacySourceLabels = useMemo(
    () =>
      legacyCanvasSourceLabels(card, legacyCard, catalog.label, {
        messages,
        datasets,
      }),
    [card, legacyCard, catalog.label, messages, datasets],
  );
  const recommended = useMemo(
    () => recommendedPresets(datasets ?? []),
    [datasets],
  );
  const canApply = allowed.includes(size);
  // Failed queries are explained by the hints; only calculations remain here.
  const dataIssues = read.data
    ? readIssues({ ...read.data, queries: [] }, labelOf, locale)
    : [];
  const cardIssue = useMemo(
    () => !dashboardCardV2Schema.safeParse(card).success,
    [card],
  );
  // The same static resolvers the server uses when saving.
  const resolvers = useMemo(() => canvasSchemaResolvers(schema), [schema]);
  const compiledVisual = useMemo(
    () =>
      compileCanvasVisualization(
        card.visualization,
        size,
        resolvers.field,
        resolvers.kind,
      ),
    [card.visualization, size, resolvers],
  );
  const hints = diagnoseEditor({
    card,
    preset: currentPreset ? getCanvasPreset(currentPreset) : undefined,
    read: read.data as DiagnosticRead | undefined,
    readFailed: read.isError,
    pending: shown.pending,
    stale: shown.invalid || cardIssue,
    visual: compiledVisual.ok
      ? []
      : visualIssues(compiledVisual.issues, locale).map((issue, index) => ({
          ...issue,
          code: compiledVisual.issues[index]?.code ?? "",
        })),
    fields,
    size,
    allowedSizes: allowed,
    recommended,
    hasExample: Boolean(
      site &&
      currentPreset &&
      hasCanvasScaffold(currentPreset, { fact: currentFact, funnelId }),
    ),
    copy: messages.customDashboards.canvas.hints,
    labels: {
      chart: (id) => canvasChartLabel(id, locale),
      size: (item) => legacyCopy.sizes[item],
      role: (role) => canvasRoleLabel(role, locale),
      query: labelOf,
      useExample: copy("useExample"),
    },
  });
  const runHint = (action: HintAction) => {
    if (action.kind === "example") applyExample();
    else if (action.kind === "chart") choosePreset(action.preset);
    else setSize(action.size);
  };
  const submitIssues =
    submitted && submitted.card === card && submitted.size === size
      ? submitted.issues
      : [];
  const reject = (issues: readonly EditorIssue[]) =>
    setSubmitted((previous) => ({
      card,
      size,
      issues,
      attempt: (previous?.attempt ?? 0) + 1,
    }));
  const [removal, setRemoval] = useState<string | null>(null);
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
  /** Removes data and what reads it, saying what went with it. */
  const removeData = (ids: readonly string[], base = card) => {
    let next = base;
    let steps = 0;
    let fieldCount = 0;
    for (const id of ids) {
      const result = removeCanvasDataset(next, id);
      next = result.card;
      steps += result.transforms;
      fieldCount += result.bindings;
    }
    setCard(next);
    setRemoval(
      steps || fieldCount
        ? formatI18nTemplate(copy("removedWith"), {
            steps,
            fields: fieldCount,
          })
        : null,
    );
  };
  const changeTransforms = (transforms: DashboardCardV2["transforms"]) => {
    const kept = new Set(transforms.map((item) => item.id));
    const gone = card.transforms
      .filter((item) => !kept.has(item.id))
      .map((item) => item.id);
    if (gone.length) removeData(gone, { ...card, transforms: card.transforms });
    else setCard({ ...card, transforms });
  };
  const changeQuery = (query: DashboardQueryV2, next: DashboardQueryV2) => {
    // Still on the example: switching what it reads gives the chart's
    // example for that kind of data.
    const was = queryFact(query);
    const now = queryFact(next);
    const swapped =
      example === JSON.stringify(card.queries) &&
      now &&
      now !== was &&
      currentPreset
        ? scaffoldCanvasCard(card, currentPreset, {
            siteId: next.source.type === "site" ? next.source.siteId : site,
            fact: now,
          })
        : null;
    if (swapped) {
      setExample(JSON.stringify(swapped.queries));
      setCard(swapped);
    } else
      setCard({
        ...card,
        queries: card.queries.map((item) =>
          item.id === next.id ? next : item,
        ),
      });
  };
  const renderQuery = (query: DashboardQueryV2, index: number) => (
    <CanvasQueryEditor
      query={query}
      index={index}
      catalog={catalog}
      messages={messages}
      locale={locale}
      removable
      onChange={(next) => changeQuery(query, next)}
      onRemove={() => removeData([query.id])}
    />
  );
  const submit = () => {
    const result = dashboardCardV2Schema.safeParse(
      card.title.trim() || legacy
        ? card
        : { ...card, title: suggestedTitle(card, messages, locale) },
    );
    if (!result.success)
      return reject(schemaIssues(result.error.issues, locale));
    // As on the server, a saved card applied without changes is
    // kept as it is, even when its data has since moved on.
    const unchanged =
      initialCard !== undefined &&
      JSON.stringify(result.data) === JSON.stringify(initialCard) &&
      size === initialSize;
    const compiled = unchanged
      ? ({ ok: true } as const)
      : compileCanvasVisualization(
          result.data.visualization,
          size,
          resolvers.field,
          resolvers.kind,
        );
    if (!compiled.ok) return reject(visualIssues(compiled.issues, locale));
    onSubmit(result.data, size);
  };
  const dirty = JSON.stringify(card) !== opened || size !== openedSize;
  const [confirmClose, setConfirmClose] = useState(false);
  /** Closing with unsaved edits asks first. */
  const requestClose = (next: boolean) => {
    if (next) return onOpenChange(true);
    if (dirty) setConfirmClose(true);
    else onOpenChange(false);
  };
  useEditorShortcuts(open, { submit, undo, redo });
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
            onChange={choosePreset}
          />
        }
        footerStart={
          <EditorHistoryBar
            canUndo={history.canUndo}
            canRedo={history.canRedo}
            onUndo={() => {
              setRemoval(null);
              history.undo();
            }}
            onRedo={history.redo}
            status={removal}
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
              onAddQuery={addQuery}
              fields={fields}
              locale={locale}
              catalog={catalog}
              datasetLabel={labelOf}
              onTransformsChange={changeTransforms}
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
                  site &&
                  hasCanvasScaffold(visual.presetId, {
                    fact: currentFact,
                    funnelId,
                  })
                    ? applyExample
                    : undefined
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
                  hints={hints}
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
                  issues={dataIssues}
                  locale={locale}
                  showDetail
                  onLocate={locate}
                />
              </>
            }
          />
        }
        notice={
          submitIssues.length ? (
            <EditorIssueList
              key={submitted?.attempt}
              autoFocus
              issues={submitIssues}
              locale={locale}
              showDetail
              onLocate={locate}
            />
          ) : null
        }
        footer={
          <>
            <Button
              type="button"
              variant="outline"
              onClick={() => requestClose(false)}
            >
              <RiCloseLine data-icon="inline-start" />
              {legacyCopy.editor.cancel}
            </Button>
            <Button type="button" disabled={!canApply} onClick={submit}>
              {initialCard ? (
                <RiCheckLine data-icon="inline-start" />
              ) : (
                <RiAddLine data-icon="inline-start" />
              )}
              {initialCard ? legacyCopy.editor.apply : legacyCopy.editor.add}
            </Button>
          </>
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
