import {
  type ComponentProps,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Button } from "@insightflare/ui/button";
import { Input } from "@insightflare/ui/input";
import { Label } from "@insightflare/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@insightflare/ui/select";
import {
  RiAddLine,
  RiBarChartBoxLine,
  RiCheckLine,
  RiCloseLine,
  RiRefreshLine,
} from "@remixicon/react";
import { useQuery } from "@tanstack/react-query";

import { FilterEditor } from "@/components/dashboard/filters/filter-editor";
import { rangeLabel } from "@/components/dashboard/shell/dashboard-header-controls/range";
import { canvasTransformSchema } from "@/lib/analytics/canvas-transforms-schema";
import type { ColumnRef, DatasetColumn } from "@/lib/analytics/dataset";
import type { CanvasCardSelection } from "@/lib/custom-dashboards/client/api";
import { canvasCardReadIdentity } from "@/lib/custom-dashboards/contract/canvas-http";
import { DASHBOARD_RANGE_PRESETS } from "@/lib/custom-dashboards/contract/config";
import {
  type DashboardCardV2,
  dashboardCardV2Schema,
  type DashboardConfigV2,
  type DashboardQueryV2,
  dashboardQueryV2Schema,
} from "@/lib/custom-dashboards/contract/config-v2";
import { DATA_DEFINITIONS } from "@/lib/custom-dashboards/contract/definitions";
import type {
  CardSize,
  LayoutColumnCount,
} from "@/lib/custom-dashboards/contract/sizes";
import {
  compileCanvasVisualization,
  getCanvasPreset,
  P3_PRESETS,
  type PresetId,
  type PresetRole,
  presetVisualizationSchema,
  visualizationV2Schema,
} from "@/lib/custom-dashboards/contract/visualization-v2";
import {
  canvasCardSizes,
  projectLegacyCanvasCard,
  putCanvasCard,
} from "@/lib/custom-dashboards/editor/canvas-draft";
import { newEditorId } from "@/lib/custom-dashboards/editor/draft";
import { fetchFunnels } from "@/lib/dashboard/client/data";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";
import { cn } from "@/lib/utils";

import { useCanvasCardData } from "./canvas-card";
import {
  legacyCanvasDefaultTitle,
  legacyCanvasSourceLabels,
} from "./canvas-card-heading";
import {
  canvasCategoryLabel,
  canvasChartLabel,
  canvasCopy,
  canvasRoleLabel,
  canvasShapeLabel,
} from "./canvas-editor-copy";
import {
  type EditorIssue,
  EditorIssueList,
  jsonIssue,
  readIssues,
  schemaIssues,
  visualIssues,
} from "./canvas-editor-issues";
import { CanvasExploreControls } from "./canvas-explore-controls";
import { CanvasLegacyFormulaControl } from "./canvas-legacy-formula-control";
import { projectCanvasPresentation } from "./canvas-legacy-history";
import { CanvasPresetGlyph } from "./canvas-preset-glyph";
import type { CanvasReadHost } from "./canvas-read-host";
import { CanvasRender } from "./canvas-render";
import { CanvasTransformControls } from "./canvas-transform-controls";
import { boundCanvasField } from "./canvas-view-model";
import {
  CanvasPresetControls,
  CanvasSpecControls,
  makeCanvasSpec,
} from "./canvas-visual-controls";
import { siteGoalsQueryOptions } from "./card-data";
import {
  CardEditorFrame,
  CardEditorPreview,
  CardSizeTiles,
  FormSection,
} from "./card-editor-frame";
import type { SourceCatalog } from "./source-catalog";

function Textarea({ className, ...props }: ComponentProps<"textarea">) {
  return (
    <textarea
      {...props}
      className={cn(
        "w-full min-w-0 border border-input bg-background px-3 py-2 text-sm leading-normal placeholder:text-muted-foreground focus-visible:outline-1 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-50",
        className,
      )}
    />
  );
}

type Mode = "quick" | "standard" | "advanced";
type PresetVisual = Extract<
  DashboardCardV2["visualization"],
  { mode: "preset" }
>;
const newVisual = (id: PresetId): PresetVisual => ({
  mode: "preset",
  presetId: id,
  presetVersion: 1,
  bindings: {},
  options: {},
  overrides: [],
});
const queryContext = {
  filterMode: "inherit",
  filterDsl: "",
  scopePreference: "auto",
} as const;
const numeric = new Set(["number", "integer", "decimal"]);
/** How long the preview waits after the last edit before reading again. */
export const CANVAS_PREVIEW_DELAY_MS = 450;

function blankCard(): DashboardCardV2 {
  return {
    id: newEditorId("c"),
    title: "",
    description: "",
    queries: [],
    transforms: [],
    visualization: newVisual("metric"),
  };
}

export function makeCanvasQuery(
  siteId: string,
  kind: DashboardQueryV2["kind"],
  id: string,
  fact: "visit" | "event" = "visit",
): DashboardQueryV2 {
  const base = { id, source: { type: "site", siteId }, context: queryContext };
  return dashboardQueryV2Schema.parse(
    kind === "fixed"
      ? { ...base, kind, shape: "scalar", definitionId: "traffic.views" }
      : kind === "realtime"
        ? {
            ...base,
            kind,
            shape: "scalar",
            definitionId: "realtime.active-visitors",
          }
        : {
            ...base,
            kind,
            definition:
              fact === "visit"
                ? {
                    source: "visit",
                    grain: "visit",
                    dimensions: [],
                    measures: [
                      { id: "value", operation: "metric", metric: "views" },
                    ],
                  }
                : {
                    source: "event",
                    grain: "event",
                    dimensions: [],
                    measures: [
                      { id: "value", operation: "count", entity: "event" },
                    ],
                  },
          },
  );
}

function quickVisit(
  card: DashboardCardV2,
  siteId: string,
  preset: PresetId,
): DashboardCardV2 {
  const common = {
    id: newEditorId("q"),
    source: { type: "site", siteId },
    context: queryContext,
    kind: "explore",
  };
  const trend = ["line", "area", "time-bar", "step", "combo"].includes(preset);
  const category = ["category-bar", "ranking", "lollipop", "table"].includes(
    preset,
  );
  const single = ["metric", "metric-list"].includes(preset);
  if (!trend && !category && !single) return card;
  const result = dashboardQueryV2Schema.safeParse({
    ...common,
    definition: {
      source: "visit",
      grain: "visit",
      measures: [{ id: "views", operation: "metric", metric: "views" }],
      dimensions: trend
        ? [{ id: "time", field: { kind: "visit", field: "visitedAt" } }]
        : category
          ? [{ id: "path", field: { kind: "visit", field: "pathname" } }]
          : [],
      ...(trend ? { interval: "day" } : {}),
    },
  });
  if (!result.success) return card;
  const datasetId = result.data.id;
  const value = [{ datasetId, fieldId: "views" }];
  const categoryField = [{ datasetId, fieldId: "path" }];
  const bindings: Record<string, ColumnRef[]> = trend
    ? { time: [{ datasetId, fieldId: "time" }], value }
    : preset === "table"
      ? { dimensions: categoryField, measures: value }
      : category
        ? { category: categoryField, value }
        : preset === "metric-list"
          ? { values: value }
          : { value };
  return {
    ...card,
    queries: [result.data],
    visualization: { ...newVisual(preset), bindings },
  };
}

function isEligible(rule: PresetRole, column: DatasetColumn): boolean {
  if (rule.kind === "numeric") return numeric.has(column.type);
  if (rule.kind === "instant") return column.type === "instant";
  if (rule.kind === "interval") return column.type === "interval";
  if (rule.kind === "geo")
    return ["geo", "country", "region", "city", "location"].includes(
      column.semanticType ?? "",
    );
  if (rule.kind === "dimension") return column.role === "dimension";
  return true;
}

export function changeCanvasPreset(
  visual: DashboardCardV2["visualization"],
  presetId: PresetId,
) {
  const next = newVisual(presetId);
  const preset = getCanvasPreset(presetId);
  if (visual.mode !== "preset" || !preset) return next;
  const old = getCanvasPreset(visual.presetId);
  const bindings = Object.fromEntries(
    Object.entries(visual.bindings)
      .filter(([role]) =>
        Boolean(
          preset.roles[role] &&
          old?.roles[role]?.kind === preset.roles[role]?.kind,
        ),
      )
      .map(([role, refs]) => [
        role,
        refs.slice(0, preset.roles[role]?.max ?? 0),
      ]),
  );
  return { ...next, bindings, overrides: visual.overrides };
}

function Option({
  label,
  value,
  options,
  placeholder,
  onChange,
}: {
  readonly label: string;
  readonly value: string;
  readonly options: readonly { id: string; label: string }[];
  readonly placeholder?: string;
  readonly onChange: (value: string) => void;
}) {
  return (
    <Label className="grid min-w-0 gap-1.5">
      <span>{label}</span>
      <Select value={value} onValueChange={onChange}>
        <SelectTrigger aria-label={label}>
          <SelectValue placeholder={placeholder} />
        </SelectTrigger>
        <SelectContent>
          {options.map((item) => (
            <SelectItem key={item.id} value={item.id}>
              {item.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </Label>
  );
}

/**
 * A JSON field styled like the filter editor: one bordered box with the code
 * on top and its apply action in a muted strip under it. Problems are listed
 * in words under the box, and focus returns to the code so they are read out.
 */
function JsonEditor({
  label,
  apply,
  value,
  locale,
  showDetail = true,
}: {
  readonly label: string;
  /** Returns the problems with the input; an empty list means it applied. */
  readonly apply: (input: unknown) => readonly EditorIssue[];
  readonly value: unknown;
  readonly locale: Locale;
  /** Advanced editors show the validator's own words after each problem. */
  readonly showDetail?: boolean;
}) {
  const id = useId();
  const field = useRef<HTMLTextAreaElement>(null);
  const [source, setSource] = useState(() =>
    JSON.stringify(value ?? {}, null, 2),
  );
  const [issues, setIssues] = useState<readonly EditorIssue[]>([]);
  const run = () => {
    let input: unknown;
    try {
      input = JSON.parse(source) as unknown;
    } catch {
      input = undefined;
    }
    const next = input === undefined ? [jsonIssue(locale)] : apply(input);
    setIssues(next);
    if (next.length) field.current?.focus();
  };
  return (
    <div className="grid gap-1.5">
      <Label htmlFor={`${id}-code`}>{label}</Label>
      <div className="min-w-0 border border-border focus-within:border-ring">
        <Textarea
          ref={field}
          id={`${id}-code`}
          spellCheck={false}
          aria-invalid={issues.length ? true : undefined}
          aria-describedby={issues.length ? `${id}-issues` : undefined}
          className="block min-h-28 resize-y border-0 bg-transparent px-3 py-2 font-mono text-xs leading-5 focus-visible:outline-none dark:bg-transparent"
          value={source}
          onChange={(event) => setSource(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
              event.preventDefault();
              run();
            }
          }}
        />
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border bg-muted/20 px-3 py-2">
          <span className="text-xs text-muted-foreground">
            {canvasCopy(locale, "jsonHint")}
          </span>
          <Button type="button" variant="outline" size="xs" onClick={run}>
            {canvasCopy(locale, "apply")}
          </Button>
        </div>
      </div>
      <EditorIssueList
        id={`${id}-issues`}
        issues={issues}
        locale={locale}
        showDetail={showDetail}
      />
    </div>
  );
}

function QueryEditor({
  query,
  index,
  catalog,
  messages,
  mode,
  locale,
  onChange,
  onRemove,
}: {
  readonly query: DashboardQueryV2;
  /** Position in the card, from 0; the form names queries by it. */
  readonly index: number;
  readonly catalog: SourceCatalog;
  readonly messages: AppMessages;
  readonly mode: Mode;
  readonly locale: Locale;
  readonly onChange: (query: DashboardQueryV2) => void;
  readonly onRemove: () => void;
}) {
  const [filterOpen, setFilterOpen] = useState(false);
  const copy = (key: Parameters<typeof canvasCopy>[1]) =>
    canvasCopy(locale, key);
  const siteId = query.source.type === "site" ? query.source.siteId : undefined;
  const sourceOptions =
    query.kind === "explore"
      ? catalog.sites.map((site) => ({
          id: `site:${site.id}`,
          label: site.name,
        }))
      : [
          ...catalog.sites.map((site) => ({
            id: `site:${site.id}`,
            label: site.name,
          })),
          ...catalog.teams.map((team) => ({
            id: `team:${team.id}`,
            label: team.name,
          })),
        ];
  const sourceKey =
    query.source.type === "sites"
      ? "sites:current"
      : query.source.type === "site"
        ? `site:${query.source.siteId}`
        : `team:${query.source.teamId}`;
  const fixedDefinition =
    query.kind === "fixed" ? DATA_DEFINITIONS[query.definitionId] : undefined;
  const params = fixedDefinition?.params ?? [];
  const goals = useQuery(
    siteGoalsQueryOptions(siteId ?? "", params.includes("goal")),
  );
  const funnels = useQuery({
    queryKey: ["custom-dashboard", "editor-funnels", siteId ?? ""],
    queryFn: ({ signal }) => fetchFunnels(siteId ?? "", { signal }),
    enabled: Boolean(siteId) && params.includes("funnel"),
    staleTime: 60_000,
  });
  const editor = messages.customDashboards.editor;
  const definitionLabels: Readonly<Record<string, string | undefined>> =
    messages.customDashboards.definitions;
  const sourceLabelOptions = sourceOptions.some(({ id }) => id === sourceKey)
    ? sourceOptions
    : [{ id: sourceKey, label: catalog.label(query.source) }, ...sourceOptions];
  return (
    <section className="grid gap-3 border border-border p-3">
      <div className="flex min-w-0 items-center justify-between gap-2">
        <div className="flex min-w-0 items-baseline gap-2">
          <span className="shrink-0 text-sm font-medium">
            {formatI18nTemplate(copy("queryLabel"), { index: index + 1 })}
          </span>
          <span className="truncate text-xs text-muted-foreground">
            {catalog.label(query.source)} · {copy(query.kind)}
          </span>
          {mode === "advanced" ? (
            <span className="shrink-0 font-mono text-xs text-muted-foreground">
              {query.id}
            </span>
          ) : null}
        </div>
        <Button
          type="button"
          size="icon-xs"
          variant="ghost"
          aria-label={copy("remove")}
          onClick={onRemove}
        >
          <RiCloseLine />
        </Button>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <Option
          label={copy("scope")}
          value={sourceKey}
          options={sourceLabelOptions}
          onChange={(value) => {
            const safe = sourceOptions.find((item) => item.id === value);
            if (!safe) return;
            const id = value.slice(value.indexOf(":") + 1);
            const source = value.startsWith("team:")
              ? { type: "team", teamId: id }
              : { type: "site", siteId: id };
            const parsed = dashboardQueryV2Schema.safeParse({
              ...query,
              source,
            });
            if (parsed.success) onChange(parsed.data);
          }}
        />
        <Option
          label={copy("filterDsl")}
          value={query.context.filterMode}
          options={[
            { id: "inherit", label: copy("inherit") },
            { id: "independent", label: copy("independent") },
          ]}
          onChange={(value) =>
            onChange({
              ...query,
              context: {
                ...query.context,
                filterMode: value === "independent" ? "independent" : "inherit",
              },
            })
          }
        />
        {query.kind !== "realtime" ? (
          <>
            <Option
              label={copy("queryRange")}
              value={query.context.range?.preset ?? "inherit"}
              options={[
                {
                  id: "inherit",
                  label: messages.customDashboards.editor.dateInherit,
                },
                ...(query.context.range?.preset === "custom"
                  ? [{ id: "custom", label: rangeLabel(messages, "custom") }]
                  : []),
                ...DASHBOARD_RANGE_PRESETS.map((id) => ({
                  id,
                  label: rangeLabel(messages, id),
                })),
              ]}
              onChange={(value) => {
                const preset = DASHBOARD_RANGE_PRESETS.find(
                  (item) => item === value,
                );
                if (preset || value === "inherit")
                  onChange({
                    ...query,
                    context: {
                      ...query.context,
                      range: preset ? { preset } : undefined,
                    },
                  });
              }}
            />
            <Option
              label={copy("comparison")}
              value={query.context.comparison ?? "inherit"}
              options={[
                { id: "inherit", label: copy("comparisonInherit") },
                { id: "off", label: copy("none") },
                {
                  id: "previous",
                  label: messages.dashboardHeader.previousPeriod,
                },
              ]}
              onChange={(value) => {
                if (
                  value === "inherit" ||
                  value === "off" ||
                  value === "previous"
                )
                  onChange({
                    ...query,
                    context: { ...query.context, comparison: value },
                  });
              }}
            />
          </>
        ) : null}
        {query.kind === "fixed" ? (
          <>
            <Option
              label={copy("metric")}
              value={query.definitionId}
              options={Object.values(DATA_DEFINITIONS)
                .filter(
                  (definition) =>
                    !definition.realtime &&
                    definition.category !== "calculated" &&
                    definition.sources.includes(query.source.type),
                )
                .map((definition) => ({
                  id: definition.id,
                  label: definitionLabels[definition.id] ?? definition.id,
                }))}
              onChange={(value) => {
                const definition = DATA_DEFINITIONS[value];
                const shape = definition?.shapes.includes(query.shape)
                  ? query.shape
                  : definition?.shapes[0];
                if (definition && shape)
                  onChange({
                    ...query,
                    definitionId: definition.id,
                    shape,
                    semanticParams: {},
                    sourceParams: {},
                  });
              }}
            />
            <Option
              label={copy("shape")}
              value={query.shape}
              options={(fixedDefinition?.shapes ?? []).map((id) => ({
                id,
                label: canvasShapeLabel(id, locale),
              }))}
              onChange={(next) => {
                const shape = fixedDefinition?.shapes.find(
                  (item) => item === next,
                );
                if (shape) onChange({ ...query, shape });
              }}
            />
            {params.map((param) => {
              if (param !== "goal" && param !== "funnel") return null;
              const key = param === "goal" ? "goalId" : "funnelId";
              const label = param === "goal" ? editor.goal : editor.funnel;
              const current = String(query.sourceParams[key] ?? "");
              const setParam = (value: string) =>
                onChange({
                  ...query,
                  sourceParams: { ...query.sourceParams, [key]: value },
                });
              // Goals and funnels belong to one site; a team source keeps
              // the plain id field.
              if (!siteId)
                return (
                  <Label key={key} className="grid gap-1.5">
                    <span>{label}</span>
                    <Input
                      value={current}
                      onChange={(event) => setParam(event.target.value)}
                    />
                  </Label>
                );
              const items = (
                param === "goal"
                  ? (goals.data?.data.items ?? [])
                  : (funnels.data?.data.items ?? [])
              ).map((item) => ({ id: item.id, label: item.name }));
              return (
                <Option
                  key={key}
                  label={label}
                  value={current}
                  placeholder={
                    param === "goal"
                      ? editor.goalPlaceholder
                      : editor.funnelPlaceholder
                  }
                  options={
                    !current || items.some((item) => item.id === current)
                      ? items
                      : [{ id: current, label: current }, ...items]
                  }
                  onChange={setParam}
                />
              );
            })}
          </>
        ) : null}
        {query.kind === "explore" && siteId ? (
          <Option
            label={copy("exploreSource")}
            value={query.definition.source}
            options={[
              { id: "visit", label: copy("sourceVisit") },
              { id: "event", label: copy("sourceEvent") },
            ]}
            onChange={(source) => {
              const next = makeCanvasQuery(
                siteId,
                "explore",
                query.id,
                source === "event" ? "event" : "visit",
              );
              onChange({ ...next, context: query.context });
            }}
          />
        ) : null}
      </div>
      {query.kind === "explore" ? (
        <CanvasExploreControls
          query={query}
          locale={locale}
          onChange={onChange}
        />
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => setFilterOpen(!filterOpen)}
        >
          {copy("filterDsl")}
        </Button>
        {query.context.filterDsl ? (
          <span className="break-all font-mono text-xs text-muted-foreground">
            {query.context.filterDsl}
          </span>
        ) : null}
      </div>
      {filterOpen ? (
        <FilterEditor
          audience="private-dashboard"
          id={`canvas-filter-${query.id}`}
          initialFilterDsl={query.context.filterDsl}
          messages={messages}
          siteId={siteId}
          onApply={(filterDsl) => {
            onChange({ ...query, context: { ...query.context, filterDsl } });
            setFilterOpen(false);
          }}
          onCancel={() => setFilterOpen(false)}
          applyLabel={copy("apply")}
          cancelLabel={messages.customDashboards.actions.cancel}
        />
      ) : null}
      {query.kind === "explore" || mode === "advanced" ? (
        <JsonEditor
          key={JSON.stringify(query)}
          label={copy("queryJson")}
          value={query}
          locale={locale}
          showDetail={mode === "advanced"}
          apply={(input) => {
            const result = dashboardQueryV2Schema.safeParse(input);
            if (!result.success)
              return schemaIssues(result.error.issues, locale);
            if (result.data.id !== query.id)
              return [{ where: copy("idLabel"), what: copy("idLocked") }];
            onChange(result.data);
            return [];
          }}
        />
      ) : null}
    </section>
  );
}

function Mapping({
  visual,
  fields,
  datasetLabel,
  locale,
  onChange,
}: {
  readonly visual: PresetVisual;
  readonly fields: readonly { datasetId: string; column: DatasetColumn }[];
  /** Names a dataset the way the form names its query. */
  readonly datasetLabel: (datasetId: string) => string;
  readonly locale: Locale;
  readonly onChange: (visual: PresetVisual) => void;
}) {
  const copy = (key: Parameters<typeof canvasCopy>[1]) =>
    canvasCopy(locale, key);
  const preset = getCanvasPreset(visual.presetId);
  const encode = (ref: ColumnRef) =>
    JSON.stringify([ref.datasetId, ref.fieldId]);
  // With one dataset the field name says enough; with more, it says which.
  const manyDatasets = new Set(fields.map((field) => field.datasetId)).size > 1;
  const fieldLabel = (datasetId: string, text: string) =>
    manyDatasets ? `${datasetLabel(datasetId)} · ${text}` : text;
  if (!preset) return null;
  return (
    <FormSection title={copy("mapping")}>
      {!fields.length && Object.keys(preset.roles).length > 0 ? (
        <p className="text-sm text-muted-foreground">{copy("dataFirst")}</p>
      ) : null}
      {Object.entries(preset.roles).map(([role, rule]) => {
        const selected = visual.bindings[role] ?? [];
        const roleLabel = canvasRoleLabel(role, locale);
        const existing = selected.map((ref) => ({
          id: encode(ref),
          label: fieldLabel(
            ref.datasetId,
            fields.find(
              (field) =>
                field.datasetId === ref.datasetId &&
                field.column.id === ref.fieldId,
            )?.column.label ?? ref.fieldId,
          ),
        }));
        const eligible = fields
          .filter(({ column }) => isEligible(rule, column))
          .map(({ datasetId, column }) => ({
            id: encode({ datasetId, fieldId: column.id }),
            label: fieldLabel(
              datasetId,
              `${column.label}${column.unit ? ` (${column.unit})` : ""}`,
            ),
          }));
        const options = [
          ...eligible,
          ...existing.filter(
            (item) => !eligible.some(({ id }) => id === item.id),
          ),
        ];
        const apply = (encoded: string, index: number) => {
          const next = [...selected];
          if (encoded === "none") next.splice(index, 1);
          else {
            const ref = fields.find(
              (candidate) =>
                encode({
                  datasetId: candidate.datasetId,
                  fieldId: candidate.column.id,
                }) === encoded,
            );
            if (
              !ref ||
              next.some((item, ix) => ix !== index && encode(item) === encoded)
            )
              return;
            next[index] = { datasetId: ref.datasetId, fieldId: ref.column.id };
          }
          onChange({
            ...visual,
            bindings: { ...visual.bindings, [role]: next },
          });
        };
        return (
          <fieldset key={role} className="grid gap-2 border border-border p-2">
            <legend className="px-1 text-xs font-medium">
              {roleLabel}
              {rule.min ? (
                <span className="font-normal text-muted-foreground">
                  {` · ${copy("unmapped")}`}
                </span>
              ) : null}
            </legend>
            {selected.map((item, index) => (
              <Option
                key={encode(item)}
                label={rule.max > 1 ? `${roleLabel} ${index + 1}` : roleLabel}
                value={encode(item)}
                options={[{ id: "none", label: copy("none") }, ...options]}
                onChange={(value) => apply(value, index)}
              />
            ))}
            {selected.length < rule.max && eligible.length > 0 ? (
              <Option
                label={formatI18nTemplate(copy("addRole"), {
                  role: roleLabel,
                })}
                value="none"
                options={[
                  { id: "none", label: copy("none") },
                  ...eligible.filter(
                    (item) => !selected.some((ref) => encode(ref) === item.id),
                  ),
                ]}
                onChange={(value) => apply(value, selected.length)}
              />
            ) : null}
          </fieldset>
        );
      })}
    </FormSection>
  );
}

export function CanvasEditorDialog({
  open,
  onOpenChange,
  initialCard,
  initialSize,
  config,
  columns,
  catalog,
  locale,
  messages,
  host,
  selection,
  onSubmit,
  onClassicQuick,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly initialCard?: DashboardCardV2;
  readonly initialSize?: CardSize;
  readonly config: DashboardConfigV2;
  readonly columns: LayoutColumnCount;
  readonly catalog: SourceCatalog;
  readonly locale: Locale;
  readonly messages: AppMessages;
  readonly host: CanvasReadHost;
  readonly selection: CanvasCardSelection;
  readonly onSubmit: (card: DashboardCardV2, size: CardSize) => void;
  readonly onClassicQuick?: () => void;
}) {
  const [mode, setMode] = useState<Mode>(() =>
    initialCard &&
    !initialCard.transforms.some(
      (transform) =>
        transform.kind === "formula" &&
        transform.params.dialect === "legacy-af",
    )
      ? "standard"
      : "quick",
  );
  const [card, setCard] = useState(() => initialCard ?? blankCard());
  const [size, setSize] = useState<CardSize>(
    initialSize ?? canvasCardSizes(card)[0] ?? "cube",
  );
  const [search, setSearch] = useState("");
  const [category, setCategory] = useState("all");
  // A new card starts on the chart list; an existing one shows its chart and
  // opens the list on request.
  const [pickerOpen, setPickerOpen] = useState(!initialCard);
  const [source, setSource] = useState(
    catalog.sites.length === 1 ? (catalog.sites[0]?.id ?? "") : "",
  );
  const [addKind, setAddKind] = useState<DashboardQueryV2["kind"]>("explore");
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
  const copy = (key: Parameters<typeof canvasCopy>[1]) =>
    canvasCopy(locale, key);
  const legacyCopy = messages.customDashboards;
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
  const datasets = read.data?.datasets;
  const fields = useMemo(
    () =>
      (datasets ?? []).flatMap((dataset) =>
        dataset.columns.map((column) => ({ datasetId: dataset.id, column })),
      ),
    [datasets],
  );
  const datasetLabel = (datasetId: string) => {
    const index = card.queries.findIndex((query) => query.id === datasetId);
    return index < 0
      ? datasetId
      : formatI18nTemplate(copy("queryLabel"), { index: index + 1 });
  };
  const choosePreset = (id: PresetId) => {
    setPickerOpen(false);
    const next = {
      ...card,
      visualization: changeCanvasPreset(card.visualization, id),
    };
    if (!canvasCardSizes(next).includes(size))
      setSize(getCanvasPreset(id)?.defaultSize ?? "fat");
    setCard(next);
  };
  const changeVisual = (visualization: DashboardCardV2["visualization"]) =>
    setCard({ ...card, visualization });
  const candidate = () => dashboardCardV2Schema.safeParse(card);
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
  const currentCategory = currentPreset
    ? getCanvasPreset(currentPreset)?.category
    : undefined;
  const categoryOptions = [
    ...new Set(P3_PRESETS.map((preset) => preset.category)),
  ];
  const visiblePresets = P3_PRESETS.filter(
    (preset) =>
      (category === "all" || preset.category === category) &&
      `${canvasChartLabel(preset.id, locale)} ${preset.id}`
        .toLocaleLowerCase(locale)
        .includes(search.trim().toLocaleLowerCase(locale)),
  );
  const changedPreview =
    preview &&
    canvasCardReadIdentity(preview.card) !== canvasCardReadIdentity(card);
  const legacyCard = useMemo(() => projectLegacyCanvasCard(card), [card]);
  const legacy = Boolean(legacyCard);
  const legacySourceLabels = useMemo(
    () =>
      legacyCanvasSourceLabels(card, legacyCard, catalog.label, {
        messages,
        datasets: changedPreview ? undefined : datasets,
      }),
    [card, legacyCard, catalog.label, messages, changedPreview, datasets],
  );
  const recommended = useMemo(
    () =>
      (changedPreview ? [] : (datasets ?? [])).flatMap<PresetId>((dataset) => {
        if (dataset.metadata.completeness !== "complete") return [];
        if (dataset.kind === "funnel") return ["funnel"] as const;
        if (dataset.kind === "cohort") return ["retention"] as const;
        const available = [
          "metric",
          "metric-list",
          "line",
          "area",
          "time-bar",
          "category-bar",
          "ranking",
          "scatter",
          "heatmap",
          "table",
          "donut",
        ] as const;
        return available.filter((id) => {
          const chart = getCanvasPreset(id);
          const dimensionCount = dataset.columns.filter(
            (column) => column.role === "dimension",
          ).length;
          if (
            (id === "metric" || id === "metric-list") &&
            dimensionCount > 0 &&
            !dataset.totals
          )
            return false;
          if (
            id === "scatter" &&
            dataset.columns.filter((column) => numeric.has(column.type))
              .length < 2
          )
            return false;
          if (id === "heatmap" && dimensionCount < 2) return false;
          if (
            !chart ||
            (chart.requiresAdditivePartition &&
              (!dataset.totals ||
                !dataset.columns.some(
                  (column) => column.additivity === "additive",
                )))
          )
            return false;
          return Object.values(chart.roles).every(
            (role) =>
              dataset.columns.filter((column) => isEligible(role, column))
                .length >= role.min,
          );
        });
      }),
    [changedPreview, datasets],
  );
  const canApply = allowed.includes(size);
  // Until a changed query reads again, the preview keeps showing the version
  // its data belongs to; style and mapping edits show at once.
  const previewCard = changedPreview && preview ? preview.card : card;
  const previewChart = useMemo(
    () =>
      projectCanvasPresentation(
        previewCard,
        read.data?.datasets ?? [],
        read.data?.referenceDatasets ?? [],
        read.data?.legacyTrendDatasets ?? [],
        read.data?.legacyReferenceTrendDatasets ?? [],
        legacy,
      ),
    [previewCard, read.data, legacy],
  );
  const previewPending =
    Boolean(changedPreview) || (read.isFetching && Boolean(read.data));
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
  const dataIssues = read.data
    ? readIssues(read.data, datasetLabel, locale)
    : [];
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
  const modeSwitch = (
    <div
      role="group"
      aria-label={copy("mode")}
      className="inline-grid grid-cols-3 border border-border p-0.5"
    >
      {(["quick", "standard", "advanced"] as const).map((item) => (
        <button
          key={item}
          type="button"
          aria-pressed={mode === item}
          onClick={() => setMode(item)}
          className={cn(
            "h-7 px-3 text-xs transition-colors",
            mode === item
              ? "bg-muted font-medium text-foreground"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          {copy(item)}
        </button>
      ))}
    </div>
  );
  return (
    <CardEditorFrame
      open={open}
      onOpenChange={onOpenChange}
      icon={RiBarChartBoxLine}
      title={
        initialCard ? legacyCopy.editor.editTitle : legacyCopy.editor.addTitle
      }
      description={copy("dialogDescription")}
      headerAside={modeSwitch}
      labels={{
        configure: legacyCopy.editor.configure,
        preview: legacyCopy.editor.preview,
      }}
      configure={
        <>
          <FormSection title={legacyCopy.editor.sectionBasics} divided={false}>
            <div className="grid gap-3 sm:grid-cols-2">
              <Label className="grid gap-1.5">
                <span>{legacyCopy.editor.titleLabel}</span>
                <Input
                  value={card.title}
                  maxLength={120}
                  placeholder={legacyCopy.editor.titlePlaceholder}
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
            <CardSizeTiles
              label={legacyCopy.editor.size}
              sizes={allowed}
              value={size}
              sizeLabels={legacyCopy.sizes}
              onChange={setSize}
            />
          </FormSection>
          <AutoResizer initial={false}>
            <AutoTransition transitionKey={mode} type="fade" initial={false}>
              <div className="grid gap-5">
                <FormSection title={copy("presets")}>
                  {currentPreset && !pickerOpen ? (
                    <div className="flex min-w-0 items-center justify-between gap-3 border border-border p-2">
                      <div className="flex min-w-0 items-center gap-2 text-sm">
                        <CanvasPresetGlyph preset={currentPreset} />
                        <span className="truncate font-medium">
                          {canvasChartLabel(currentPreset, locale)}
                        </span>
                        {currentCategory &&
                        canvasCategoryLabel(currentCategory, locale) !==
                          canvasChartLabel(currentPreset, locale) ? (
                          <span className="truncate text-xs text-muted-foreground">
                            {canvasCategoryLabel(currentCategory, locale)}
                          </span>
                        ) : null}
                      </div>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => setPickerOpen(true)}
                      >
                        {copy("changeChart")}
                      </Button>
                    </div>
                  ) : (
                    <div className="grid gap-3">
                      <div className="grid gap-3 sm:grid-cols-[minmax(0,11rem)_minmax(0,1fr)]">
                        <Option
                          label={copy("categories")}
                          value={category}
                          options={[
                            { id: "all", label: copy("all") },
                            ...categoryOptions.map((id) => ({
                              id,
                              label: canvasCategoryLabel(id, locale),
                            })),
                          ]}
                          onChange={setCategory}
                        />
                        <Label className="grid gap-1.5">
                          <span>{copy("search")}</span>
                          <Input
                            type="search"
                            value={search}
                            onChange={(event) => setSearch(event.target.value)}
                          />
                        </Label>
                      </div>
                      <div
                        role="group"
                        aria-label={copy("presets")}
                        className="grid max-h-72 grid-cols-2 gap-1 overflow-y-auto sm:grid-cols-3"
                      >
                        {visiblePresets.map((preset) => (
                          <button
                            type="button"
                            key={preset.id}
                            aria-pressed={currentPreset === preset.id}
                            className={cn(
                              "flex min-w-0 items-center gap-2 border border-border p-2 text-left text-sm hover:bg-muted focus-visible:outline-1 focus-visible:outline-ring",
                              currentPreset === preset.id &&
                                "border-primary bg-primary/5",
                            )}
                            onClick={() => choosePreset(preset.id)}
                          >
                            <CanvasPresetGlyph preset={preset.id} />
                            <span className="min-w-0 truncate">
                              {canvasChartLabel(preset.id, locale)}
                            </span>
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                  {recommended.length ? (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-xs text-muted-foreground">
                        {copy("recommended")}
                      </span>
                      {[...new Set(recommended)].slice(0, 8).map((id) => (
                        <Button
                          key={id}
                          type="button"
                          variant="outline"
                          size="sm"
                          aria-pressed={currentPreset === id}
                          onClick={() => choosePreset(id)}
                        >
                          <CanvasPresetGlyph preset={id} />
                          {canvasChartLabel(id, locale)}
                        </Button>
                      ))}
                    </div>
                  ) : null}
                  {initialCard &&
                  currentPreset !==
                    (initialCard.visualization.mode === "preset"
                      ? initialCard.visualization.presetId
                      : initialCard.visualization.presetHint) ? (
                    <p className="text-xs text-muted-foreground">
                      {copy("confirmConvert")} {copy("replaceSize")}
                    </p>
                  ) : null}
                </FormSection>
                {card.visualization.mode === "preset" &&
                card.visualization.presetId === "text" ? (
                  <Label className="grid gap-1.5">
                    <span>{copy("text")}</span>
                    <Textarea
                      value={card.visualization.options.text ?? ""}
                      onChange={(event) => {
                        if (card.visualization.mode === "preset")
                          changeVisual({
                            ...card.visualization,
                            options: {
                              ...card.visualization.options,
                              text: event.target.value,
                            },
                          });
                      }}
                    />
                  </Label>
                ) : null}
                {mode === "quick"
                  ? card.transforms.map((transform) =>
                      transform.kind === "formula" &&
                      transform.params.dialect === "legacy-af" ? (
                        <CanvasLegacyFormulaControl
                          key={transform.id}
                          card={card}
                          transform={transform}
                          catalog={catalog}
                          messages={messages}
                          onChange={setCard}
                        />
                      ) : null,
                    )
                  : null}
                {mode === "quick" ? (
                  <div className="grid gap-2 sm:grid-cols-[1fr_auto] sm:items-end">
                    <Option
                      label={copy("chooseSite")}
                      value={source || "none"}
                      options={[
                        { id: "none", label: copy("none") },
                        ...catalog.sites.map((site) => ({
                          id: site.id,
                          label: site.name,
                        })),
                      ]}
                      onChange={(id) => setSource(id === "none" ? "" : id)}
                    />
                    <Button
                      type="button"
                      variant="outline"
                      disabled={
                        !source ||
                        Boolean(card.queries.length) ||
                        !currentPreset ||
                        ![
                          "metric",
                          "metric-list",
                          "line",
                          "area",
                          "time-bar",
                          "step",
                          "combo",
                          "category-bar",
                          "ranking",
                          "lollipop",
                          "table",
                        ].includes(currentPreset)
                      }
                      onClick={() => {
                        if (currentPreset && source)
                          setCard(quickVisit(card, source, currentPreset));
                      }}
                    >
                      {copy("basicTemplate")}
                    </Button>
                  </div>
                ) : (
                  <>
                    <FormSection title={copy("sources")}>
                      {card.queries.map((query, index) => (
                        <QueryEditor
                          key={query.id}
                          query={query}
                          index={index}
                          mode={mode}
                          catalog={catalog}
                          messages={messages}
                          locale={locale}
                          onChange={(next) =>
                            setCard({
                              ...card,
                              queries: card.queries.map((item) =>
                                item.id === next.id ? next : item,
                              ),
                            })
                          }
                          onRemove={() =>
                            setCard({
                              ...card,
                              queries: card.queries.filter(
                                (item) => item.id !== query.id,
                              ),
                            })
                          }
                        />
                      ))}
                      <div className="flex flex-wrap items-end gap-2">
                        <Option
                          label={copy("chooseSite")}
                          value={source || "none"}
                          options={[
                            { id: "none", label: copy("none") },
                            ...catalog.sites.map((site) => ({
                              id: site.id,
                              label: site.name,
                            })),
                          ]}
                          onChange={(id) => setSource(id === "none" ? "" : id)}
                        />
                        <Option
                          label={copy("queryKind")}
                          value={addKind}
                          options={(
                            ["fixed", "explore", "realtime"] as const
                          ).map((id) => ({ id, label: copy(id) }))}
                          onChange={(kind) => {
                            if (
                              kind === "fixed" ||
                              kind === "explore" ||
                              kind === "realtime"
                            )
                              setAddKind(kind);
                          }}
                        />
                        <Button
                          type="button"
                          variant="outline"
                          disabled={!source || card.queries.length >= 32}
                          onClick={() =>
                            setCard({
                              ...card,
                              queries: [
                                ...card.queries,
                                makeCanvasQuery(
                                  source,
                                  addKind,
                                  newEditorId("q"),
                                ),
                              ],
                            })
                          }
                        >
                          <RiAddLine />
                          {copy("add")}
                        </Button>
                      </div>
                    </FormSection>
                    <FormSection title={copy("transforms")}>
                      {mode === "standard" ? (
                        <CanvasTransformControls
                          card={card}
                          fields={fields}
                          locale={locale}
                          onChange={(transforms) =>
                            setCard({ ...card, transforms })
                          }
                        />
                      ) : null}
                      {mode === "advanced"
                        ? card.transforms.map((transform) => (
                            <div
                              key={transform.id}
                              className="grid gap-2 border border-border p-2"
                            >
                              <JsonEditor
                                key={JSON.stringify(transform)}
                                value={transform}
                                locale={locale}
                                label={`${copy("transformJson")} · ${transform.id}`}
                                apply={(input) => {
                                  const parsed =
                                    canvasTransformSchema.safeParse(input);
                                  if (!parsed.success)
                                    return schemaIssues(
                                      parsed.error.issues,
                                      locale,
                                    );
                                  if (parsed.data.id !== transform.id)
                                    return [
                                      {
                                        where: copy("idLabel"),
                                        what: copy("idLocked"),
                                      },
                                    ];
                                  setCard({
                                    ...card,
                                    transforms: card.transforms.map((item) =>
                                      item.id === transform.id
                                        ? parsed.data
                                        : item,
                                    ),
                                  });
                                  return [];
                                }}
                              />
                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                onClick={() =>
                                  setCard({
                                    ...card,
                                    transforms: card.transforms.filter(
                                      (item) => item.id !== transform.id,
                                    ),
                                  })
                                }
                              >
                                {copy("remove")}
                              </Button>
                            </div>
                          ))
                        : null}
                      {mode === "advanced" && card.transforms.length < 16 ? (
                        <JsonEditor
                          value={{
                            id: "derived",
                            kind: "project",
                            inputs: [card.queries[0]?.id ?? "query"],
                            params: { fields: [{ fieldId: "value" }] },
                          }}
                          label={`${copy("add")}: ${copy("transformJson")}`}
                          locale={locale}
                          apply={(input) => {
                            const parsed =
                              canvasTransformSchema.safeParse(input);
                            if (!parsed.success)
                              return schemaIssues(parsed.error.issues, locale);
                            if (
                              card.transforms.some(
                                (item) => item.id === parsed.data.id,
                              ) ||
                              card.queries.some(
                                (item) => item.id === parsed.data.id,
                              )
                            )
                              return [
                                {
                                  where: copy("idLabel"),
                                  what: copy("idTaken"),
                                },
                              ];
                            setCard({
                              ...card,
                              transforms: [...card.transforms, parsed.data],
                            });
                            return [];
                          }}
                        />
                      ) : null}
                    </FormSection>
                    {card.visualization.mode === "preset" ? (
                      <Mapping
                        visual={card.visualization}
                        fields={changedPreview ? [] : fields}
                        datasetLabel={datasetLabel}
                        locale={locale}
                        onChange={changeVisual}
                      />
                    ) : null}
                    {card.visualization.mode === "preset" &&
                    card.visualization.presetId !== "text" ? (
                      <FormSection title={copy("style")}>
                        <CanvasPresetControls
                          visual={card.visualization}
                          locale={locale}
                          onChange={changeVisual}
                        />
                        {mode === "advanced" ? (
                          <JsonEditor
                            key={JSON.stringify(card.visualization.options)}
                            value={card.visualization.options}
                            label={copy("appearance")}
                            locale={locale}
                            apply={(input) => {
                              if (card.visualization.mode !== "preset")
                                return [{ what: copy("invalid") }];
                              const parsed =
                                presetVisualizationSchema.safeParse({
                                  ...card.visualization,
                                  options: input,
                                });
                              if (!parsed.success)
                                return schemaIssues(
                                  parsed.error.issues,
                                  locale,
                                );
                              changeVisual(parsed.data);
                              return [];
                            }}
                          />
                        ) : null}
                      </FormSection>
                    ) : null}
                  </>
                )}
                {mode === "advanced" ? (
                  <FormSection title={copy("advancedSection")}>
                    {card.visualization.mode === "spec" ? (
                      <CanvasSpecControls
                        visual={card.visualization}
                        fields={changedPreview ? [] : fields}
                        locale={locale}
                        onChange={changeVisual}
                      />
                    ) : getCanvasPreset(card.visualization.presetId)?.family ===
                      "cartesian" ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={() => {
                          if (card.visualization.mode !== "preset") return;
                          const spec = makeCanvasSpec(card.visualization);
                          if (spec) changeVisual(spec);
                        }}
                      >
                        {copy("showType")}
                      </Button>
                    ) : null}
                    <JsonEditor
                      key={JSON.stringify(card.visualization)}
                      value={card.visualization}
                      label={copy("specJson")}
                      locale={locale}
                      apply={(input) => {
                        const parsed = visualizationV2Schema.safeParse(input);
                        if (!parsed.success)
                          return schemaIssues(parsed.error.issues, locale, [
                            "visualization",
                          ]);
                        changeVisual(parsed.data);
                        return [];
                      }}
                    />
                  </FormSection>
                ) : null}
              </div>
            </AutoTransition>
          </AutoResizer>
        </>
      }
      preview={
        <CardEditorPreview
          label={legacyCopy.editor.preview}
          meta={
            currentPreset
              ? `${canvasChartLabel(currentPreset, locale)} · ${legacyCopy.sizes[size]}`
              : legacyCopy.sizes[size]
          }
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
              {previewIssue ? (
                <p className="text-xs text-muted-foreground">
                  {copy("previewStale")}
                </p>
              ) : null}
              {!previewCard.queries.length && currentPreset !== "text" ? (
                <p className="text-xs text-muted-foreground">
                  {copy("previewNeedsQuery")}
                </p>
              ) : null}
              {read.isError ? (
                <p role="alert" className="text-xs text-destructive">
                  {copy("dataUnavailable")}
                </p>
              ) : null}
              <EditorIssueList
                issues={dataIssues}
                locale={locale}
                showDetail={mode === "advanced"}
              />
            </>
          }
        >
          <CanvasRender
            visual={previewChart.visual}
            datasets={previewChart.datasets}
            reference={previewChart.reference}
            title={
              previewCard.title ||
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
        </CardEditorPreview>
      }
      notice={
        submitIssues.length ? (
          <EditorIssueList
            key={submitted?.attempt}
            autoFocus
            issues={submitIssues}
            locale={locale}
            showDetail={mode === "advanced"}
          />
        ) : null
      }
      footerStart={
        onClassicQuick && mode === "quick" && !card.queries.length ? (
          <Button type="button" variant="ghost" onClick={onClassicQuick}>
            {copy("quickLegacy")}
          </Button>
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
              const result = candidate();
              if (!result.success)
                return reject(schemaIssues(result.error.issues, locale));
              const compiled = compileCanvasVisualization(
                result.data.visualization,
                size,
                !changedPreview &&
                  datasets?.length &&
                  result.data.visualization.mode === "spec"
                  ? (ref) => {
                      const field = boundCanvasField(datasets, ref);
                      return (
                        field && {
                          ...field.column,
                          grain: field.dataset.metadata.grain,
                          timeZone: field.dataset.metadata.window?.timeZone,
                        }
                      );
                    }
                  : undefined,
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
