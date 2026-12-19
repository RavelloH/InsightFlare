import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@insightflare/ui/alert-dialog";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Button } from "@insightflare/ui/button";
import { Disclosure } from "@insightflare/ui/disclosure";
import { Input } from "@insightflare/ui/input";
import { Label } from "@insightflare/ui/label";
import {
  RiAddLine,
  RiAlertLine,
  RiArrowGoBackLine,
  RiArrowGoForwardLine,
  RiBarChartBoxLine,
  RiCheckLine,
  RiCloseLine,
  RiRefreshLine,
} from "@remixicon/react";
import { useQuery } from "@tanstack/react-query";

import type { DatasetColumn } from "@/lib/analytics/dataset";
import type { CanvasCardSelection } from "@/lib/custom-dashboards/client/api";
import { canvasCardReadIdentity } from "@/lib/custom-dashboards/contract/canvas-http";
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
  putCanvasCard,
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

import { useCanvasCardData } from "./canvas-card";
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
import {
  type Copy,
  FieldMapping,
  PreviewHints,
  SizeChoice,
} from "./canvas-editor-fields";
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
import { Growing, Reveal, Row } from "./canvas-editor-motion";
import {
  preferredSite,
  recommendedPresets,
  suggestedTitle,
} from "./canvas-editor-parts";
import {
  hasCanvasScaffold,
  scaffoldCanvasCard,
} from "./canvas-editor-scaffold";
import { FieldDisplay } from "./canvas-field-display";
import { projectCanvasPresentation } from "./canvas-legacy-history";
import { CanvasQueryEditor } from "./canvas-query-editor";
import type { CanvasReadHost } from "./canvas-read-host";
import { CanvasRender } from "./canvas-render";
import { CanvasTransformControls } from "./canvas-transform-controls";
import {
  CanvasPresetControls,
  CanvasSpecControls,
  makeCanvasSpec,
} from "./canvas-visual-controls";
import {
  CardEditorFrame,
  CardEditorPreview,
  FormSection,
} from "./card-editor-frame";
import type { SourceCatalog } from "./source-catalog";
import { useEditorHistory } from "./use-editor-history";

export { changeCanvasPreset, makeCanvasQuery } from "./canvas-editor-model";

/** How long the preview waits after the last edit before reading again. */
export const CANVAS_PREVIEW_DELAY_MS = 450;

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
  const [preview, setPreview] = useState<{
    config: DashboardConfigV2;
    card: DashboardCardV2;
  } | null>(null);
  // Problems from the last press of Done. They stay up only while the card
  // and size are the ones that were checked; `attempt` refocuses the list.
  const [submitted, setSubmitted] = useState<{
    card: DashboardCardV2;
    size: CardSize;
    issues: readonly EditorIssue[];
    attempt: number;
  } | null>(null);
  // True while the latest edit does not validate; the preview then keeps the
  // last version that did.
  const [previewIssue, setPreviewIssue] = useState(false);
  const previewStarted = useRef(false);
  // The layout is only context for the read; its identity must not restart
  // the pause after every parent render.
  const layout = useRef({ config, columns });
  layout.current = { config, columns };

  const currentPreset =
    card.visualization.mode === "preset"
      ? card.visualization.presetId
      : card.visualization.presetHint;
  const allowed = canvasCardSizes(card);
  const read = useCanvasCardData({
    host,
    card: preview?.card ?? card,
    selection,
    draftConfig: preview?.config,
    enabled: Boolean(preview && open),
    forcePreview: true,
  });
  const changedPreview = Boolean(
    preview &&
    canvasCardReadIdentity(preview.card) !== canvasCardReadIdentity(card),
  );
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

  // The preview follows the form: a short pause after the last edit, then the
  // card reads again. The first preview after opening starts at once.
  useEffect(() => {
    if (!open) {
      previewStarted.current = false;
      return;
    }
    const timer = window.setTimeout(
      () => {
        previewStarted.current = true;
        const result = dashboardCardV2Schema.safeParse(card);
        if (!result.success) return setPreviewIssue(true);
        setPreviewIssue(false);
        setPreview({
          config: putCanvasCard(
            layout.current.config,
            result.data,
            size,
            layout.current.columns,
          ),
          card: result.data,
        });
      },
      previewStarted.current ? CANVAS_PREVIEW_DELAY_MS : 0,
    );
    return () => window.clearTimeout(timer);
  }, [open, card, size]);

  const legacyCard = useMemo(() => projectLegacyCanvasCard(card), [card]);
  const legacy = Boolean(legacyCard);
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
  // Until a changed query reads again, the preview keeps showing the version
  // its data belongs to; style and mapping edits show at once.
  const previewCard = changedPreview && preview ? preview.card : card;
  const previewChart = useMemo(
    () =>
      projectCanvasPresentation(
        previewCard,
        relabelCanvasDatasets(previewCard, read.data?.datasets ?? [], locale),
        relabelCanvasDatasets(
          previewCard,
          read.data?.referenceDatasets ?? [],
          locale,
        ),
        read.data?.legacyTrendDatasets ?? [],
        read.data?.legacyReferenceTrendDatasets ?? [],
        legacy,
      ),
    [previewCard, read.data, legacy, locale],
  );
  const previewPending =
    changedPreview || (read.isFetching && Boolean(read.data));
  const previewStatus = !previewCard.queries.length
    ? "ready"
    : read.isError
      ? "error"
      : !read.data
        ? "loading"
        : read.data.status === "unavailable"
          ? "unavailable"
          : "ready";
  const previewNote = read.data?.queries.some(
    (query) =>
      query.status === "partial" &&
      query.referenceReason === "query_budget_exceeded",
  )
    ? copy("referenceBudgetNote")
    : undefined;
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
    pending: previewPending,
    stale: previewIssue || cardIssue,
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
    const at = path[0] === "visualization" ? path.slice(1) : path;
    const section =
      at[0] === "queries"
        ? at[1] === 0
          ? "data"
          : "pipeline"
        : at[0] === "transforms"
          ? "pipeline"
          : at[0] === "bindings" || at[0] === "layers"
            ? "mapping"
            : at[0] === "options" || at[0] === "overrides"
              ? "style"
              : at[0] === "size"
                ? "size"
                : "basics";
    if (section === "pipeline") setPipelineOpen(true);
    window.requestAnimationFrame(() => {
      const target = document.querySelector<HTMLElement>(
        `[data-editor-section="${section}"]`,
      );
      target?.scrollIntoView?.({ block: "start", behavior: "smooth" });
      target
        ?.querySelector<HTMLElement>(
          "input, textarea, button[role=combobox], [role=radio], button",
        )
        ?.focus({ preventScroll: true });
    });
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
  // Ctrl/Cmd+Enter applies; Ctrl/Cmd+Z and Shift+Z (or Y) undo and redo
  // outside text fields, which keep their own undo.
  const submitRef = useRef(submit);
  submitRef.current = submit;
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey)) return;
      const target = event.target as HTMLElement | null;
      const typing = Boolean(
        target?.closest("input, textarea, [contenteditable=true]"),
      );
      if (event.key === "Enter") {
        event.preventDefault();
        submitRef.current();
      } else if (!typing && event.key.toLowerCase() === "z") {
        event.preventDefault();
        if (event.shiftKey) redo();
        else undo();
      } else if (!typing && event.key.toLowerCase() === "y") {
        event.preventDefault();
        redo();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, undo, redo]);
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
          <div className="flex min-w-0 items-center gap-1">
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              disabled={!history.canUndo}
              aria-label={copy("undo")}
              title={`${copy("undo")} (Ctrl+Z)`}
              onClick={() => {
                setRemoval(null);
                history.undo();
              }}
            >
              <RiArrowGoBackLine />
            </Button>
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              disabled={!history.canRedo}
              aria-label={copy("redo")}
              title={`${copy("redo")} (Ctrl+Shift+Z)`}
              onClick={history.redo}
            >
              <RiArrowGoForwardLine />
            </Button>
            {removal ? (
              <p
                role="status"
                className="ml-2 min-w-0 truncate text-xs text-muted-foreground"
              >
                {removal}
              </p>
            ) : null}
          </div>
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
            <FormSection title={copy("sources")} divided={false} section="data">
              <Reveal
                id={card.queries.length ? "has-data" : "no-data"}
                empty={card.queries.length > 0}
                pull="-mt-4"
              >
                {card.queries.length ? null : (
                  <p className="text-xs text-muted-foreground">
                    {currentPreset === "text"
                      ? copy("textNeedsNoData")
                      : copy("previewNeedsQuery")}
                  </p>
                )}
              </Reveal>
              {card.queries[0] ? renderQuery(card.queries[0], 0) : null}
              {/* Everything past the main query: more queries and the steps
                that combine them. Collapsed until wanted; the title says
                what is inside. */}
              <div data-editor-section="pipeline" className="scroll-mt-4">
                <Disclosure
                  title={
                    <span className="flex min-w-0 flex-wrap items-baseline gap-x-2">
                      <span>{copy("pipeline")}</span>
                      <span className="font-normal text-muted-foreground">
                        {formatI18nTemplate(copy("pipelineSummary"), {
                          queries: card.queries.length,
                          steps: card.transforms.length,
                        })}
                      </span>
                    </span>
                  }
                  open={pipelineOpen}
                  onOpenChange={setPipelineOpen}
                  contentClassName="grid gap-4 text-sm text-foreground"
                >
                  <Growing
                    className="grid gap-4"
                    empty={card.queries.length < 2}
                    pull="-mt-4"
                  >
                    {card.queries.slice(1).map((query, index) => (
                      <Row key={query.id} id={query.id}>
                        {renderQuery(query, index + 1)}
                      </Row>
                    ))}
                  </Growing>
                  {site && card.queries.length < 32 ? (
                    <div>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={addQuery}
                      >
                        <RiAddLine data-icon="inline-start" />
                        {copy("addQuery")}
                      </Button>
                    </div>
                  ) : null}
                  {card.queries.length ? (
                    <div className="grid gap-3">
                      <h4 className="text-sm font-medium">
                        {copy("transforms")}
                      </h4>
                      <p className="-mt-2 text-xs text-muted-foreground">
                        {copy("transformsHint")}
                      </p>
                      <CanvasTransformControls
                        card={card}
                        fields={fields}
                        locale={locale}
                        datasetLabel={labelOf}
                        catalog={catalog}
                        onChange={changeTransforms}
                        onCardChange={setCard}
                      />
                    </div>
                  ) : null}
                </Disclosure>
              </div>
            </FormSection>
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
            <Reveal
              id={
                visual.mode === "preset" && visual.presetId !== "text"
                  ? visual.presetId
                  : "no-style"
              }
              empty={!(visual.mode === "preset" && visual.presetId !== "text")}
              pull="-mt-5"
            >
              {visual.mode === "preset" && visual.presetId !== "text" ? (
                <FormSection title={copy("style")} section="style">
                  <CanvasPresetControls
                    visual={visual}
                    locale={locale}
                    onChange={changeVisual}
                  />
                  <FieldDisplay
                    visual={visual}
                    fields={fields}
                    datasetLabel={labelOf}
                    locale={locale}
                    onChange={changeVisual}
                  />
                </FormSection>
              ) : null}
            </Reveal>
            <Reveal
              id={family === "cartesian" ? "layers-on" : "layers-off"}
              empty={family !== "cartesian"}
              pull="-mt-5"
            >
              {family === "cartesian" ? (
                <Disclosure
                  title={copy("customLayers")}
                  defaultOpen={visual.mode === "spec"}
                  contentClassName="grid gap-3 text-sm text-foreground"
                >
                  {visual.mode === "spec" ? (
                    <>
                      <CanvasSpecControls
                        visual={visual}
                        fields={fields}
                        datasetLabel={labelOf}
                        locale={locale}
                        onChange={changeVisual}
                      />
                      <div>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          onClick={() =>
                            changeVisual(
                              autoBindVisual(
                                changeCanvasPreset(
                                  visual,
                                  visual.presetHint ?? "line",
                                ),
                                fields,
                                "all",
                              ),
                            )
                          }
                        >
                          {copy("backToPreset")}
                        </Button>
                      </div>
                    </>
                  ) : visual.mode === "preset" ? (
                    <>
                      <p className="text-xs text-muted-foreground">
                        {copy("customLayersHint")}
                      </p>
                      <div>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          onClick={() => {
                            const spec = makeCanvasSpec(visual);
                            if (spec) changeVisual(spec);
                          }}
                        >
                          {copy("showType")}
                        </Button>
                      </div>
                    </>
                  ) : null}
                </Disclosure>
              ) : null}
            </Reveal>
            <FormSection
              title={legacyCopy.editor.sectionBasics}
              section="basics"
            >
              <div className="grid gap-3 sm:grid-cols-2">
                <Label className="grid gap-1.5">
                  <span>{legacyCopy.editor.titleLabel}</span>
                  <Input
                    value={card.title}
                    maxLength={120}
                    placeholder={
                      (legacy ? "" : suggestedTitle(card, messages, locale)) ||
                      legacyCopy.editor.titlePlaceholder
                    }
                    onChange={(event) =>
                      setCard({ ...card, title: event.target.value })
                    }
                  />
                </Label>
                <Label className="grid gap-1.5">
                  <span>{copy("descriptionLabel")}</span>
                  <Input
                    value={card.description}
                    maxLength={500}
                    onChange={(event) =>
                      setCard({ ...card, description: event.target.value })
                    }
                  />
                </Label>
              </div>
              <Reveal
                id={
                  visual.mode === "preset" && visual.presetId === "text"
                    ? "text"
                    : "no-text"
                }
                empty={
                  !(visual.mode === "preset" && visual.presetId === "text")
                }
                pull="-mt-4"
              >
                {visual.mode === "preset" && visual.presetId === "text" ? (
                  <Label className="grid gap-1.5">
                    <span>{copy("text")}</span>
                    <textarea
                      className="min-h-28 w-full min-w-0 resize-y border border-input bg-transparent px-2.5 py-2 text-sm placeholder:text-muted-foreground focus-visible:border-ring focus-visible:outline-none dark:bg-input/30"
                      value={visual.options.text ?? ""}
                      onChange={(event) =>
                        changeVisual({
                          ...visual,
                          options: {
                            ...visual.options,
                            text: event.target.value,
                          },
                        })
                      }
                    />
                  </Label>
                ) : null}
              </Reveal>
            </FormSection>
          </>
        }
        preview={
          <>
            <CardEditorPreview
              label={legacyCopy.editor.preview}
              meta={legacyCopy.sizes[size]}
              action={
                previewCard.queries.length ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    disabled={!preview || read.isFetching}
                    onClick={() => void read.refetch()}
                  >
                    <RiRefreshLine data-icon="inline-start" />
                    {copy("refreshData")}
                  </Button>
                ) : null
              }
              size={size}
              dimmed={previewPending}
              notes={
                <>
                  <PreviewHints
                    hints={hints}
                    label={messages.customDashboards.canvas.hints.listLabel}
                    onAction={runHint}
                  />
                  <div data-editor-section="size" className="scroll-mt-4">
                    <SizeChoice
                      sizes={
                        allowed.includes(size) ? allowed : [...allowed, size]
                      }
                      value={size}
                      labels={legacyCopy.sizes}
                      label={legacyCopy.editor.size}
                      onChange={setSize}
                    />
                  </div>
                  <Reveal
                    id={allowed.includes(size) ? "fits" : "no-fit"}
                    empty={allowed.includes(size)}
                    pull="-mt-2"
                  >
                    {!allowed.includes(size) ? (
                      <p className="text-xs text-muted-foreground">
                        {copy("replaceSize")}
                      </p>
                    ) : null}
                  </Reveal>
                  <EditorIssueList
                    issues={dataIssues}
                    locale={locale}
                    showDetail
                    onLocate={locate}
                  />
                </>
              }
            >
              <AutoTransition
                transitionKey={
                  previewChart.visual.mode === "preset"
                    ? previewChart.visual.presetId
                    : "spec"
                }
                initial={false}
                duration={0.16}
                type="fade"
                presenceMode="wait"
                className="h-full"
              >
                <CanvasRender
                  visual={previewChart.visual}
                  datasets={previewChart.datasets}
                  reference={previewChart.reference}
                  title={
                    previewCard.title ||
                    (legacy
                      ? ""
                      : suggestedTitle(previewCard, messages, locale)) ||
                    legacyCanvasDefaultTitle(
                      legacyCard,
                      messages,
                      previewChart.datasets,
                    )
                  }
                  size={size}
                  locale={locale}
                  messages={messages}
                  legacy={legacy}
                  legacySourceLabels={legacySourceLabels}
                  status={previewStatus}
                  note={previewNote}
                />
              </AutoTransition>
            </CardEditorPreview>
          </>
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
      <AlertDialog open={confirmClose} onOpenChange={setConfirmClose}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle icon={RiAlertLine}>
              {copy("discardTitle")}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {copy("discardDescription")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>
              <span>{copy("keepEditing")}</span>
            </AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                setConfirmClose(false);
                onOpenChange(false);
              }}
            >
              <span>{copy("discardChanges")}</span>
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
