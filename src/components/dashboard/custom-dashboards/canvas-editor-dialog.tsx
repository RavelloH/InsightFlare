import { useEffect, useId, useMemo, useRef, useState } from "react";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Button } from "@insightflare/ui/button";
import { Disclosure } from "@insightflare/ui/disclosure";
import { Input } from "@insightflare/ui/input";
import { Label } from "@insightflare/ui/label";
import { RadioGroup, RadioGroupItem } from "@insightflare/ui/radio-group";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "@insightflare/ui/select";
import {
  RiAddLine,
  RiAlertLine,
  RiBarChartBoxLine,
  RiCheckLine,
  RiCloseLine,
  RiErrorWarningLine,
  RiInformationLine,
  RiRefreshLine,
} from "@remixicon/react";
import { useQuery } from "@tanstack/react-query";

import type { ColumnRef, DatasetColumn } from "@/lib/analytics/dataset";
import type { CanvasCardSelection } from "@/lib/custom-dashboards/client/api";
import { canvasCardReadIdentity } from "@/lib/custom-dashboards/contract/canvas-http";
import {
  type DashboardCardV2,
  dashboardCardV2Schema,
  type DashboardConfigV2,
} from "@/lib/custom-dashboards/contract/config-v2";
import type {
  CardSize,
  LayoutColumnCount,
} from "@/lib/custom-dashboards/contract/sizes";
import {
  canvasRoleAccepts,
  compileCanvasVisualization,
  getCanvasPreset,
  P3_PRESETS,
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
import { relabelCanvasDatasets } from "./canvas-column-labels";
import {
  canvasCategoryLabel,
  canvasChartLabel,
  canvasCopy,
  canvasFieldLabel,
  canvasRoleLabel,
  canvasValueLabel,
} from "./canvas-editor-copy";
import {
  diagnoseEditor,
  type DiagnosticRead,
  type Hint,
  type HintAction,
} from "./canvas-editor-diagnostics";
import {
  type EditorIssue,
  EditorIssueList,
  readIssues,
  schemaIssues,
  visualIssues,
} from "./canvas-editor-issues";
import {
  autoBindVisual,
  type BindableField,
  blankCanvasCard,
  changeCanvasPreset,
  isEligible,
  makeCanvasQuery,
  missingRoles,
  NUMERIC_TYPES,
  type PresetVisual,
  queryFact,
  type RecipeFact,
} from "./canvas-editor-model";
import { Growing, Reveal, Row } from "./canvas-editor-motion";
import {
  hasCanvasScaffold,
  scaffoldCanvasCard,
} from "./canvas-editor-scaffold";
import { FieldDisplay } from "./canvas-field-display";
import { projectCanvasPresentation } from "./canvas-legacy-history";
import { CanvasPresetGlyph } from "./canvas-preset-glyph";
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

export { changeCanvasPreset, makeCanvasQuery } from "./canvas-editor-model";

/** How long the preview waits after the last edit before reading again. */
export const CANVAS_PREVIEW_DELAY_MS = 450;

type Copy = (key: Parameters<typeof canvasCopy>[1]) => string;
const encode = (ref: ColumnRef) => `${ref.datasetId}\u0000${ref.fieldId}`;

/**
 * A title from the card's first data, used while the title field is empty
 * and saved with the card, e.g. "Views · Time".
 */
function suggestedTitle(
  card: DashboardCardV2,
  messages: AppMessages,
  locale: Locale,
) {
  const query = card.queries[0];
  if (!query) return "";
  if (query.label) return query.label;
  if (query.kind !== "explore") {
    const labels: Readonly<Record<string, string | undefined>> =
      messages.customDashboards.definitions;
    return labels[query.definitionId] ?? "";
  }
  const definition = query.definition;
  const measures = definition.measures.map((measure) =>
    measure.operation === "metric"
      ? canvasValueLabel(measure.metric, locale)
      : measure.operation === "count"
        ? canvasValueLabel(measure.entity, locale)
        : canvasValueLabel(measure.operation, locale),
  );
  const dimensions = definition.dimensions.map(({ field }) =>
    "field" in field
      ? canvasValueLabel(field.field, locale)
      : canvasValueLabel("property", locale),
  );
  return [measures.join(" / "), ...dimensions]
    .filter(Boolean)
    .join(" · ")
    .slice(0, 120);
}

/** The site a new query starts on: the one the dashboard already uses most. */
function preferredSite(config: DashboardConfigV2, catalog: SourceCatalog) {
  const counts = new Map<string, number>();
  for (const card of config.cards)
    for (const query of card.queries)
      if (query.source.type === "site")
        counts.set(
          query.source.siteId,
          (counts.get(query.source.siteId) ?? 0) + 1,
        );
  const used = [...counts.entries()]
    .filter(([id]) => catalog.sites.some((site) => site.id === id))
    .sort((a, b) => b[1] - a[1])[0]?.[0];
  return used ?? catalog.sites[0]?.id ?? "";
}

function recommendedPresets(
  datasets: readonly NonNullable<
    ReturnType<typeof useCanvasCardData>["data"]
  >["datasets"][number][],
): PresetId[] {
  const found = datasets.flatMap<PresetId>((dataset) => {
    if (dataset.metadata.completeness !== "complete") return [];
    if (dataset.kind === "funnel") return ["funnel"];
    if (dataset.kind === "cohort") return ["retention"];
    const dimensionCount = dataset.columns.filter(
      (column) => column.role === "dimension",
    ).length;
    const candidates = [
      "line",
      "area",
      "time-bar",
      "category-bar",
      "ranking",
      "donut",
      "table",
      "metric",
      "metric-list",
      "scatter",
      "heatmap",
      "geo-map",
    ] as const;
    const hasTime = dataset.columns.some(
      (column) => column.role === "dimension" && column.type === "instant",
    );
    const hasCategory = dataset.columns.some(
      (column) => column.role === "dimension" && column.type !== "instant",
    );
    const timeCharts: readonly string[] = ["line", "area", "time-bar"];
    const categoryCharts: readonly string[] = [
      "category-bar",
      "ranking",
      "donut",
      "geo-map",
    ];
    return candidates.filter((id) => {
      const chart = getCanvasPreset(id);
      if (!chart) return false;
      if (timeCharts.includes(id) && !hasTime) return false;
      if (categoryCharts.includes(id) && !hasCategory) return false;
      if (
        (id === "metric" || id === "metric-list") &&
        dimensionCount > 0 &&
        !dataset.totals
      )
        return false;
      if (
        id === "scatter" &&
        dataset.columns.filter((column) => NUMERIC_TYPES.has(column.type))
          .length < 2
      )
        return false;
      if (id === "heatmap" && dimensionCount < 2) return false;
      if (
        chart.requiresAdditivePartition &&
        (!dataset.totals ||
          !dataset.columns.some((column) => column.additivity === "additive"))
      )
        return false;
      return Object.values(chart.roles).every(
        (role) =>
          dataset.columns.filter((column) => isEligible(role, column)).length >=
          role.min,
      );
    });
  });
  return [...new Set(found)].slice(0, 6);
}

/** The chart list, grouped by category, with recommendations under it. */
function ChartPicker({
  value,
  recommended,
  fields,
  loaded,
  locale,
  copy,
  onChange,
}: {
  readonly value: PresetId | undefined;
  readonly recommended: readonly PresetId[];
  readonly fields: readonly BindableField[];
  /** Whether the fields are those of a finished read. */
  readonly loaded: boolean;
  readonly locale: Locale;
  readonly copy: Copy;
  readonly onChange: (preset: PresetId) => void;
}) {
  const categories = [...new Set(P3_PRESETS.map((preset) => preset.category))];
  return (
    <div className="grid min-w-0 gap-2">
      <Label className="grid min-w-0 gap-1.5">
        <span>{copy("chartType")}</span>
        <Select
          value={value ?? ""}
          onValueChange={(id) => {
            const preset = P3_PRESETS.find((item) => item.id === id);
            if (preset) onChange(preset.id);
          }}
        >
          <SelectTrigger aria-label={copy("chartType")} className="w-full">
            <SelectValue placeholder={copy("chooseChart")} />
          </SelectTrigger>
          <SelectContent>
            {categories.map((category) => (
              <SelectGroup key={category}>
                <SelectLabel>
                  {canvasCategoryLabel(category, locale)}
                </SelectLabel>
                {P3_PRESETS.filter(
                  (preset) => preset.category === category,
                ).map((preset) => {
                  // The chart in use is explained in the preview instead.
                  const lacking =
                    loaded && fields.length && preset.id !== value
                      ? missingRoles(preset, fields)
                      : [];
                  return (
                    <SelectItem key={preset.id} value={preset.id}>
                      <CanvasPresetGlyph preset={preset.id} />
                      {canvasChartLabel(preset.id, locale)}
                      {lacking.length ? (
                        <span className="ml-2 text-xs text-muted-foreground">
                          {formatI18nTemplate(copy("chartNeeds"), {
                            roles: lacking
                              .map((role) => canvasRoleLabel(role, locale))
                              .join(canvasCopy(locale, "listSeparator")),
                          })}
                        </span>
                      ) : null}
                    </SelectItem>
                  );
                })}
              </SelectGroup>
            ))}
          </SelectContent>
        </Select>
      </Label>
      {recommended.length ? (
        <div
          role="group"
          aria-label={copy("recommended")}
          className="flex min-w-0 flex-wrap items-center gap-1.5"
        >
          <span className="text-xs text-muted-foreground">
            {copy("recommended")}
          </span>
          {recommended.map((id) => (
            <Button
              key={id}
              type="button"
              size="xs"
              variant={value === id ? "secondary" : "outline"}
              aria-pressed={value === id}
              onClick={() => onChange(id)}
            >
              <CanvasPresetGlyph preset={id} />
              {canvasChartLabel(id, locale)}
            </Button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/**
 * Which field fills each place of the chart. Fields are filled in on their
 * own as data arrives; each place can be changed or cleared here.
 */
function FieldMapping({
  visual,
  fields,
  loaded,
  datasetLabel,
  locale,
  copy,
  onChange,
  onExample,
}: {
  readonly visual: PresetVisual;
  readonly fields: readonly BindableField[];
  /** False until a read of the current data has finished. */
  readonly loaded: boolean;
  readonly datasetLabel: (datasetId: string) => string;
  readonly locale: Locale;
  readonly copy: Copy;
  readonly onChange: (visual: PresetVisual) => void;
  /** Replaces the data with the chart's example, when it has one. */
  readonly onExample?: () => void;
}) {
  const preset = getCanvasPreset(visual.presetId);
  if (!preset) return null;
  const roles = Object.entries(preset.roles);
  if (!roles.length) return null;
  const manyDatasets = new Set(fields.map((field) => field.datasetId)).size > 1;
  const fieldLabel = (datasetId: string, text: string) =>
    manyDatasets ? `${datasetLabel(datasetId)} · ${text}` : text;
  const missing = loaded ? missingRoles(preset, fields) : [];
  return (
    <FormSection title={copy("mapping")}>
      <Reveal
        id={
          missing.length
            ? "missing"
            : !loaded && !fields.length
              ? "waiting"
              : "ready"
        }
        empty={!missing.length && (loaded || fields.length > 0)}
        pull="-mt-4"
      >
        {!loaded && !fields.length ? (
          <p className="text-xs text-muted-foreground">{copy("dataFirst")}</p>
        ) : null}
        {missing.length ? (
          <div className="grid gap-2 border border-border bg-muted/30 p-3 text-xs">
            <p>
              {formatI18nTemplate(copy("missingRoles"), {
                roles: missing
                  .map((role) => canvasRoleLabel(role, locale))
                  .join(copy("listSeparator")),
              })}
            </p>
            {onExample ? (
              <div>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={onExample}
                >
                  {copy("useExample")}
                </Button>
              </div>
            ) : null}
          </div>
        ) : null}
      </Reveal>
      <Reveal id={visual.presetId}>
        <div className="grid min-w-0 gap-3 sm:grid-cols-2">
          {roles.map(([role, rule]) => {
            const selected = visual.bindings[role] ?? [];
            const roleLabel = canvasRoleLabel(role, locale);
            const eligible = fields
              .filter(({ column }) => canvasRoleAccepts(rule.kind, column))
              .map(({ datasetId, column }) => ({
                id: encode({ datasetId, fieldId: column.id }),
                ref: { datasetId, fieldId: column.id },
                label: fieldLabel(datasetId, canvasFieldLabel(column, locale)),
              }));
            const labelOf = (ref: ColumnRef) =>
              eligible.find((item) => item.id === encode(ref))?.label ??
              fieldLabel(
                ref.datasetId,
                canvasFieldLabel(
                  fields.find(
                    (field) =>
                      field.datasetId === ref.datasetId &&
                      field.column.id === ref.fieldId,
                  )?.column ?? { id: ref.fieldId, label: ref.fieldId },
                  locale,
                ),
              );
            const put = (next: ColumnRef[]) =>
              onChange({
                ...visual,
                bindings: { ...visual.bindings, [role]: next },
              });
            const slots = Math.max(
              selected.length + (selected.length < rule.max ? 1 : 0),
              rule.min,
              1,
            );
            return (
              <fieldset
                key={role}
                className={
                  rule.max > 1
                    ? "grid min-w-0 gap-2 sm:col-span-2"
                    : "grid min-w-0 gap-2"
                }
              >
                <legend className="mb-1.5 text-sm">
                  {roleLabel}
                  {rule.min ? (
                    selected.length < rule.min ? (
                      <span className="text-xs text-destructive">
                        {` · ${copy("required")}`}
                      </span>
                    ) : null
                  ) : (
                    <span className="text-xs text-muted-foreground">
                      {` · ${copy("optional")}`}
                    </span>
                  )}
                </legend>
                <div
                  className={
                    rule.max > 1
                      ? "grid min-w-0 gap-2 sm:grid-cols-2"
                      : "grid min-w-0"
                  }
                >
                  {Array.from({ length: slots }, (_, index) => {
                    const current = selected[index];
                    const others = selected.filter((_, i) => i !== index);
                    const options = eligible.filter(
                      (item) => !others.some((ref) => encode(ref) === item.id),
                    );
                    const shown =
                      current &&
                      !options.some((item) => item.id === encode(current))
                        ? [
                            {
                              id: encode(current),
                              ref: current,
                              label: labelOf(current),
                            },
                            ...options,
                          ]
                        : options;
                    const label =
                      rule.max > 1 ? `${roleLabel} ${index + 1}` : roleLabel;
                    return (
                      <Select
                        key={index}
                        value={current ? encode(current) : "none"}
                        onValueChange={(value) => {
                          const next = [...selected];
                          if (value === "none") next.splice(index, 1);
                          else {
                            const ref = shown.find((item) => item.id === value);
                            if (!ref) return;
                            next[index] = ref.ref;
                          }
                          put(next);
                        }}
                      >
                        <SelectTrigger aria-label={label} className="w-full">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="none">
                            {current
                              ? copy("clearField")
                              : index >= Math.max(rule.min, 1)
                                ? formatI18nTemplate(copy("addRole"), {
                                    role: roleLabel,
                                  })
                                : rule.min
                                  ? copy("chooseField")
                                  : copy("none")}
                          </SelectItem>
                          {shown.map((item) => (
                            <SelectItem key={item.id} value={item.id}>
                              {item.label}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    );
                  })}
                </div>
              </fieldset>
            );
          })}
        </div>
      </Reveal>
    </FormSection>
  );
}

const hintIcons = {
  error: RiErrorWarningLine,
  warning: RiAlertLine,
  info: RiInformationLine,
} as const;
const hintTone = {
  error: "border-destructive",
  warning: "border-warning-border",
  info: "border-border",
} as const;

/**
 * What stands between the form and a good chart, in words: failures, charts
 * the data does not suit, and data that is empty or approximate. Each can
 * offer the one change that fixes it.
 */
function PreviewHints({
  hints,
  label,
  onAction,
}: {
  readonly hints: readonly Hint[];
  readonly label: string;
  readonly onAction: (action: HintAction) => void;
}) {
  return (
    <Reveal
      id={hints.map(({ id }) => id).join("|") || "none"}
      empty={!hints.length}
      pull="-mt-2"
    >
      {hints.length ? (
        <ul aria-label={label} className="grid gap-2">
          {hints.map((hint) => {
            const Icon = hintIcons[hint.tone];
            return (
              <li
                key={hint.id}
                role={hint.tone === "error" ? "alert" : undefined}
                className={`flex min-w-0 gap-2 border-l-2 px-2 py-1 text-xs ${hintTone[hint.tone]}`}
              >
                <Icon
                  aria-hidden
                  className={`mt-0.5 size-3.5 shrink-0 ${hint.tone === "error" ? "text-destructive" : "text-muted-foreground"}`}
                />
                <div className="grid min-w-0 gap-1">
                  <p className="font-medium break-words">{hint.title}</p>
                  {hint.detail ? (
                    <p className="break-words text-muted-foreground">
                      {hint.detail}
                    </p>
                  ) : null}
                  {hint.action ? (
                    <div>
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        onClick={() => hint.action && onAction(hint.action)}
                      >
                        {hint.action.label}
                      </Button>
                    </div>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>
      ) : null}
    </Reveal>
  );
}

function SizeChoice({
  sizes,
  value,
  labels,
  label,
  onChange,
}: {
  readonly sizes: readonly CardSize[];
  readonly value: CardSize;
  readonly labels: Readonly<Record<CardSize, string>>;
  readonly label: string;
  readonly onChange: (size: CardSize) => void;
}) {
  const id = useId();
  return (
    <div className="grid min-w-0 gap-2">
      <span id={id} className="text-sm">
        {label}
      </span>
      <RadioGroup
        aria-labelledby={id}
        value={value}
        onValueChange={(next) => {
          const size = sizes.find((item) => item === next);
          if (size) onChange(size);
        }}
        className="flex flex-wrap gap-x-5 gap-y-2"
      >
        {sizes.map((size) => (
          <Label key={size} className="flex items-center gap-2 font-normal">
            <RadioGroupItem value={size} />
            {labels[size]}
          </Label>
        ))}
      </RadioGroup>
    </div>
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
  const [card, setCard] = useState<DashboardCardV2>(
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
  const visual = card.visualization;
  const family = currentPreset
    ? getCanvasPreset(currentPreset)?.family
    : undefined;

  return (
    <CardEditorFrame
      open={open}
      onOpenChange={onOpenChange}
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
          <FormSection
            title={copy("sources")}
            divided={false}
            action={
              site && card.queries.length < 32 ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={addQuery}
                >
                  <RiAddLine data-icon="inline-start" />
                  {copy("addQuery")}
                </Button>
              ) : null
            }
          >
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
            <Growing
              className="grid gap-4"
              empty={!card.queries.length}
              pull="-mt-4"
            >
              {card.queries.map((query, index) => (
                <Row key={query.id} id={query.id}>
                  <CanvasQueryEditor
                    query={query}
                    index={index}
                    catalog={catalog}
                    messages={messages}
                    locale={locale}
                    removable
                    onChange={(next) => {
                      // Still on the example: switching what it reads gives
                      // the chart's example for that kind of data.
                      const was = queryFact(query);
                      const now = queryFact(next);
                      const swapped =
                        example === JSON.stringify(card.queries) &&
                        now &&
                        now !== was &&
                        currentPreset
                          ? scaffoldCanvasCard(card, currentPreset, {
                              siteId:
                                next.source.type === "site"
                                  ? next.source.siteId
                                  : site,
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
                    }}
                    onRemove={() =>
                      setCard({
                        ...card,
                        queries: card.queries.filter(
                          (item) => item.id !== query.id,
                        ),
                      })
                    }
                  />
                </Row>
              ))}
            </Growing>
          </FormSection>
          <Reveal
            id={card.queries.length ? "calc-on" : "calc-off"}
            empty={!card.queries.length}
            pull="-mt-5"
          >
            {card.queries.length ? (
              <FormSection title={copy("transforms")}>
                <p className="-mt-2 text-xs text-muted-foreground">
                  {copy("transformsHint")}
                </p>
                <CanvasTransformControls
                  card={card}
                  fields={fields}
                  locale={locale}
                  datasetLabel={labelOf}
                  catalog={catalog}
                  onChange={(transforms) => setCard({ ...card, transforms })}
                  onCardChange={setCard}
                />
              </FormSection>
            ) : null}
          </Reveal>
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
              <FormSection title={copy("style")}>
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
          <FormSection title={legacyCopy.editor.sectionBasics}>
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
              empty={!(visual.mode === "preset" && visual.presetId === "text")}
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
          <ChartPicker
            value={currentPreset}
            recommended={recommended}
            fields={fields}
            loaded={loaded}
            locale={locale}
            copy={copy}
            onChange={choosePreset}
          />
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
                <SizeChoice
                  sizes={allowed.includes(size) ? allowed : [...allowed, size]}
                  value={size}
                  labels={legacyCopy.sizes}
                  label={legacyCopy.editor.size}
                  onChange={setSize}
                />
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
          />
        ) : null
      }
      footer={
        <>
          <Button
            type="button"
            variant="outline"
            onClick={() => onOpenChange(false)}
          >
            <RiCloseLine data-icon="inline-start" />
            {legacyCopy.editor.cancel}
          </Button>
          <Button
            type="button"
            disabled={!canApply}
            onClick={() => {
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
              if (!compiled.ok)
                return reject(visualIssues(compiled.issues, locale));
              onSubmit(result.data, size);
            }}
          >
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
  );
}
