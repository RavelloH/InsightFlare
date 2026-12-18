import { type ReactNode, useId, useMemo, useState } from "react";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Button } from "@insightflare/ui/button";
import { Checkbox } from "@insightflare/ui/checkbox";
import { Field, FieldLabel } from "@insightflare/ui/field";
import { Input } from "@insightflare/ui/input";
import {
  ResponsiveDialog,
  ResponsiveDialogBody,
  ResponsiveDialogContent,
  ResponsiveDialogDescription,
  ResponsiveDialogFooter,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
} from "@insightflare/ui/responsive-dialog";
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
  RiCheckLine,
  RiCloseLine,
  RiDeleteBinLine,
  RiFilter2Line,
  RiLayoutGridLine,
} from "@remixicon/react";
import { useQuery } from "@tanstack/react-query";

import { FilterEditor } from "@/components/dashboard/filters/filter-editor";
import { rangeLabel } from "@/components/dashboard/shell/dashboard-header-controls/range";
import { useDashboardQuery } from "@/components/dashboard/shell/dashboard-query-provider";
import {
  addCalendarDays,
  zonedParts,
  zonedTimeToUtcMs,
} from "@/lib/analytics/time-zone";
import { CALCULATED_DEFINITION_ID } from "@/lib/custom-dashboards/calc/formula";
import type {
  Binding,
  DashboardCard,
  DataShape,
  DataSource,
  VisualizationType,
} from "@/lib/custom-dashboards/contract/config";
import {
  type BindingRange,
  bindingRangeSchema,
  DASHBOARD_RANGE_PRESETS,
  type DashboardRangePreset,
} from "@/lib/custom-dashboards/contract/config";
import {
  dataDefinition,
  definitionsForShape,
} from "@/lib/custom-dashboards/contract/definitions";
import {
  CARD_SIZE_SPANS,
  type CardSize,
} from "@/lib/custom-dashboards/contract/sizes";
import {
  cardIssues,
  VISUALIZATIONS,
} from "@/lib/custom-dashboards/contract/visualizations";
import { newEditorId } from "@/lib/custom-dashboards/editor/draft";
import { dimensionsFor } from "@/lib/custom-dashboards/query/category";
import {
  PERFORMANCE_STATISTICS,
  performanceStatistic,
} from "@/lib/custom-dashboards/query/domains";
import { fetchFunnels } from "@/lib/dashboard/client/data";
import {
  analyticsFilterRegistry,
  filterConditionCount,
  parseFilterDsl,
} from "@/lib/filter-contract";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";
import { cn } from "@/lib/utils";

import type { CalcDraft } from "./calculation-editor";
import {
  calcDraftFromParams,
  calcParamsFromDraft,
  CalculationEditor,
  emptyCalcDraft,
} from "./calculation-editor";
import { siteGoalsQueryOptions } from "./card-data";
import { CardRenderer } from "./card-renderer";
import { CardChromeProvider } from "./card-shell";
import { HoverHint } from "./hover-hint";
import { metricListSlots } from "./metric-list-card";
import type { SourceCatalog } from "./source-catalog";
import { headerIcon, VISUALIZATION_ICONS } from "./visualization-icons";

/** Every visualization the dashboard renders can be created and edited. */
export const EDITABLE_VISUALIZATIONS: readonly VisualizationType[] = [
  "metric",
  "metric-list",
  "time-series",
  "ranking",
  "category-bar",
  "donut",
  "ratio-bar",
  "table",
  "funnel",
  "geo-map",
  "heatmap",
  "retention",
  "radar",
  "text",
];

const SLOT_FOR: Partial<
  Record<VisualizationType, { id: string; shape: DataShape }>
> = {
  metric: { id: "value", shape: "scalar" },
  // Repeatable: each row is its own slot `metric-<n>` (see buildCard).
  "metric-list": { id: "metric", shape: "scalar" },
  "time-series": { id: "series", shape: "time-series" },
  ranking: { id: "items", shape: "category-series" },
  "category-bar": { id: "series", shape: "category-series" },
  donut: { id: "distribution", shape: "category-series" },
  "ratio-bar": { id: "distribution", shape: "category-series" },
  table: { id: "data", shape: "category-series" },
  funnel: { id: "steps", shape: "ordered-steps" },
  "geo-map": { id: "geo", shape: "geo-series" },
  heatmap: { id: "cells", shape: "matrix" },
  retention: { id: "cohorts", shape: "cohort-matrix" },
  radar: { id: "axes", shape: "category-series" },
};

interface BindingDraft {
  readonly id: string;
  /** "site:<id>", "team:<id>" or "" while unset. */
  readonly source: string;
  readonly label: string;
  readonly filterMode: "inherit" | "independent";
  readonly filterDsl: string;
  readonly scopePreference?: Binding["context"]["scopePreference"];
  readonly range?: BindingRange;
  /** metric-list rows choose their own metric. */
  readonly definitionId?: string;
  readonly goalId: string;
  readonly funnelId: string;
}

interface CardDraft {
  readonly id: string;
  readonly type: VisualizationType;
  readonly title: string;
  readonly definitionId: string;
  readonly dimension: string;
  readonly basis: string;
  readonly statistic: string;
  readonly granularity: string;
  readonly calc: CalcDraft;
  readonly bindings: readonly BindingDraft[];
  readonly trend: string;
  readonly style: string;
  readonly text: string;
  readonly size: CardSize;
}

function sourceKey(source: DataSource): string {
  if (source.type === "site") return `site:${source.siteId}`;
  if (source.type === "team") return `team:${source.teamId}`;
  return `sites:${source.siteIds.join(",")}`;
}

/** "sites:" keys list the chosen site ids; fewer than two is incomplete. */
function selectedSiteIds(key: string): string[] {
  return key.startsWith("sites:")
    ? key.slice(6).split(",").filter(Boolean)
    : [];
}

function sourceFromKey(key: string): DataSource | null {
  if (key.startsWith("site:")) return { type: "site", siteId: key.slice(5) };
  if (key.startsWith("team:")) return { type: "team", teamId: key.slice(5) };
  if (key.startsWith("sites:")) {
    const siteIds = selectedSiteIds(key);
    return siteIds.length >= 2 ? { type: "sites", siteIds } : null;
  }
  return null;
}

function emptyBinding(source = ""): BindingDraft {
  return {
    id: newEditorId("b"),
    source,
    label: "",
    filterMode: "inherit",
    filterDsl: "",
    goalId: "",
    funnelId: "",
  };
}

function bindingDraft(binding: Binding, definitionId?: string): BindingDraft {
  const param = (name: string) =>
    typeof binding.sourceParams[name] === "string"
      ? (binding.sourceParams[name] as string)
      : "";
  return {
    id: binding.id,
    source: sourceKey(binding.source),
    label: binding.label ?? "",
    filterMode: binding.context.filterMode,
    filterDsl: binding.context.filterDsl,
    scopePreference: binding.context.scopePreference,
    range: binding.context.range,
    definitionId,
    goalId: param("goalId"),
    funnelId: param("funnelId"),
  };
}

function draftFromCard(
  card: DashboardCard | undefined,
  size: CardSize | undefined,
  defaultSource: string,
): CardDraft {
  const base: CardDraft = {
    id: newEditorId("c"),
    type: "metric",
    title: "",
    definitionId: "traffic.visitors",
    dimension: "page.path",
    basis: "sessions",
    statistic: "p75",
    granularity: "week",
    calc: emptyCalcDraft(),
    bindings: [emptyBinding(defaultSource)],
    trend: "area",
    style: "bar",
    text: "",
    size: VISUALIZATIONS.metric.defaultSize,
  };
  if (!card) return base;
  const options = card.visualization.options;
  const common = {
    ...base,
    id: card.id,
    type: card.visualization.type,
    title: card.title,
    trend: typeof options.trend === "string" ? options.trend : "area",
    style: typeof options.style === "string" ? options.style : "line",
    text: typeof options.text === "string" ? options.text : "",
    size: size ?? VISUALIZATIONS[card.visualization.type].defaultSize,
  };
  if (card.visualization.type === "metric-list")
    return {
      ...common,
      bindings: metricListSlots(card).flatMap(([, row]) =>
        row.bindings[0]
          ? [bindingDraft(row.bindings[0], row.type?.definitionId)]
          : [],
      ),
    };
  const slot = SLOT_FOR[card.visualization.type];
  const value = slot ? card.slots[slot.id] : undefined;
  const params = value?.type?.semanticParams ?? {};
  const text = (name: string, fallback: string) =>
    typeof params[name] === "string" ? (params[name] as string) : fallback;
  return {
    ...common,
    definitionId: value?.type?.definitionId ?? base.definitionId,
    dimension: text("dimension", base.dimension),
    basis: text("basis", base.basis),
    statistic: text("statistic", base.statistic),
    granularity: text("granularity", base.granularity),
    calc:
      value?.type?.definitionId === CALCULATED_DEFINITION_ID
        ? calcDraftFromParams(params)
        : base.calc,
    bindings: (value?.bindings ?? []).map((binding) => bindingDraft(binding)),
  };
}

function filterValid(dsl: string): boolean {
  if (!dsl.trim()) return true;
  try {
    parseFilterDsl(dsl, analyticsFilterRegistry, {
      audience: "private-dashboard",
    });
    return true;
  } catch {
    return false;
  }
}

function toBinding(draft: BindingDraft): Binding | null {
  const source = sourceFromKey(draft.source);
  if (!source) return null;
  const sourceParams: Record<string, string> = {};
  if (draft.goalId) sourceParams.goalId = draft.goalId;
  if (draft.funnelId) sourceParams.funnelId = draft.funnelId;
  return {
    id: draft.id,
    ...(draft.label.trim() ? { label: draft.label.trim() } : {}),
    source,
    sourceParams,
    context: {
      filterMode: draft.filterMode,
      filterDsl: draft.filterDsl,
      scopePreference: draft.scopePreference ?? "auto",
      ...(draft.range ? { range: draft.range } : {}),
    },
  };
}

function semanticParams(draft: CardDraft, shape: DataShape) {
  if (draft.definitionId === CALCULATED_DEFINITION_ID)
    return calcParamsFromDraft(draft.calc);
  const params = dataDefinition(draft.definitionId)?.params ?? [];
  return {
    ...(shape === "category-series" ? { dimension: draft.dimension } : {}),
    ...(params.includes("goal-basis") ? { basis: draft.basis } : {}),
    ...(params.includes("statistic") ? { statistic: draft.statistic } : {}),
    ...(shape === "cohort-matrix" ? { granularity: draft.granularity } : {}),
  };
}

function buildCard(draft: CardDraft): DashboardCard {
  const base = {
    id: draft.id,
    title: draft.title.trim(),
    description: "",
  };
  if (draft.type === "metric-list")
    return {
      ...base,
      visualization: { type: "metric-list", options: {} },
      slots: Object.fromEntries(
        draft.bindings.flatMap((row, index) => {
          const binding = toBinding(row);
          return binding
            ? [
                [
                  `metric-${index + 1}`,
                  {
                    type: {
                      definitionId: row.definitionId ?? draft.definitionId,
                      shape: "scalar" as const,
                      semanticParams: {},
                    },
                    bindings: [binding],
                  },
                ],
              ]
            : [];
        }),
      ),
    };
  const slot = SLOT_FOR[draft.type];
  const bindings = draft.bindings.flatMap((row) => {
    const binding = toBinding(row);
    return binding ? [binding] : [];
  });
  const options: Record<string, unknown> =
    draft.type === "metric"
      ? { trend: draft.trend }
      : draft.type === "time-series"
        ? { style: draft.style }
        : draft.type === "text"
          ? { text: draft.text }
          : {};
  return {
    ...base,
    visualization: { type: draft.type, options },
    slots: slot
      ? {
          [slot.id]: {
            type: bindings.length
              ? {
                  definitionId: draft.definitionId,
                  shape: slot.shape,
                  semanticParams: semanticParams(draft, slot.shape),
                }
              : null,
            bindings,
          },
        }
      : {},
  };
}

function definitionsFor(type: VisualizationType): string[] {
  const shape = SLOT_FOR[type]?.shape;
  return shape
    ? definitionsForShape(shape).map((definition) => definition.id)
    : [];
}

/** Required source-local references are part of completeness. */
function missingReferences(draft: CardDraft): boolean {
  if (draft.type === "text") return false;
  return draft.bindings.some((binding) => {
    // Every binding needs a usable source; never drop one silently.
    if (!sourceFromKey(binding.source)) return true;
    const params =
      dataDefinition(binding.definitionId ?? draft.definitionId)?.params ?? [];
    return (
      (params.includes("goal") && !binding.goalId) ||
      (params.includes("funnel") && !binding.funnelId)
    );
  });
}

const PREVIEW_CELL = 184;
const PREVIEW_GAP = 12;

function OptionSelect({
  label,
  value,
  options,
  onChange,
  placeholder,
}: {
  label: string;
  value: string;
  options: readonly { value: string; label: string }[];
  onChange: (value: string) => void;
  placeholder?: string;
}) {
  const id = useId();
  return (
    <Field className="min-w-0">
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      <Select value={value || undefined} onValueChange={onChange}>
        <SelectTrigger id={id} className="w-full">
          <SelectValue placeholder={placeholder} />
        </SelectTrigger>
        <SelectContent>
          {options.map((option) => (
            <SelectItem key={option.value} value={option.value}>
              {option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </Field>
  );
}

/** A titled form section, as in the notification rule editor. */
function FormSection({
  title,
  divided = true,
  children,
}: {
  readonly title: string;
  readonly divided?: boolean;
  readonly children: ReactNode;
}) {
  return (
    <section className="space-y-4">
      {divided ? <hr className="border-border" /> : null}
      <h3 className="text-sm font-medium">{title}</h3>
      {children}
    </section>
  );
}

/**
 * The binding's own filter, edited in the shared advanced filter editor (as
 * goals and funnel steps are) rather than typed as raw DSL.
 */
function BindingFilter({
  filterDsl,
  invalid,
  siteId,
  messages,
  onChange,
}: {
  readonly filterDsl: string;
  readonly invalid: boolean;
  readonly siteId?: string;
  readonly messages: AppMessages;
  readonly onChange: (filterDsl: string) => void;
}) {
  const editor = messages.customDashboards.editor;
  const { window } = useDashboardQuery();
  const [open, setOpen] = useState(false);
  let count = 0;
  try {
    count = filterDsl.trim()
      ? filterConditionCount(parseFilterDsl(filterDsl, analyticsFilterRegistry))
      : 0;
  } catch {
    // Invalid saved text is flagged below; the editor reports details.
  }
  return (
    <Field className="min-w-0">
      <FieldLabel>{editor.filterDsl}</FieldLabel>
      <div className="flex min-w-0 gap-2">
        <Button
          type="button"
          variant="outline"
          className={cn(
            "min-w-0 flex-1 justify-start text-left text-xs",
            invalid && "border-destructive",
          )}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={() => setOpen(true)}
        >
          <RiFilter2Line data-icon="inline-start" />
          <span className="truncate">
            {filterDsl.trim()
              ? formatI18nTemplate(editor.filterEdit, { count })
              : editor.filterAdd}
          </span>
        </Button>
        {filterDsl.trim() ? (
          <HoverHint content={editor.filterClear}>
            <Button
              type="button"
              variant="outline"
              size="icon"
              aria-label={editor.filterClear}
              onClick={() => onChange("")}
            >
              <RiCloseLine />
            </Button>
          </HoverHint>
        ) : null}
      </div>
      {filterDsl.trim() ? (
        <p
          className="truncate font-mono text-[11px] text-muted-foreground"
          title={filterDsl}
        >
          {filterDsl}
        </p>
      ) : null}
      {invalid ? (
        <p className="text-xs text-destructive">{editor.filterInvalid}</p>
      ) : null}
      <ResponsiveDialog open={open} onOpenChange={setOpen}>
        <ResponsiveDialogContent
          desktopClassName="max-w-xl"
          onPointerDown={(event) => event.stopPropagation()}
        >
          <ResponsiveDialogHeader>
            <ResponsiveDialogTitle icon={RiFilter2Line}>
              {editor.filterDsl}
            </ResponsiveDialogTitle>
          </ResponsiveDialogHeader>
          <ResponsiveDialogBody
            scrollable={false}
            className="px-4 pb-2 md:px-0 md:pb-0"
          >
            <FilterEditor
              className="min-h-0 flex-1"
              audience="private-dashboard"
              initialFilterDsl={filterDsl}
              messages={messages}
              siteId={siteId}
              window={window}
              applyLabel={editor.filterApply}
              cancelLabel={editor.cancel}
              onApply={(next) => {
                onChange(next);
                setOpen(false);
              }}
              onCancel={() => setOpen(false)}
            />
          </ResponsiveDialogBody>
        </ResponsiveDialogContent>
      </ResponsiveDialog>
    </Field>
  );
}

function BindingEditor({
  binding,
  draft,
  catalog,
  messages,
  removable,
  showLabel,
  onChange,
  onRemove,
}: {
  binding: BindingDraft;
  draft: CardDraft;
  catalog: SourceCatalog;
  messages: AppMessages;
  removable: boolean;
  showLabel: boolean;
  onChange: (patch: Partial<BindingDraft>) => void;
  onRemove: () => void;
}) {
  const copy = messages.customDashboards;
  const editor = copy.editor;
  const definitionId = binding.definitionId ?? draft.definitionId;
  const definition = dataDefinition(definitionId);
  const shape = SLOT_FOR[draft.type]?.shape ?? "scalar";
  const teamAllowed = Boolean(definition?.teamShapes?.includes(shape));
  const sitesAllowed = Boolean(definition?.sitesShapes?.includes(shape));
  // The select shows one "multiple sites" entry whatever is ticked.
  const multiValue = binding.source.startsWith("sites:")
    ? binding.source
    : "sites:";
  const siteId = binding.source.startsWith("site:")
    ? binding.source.slice(5)
    : "";
  const params = definition?.params ?? [];
  const goals = useQuery(
    siteGoalsQueryOptions(siteId, params.includes("goal")),
  );
  const funnels = useQuery({
    queryKey: ["custom-dashboard", "editor-funnels", siteId],
    queryFn: ({ signal }) => fetchFunnels(siteId, { signal }),
    enabled: Boolean(siteId) && params.includes("funnel"),
    staleTime: 60_000,
  });
  const invalidFilter = !filterValid(binding.filterDsl);
  const { window } = useDashboardQuery();
  const dateLabel = (timestamp: number) => {
    const parts = zonedParts(timestamp, window.timeZone);
    return [
      String(parts.year).padStart(4, "0"),
      String(parts.month).padStart(2, "0"),
      String(parts.day).padStart(2, "0"),
    ].join("-");
  };
  const dateBound = (value: string, end: boolean) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
    const [year, month, day] = value.split("-").map(Number);
    const parts = { year: year!, month: month!, day: day! };
    return zonedTimeToUtcMs(window.timeZone, {
      ...(end ? addCalendarDays(parts, 1) : parts),
      hour: 0,
      minute: 0,
      second: 0,
      millisecond: 0,
    });
  };
  const selected = sourceFromKey(binding.source);
  return (
    <div className="space-y-2 border border-border p-3">
      <div className="flex items-end gap-2">
        <div className="min-w-0 flex-1 space-y-1.5">
          <FieldLabel>{editor.source}</FieldLabel>
          <Select
            value={binding.source || undefined}
            onValueChange={(source) =>
              // Goals and funnels are site-local: never carry an id across.
              onChange({ source, goalId: "", funnelId: "" })
            }
          >
            <SelectTrigger className="w-full">
              <SelectValue placeholder={editor.sourcePlaceholder} />
            </SelectTrigger>
            <SelectContent>
              {sitesAllowed ? (
                <SelectItem value={multiValue}>
                  {editor.multipleSites}
                </SelectItem>
              ) : null}
              {catalog.teams.map((team) => {
                const sites = catalog.sites.filter(
                  (site) => site.teamId === team.id,
                );
                return (
                  <SelectGroup key={team.id}>
                    {catalog.teams.length > 1 ? (
                      <SelectLabel>{team.name}</SelectLabel>
                    ) : null}
                    {teamAllowed ? (
                      <SelectItem value={`team:${team.id}`}>
                        {catalog.teams.length > 1
                          ? `${team.name} · ${editor.wholeTeam}`
                          : editor.wholeTeam}
                      </SelectItem>
                    ) : null}
                    {sites.map((site) => (
                      <SelectItem key={site.id} value={`site:${site.id}`}>
                        {site.name}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                );
              })}
            </SelectContent>
          </Select>
        </div>
        {removable ? (
          <Button
            type="button"
            variant="outline"
            size="icon"
            aria-label={editor.removeSource}
            onClick={onRemove}
          >
            <RiDeleteBinLine />
          </Button>
        ) : null}
      </div>
      {binding.source.startsWith("sites:") ? (
        <fieldset className="grid max-h-40 gap-1 overflow-y-auto border border-border p-2 sm:grid-cols-2">
          {catalog.sites.map((site) => {
            const chosen = selectedSiteIds(binding.source);
            const checked = chosen.includes(site.id);
            return (
              <label
                key={site.id}
                className="flex min-w-0 cursor-pointer items-center gap-2 text-xs"
              >
                <Checkbox
                  checked={checked}
                  onCheckedChange={(next) =>
                    onChange({
                      source: `sites:${(next
                        ? [...chosen, site.id]
                        : chosen.filter((id) => id !== site.id)
                      ).join(",")}`,
                    })
                  }
                />
                <span className="truncate">{site.name}</span>
              </label>
            );
          })}
        </fieldset>
      ) : null}
      {draft.type === "metric-list" ? (
        <OptionSelect
          label={editor.metric}
          value={definitionId}
          options={definitionsFor("metric")
            // Metric groups keep rows simple: no calculations per row.
            .filter((id) => id !== CALCULATED_DEFINITION_ID)
            .map((id) => ({
              value: id,
              label: (copy.definitions as Record<string, string>)[id] ?? id,
            }))}
          onChange={(value) => onChange({ definitionId: value })}
        />
      ) : null}
      {params.includes("goal") ? (
        <OptionSelect
          label={editor.goal}
          value={binding.goalId}
          placeholder={editor.goalPlaceholder}
          options={(goals.data?.data.items ?? []).map((goal) => ({
            value: goal.id,
            label: goal.name,
          }))}
          onChange={(goalId) => onChange({ goalId })}
        />
      ) : null}
      {params.includes("funnel") ? (
        <OptionSelect
          label={editor.funnel}
          value={binding.funnelId}
          placeholder={editor.funnelPlaceholder}
          options={(funnels.data?.data.items ?? []).map((funnel) => ({
            value: funnel.id,
            label: funnel.name,
          }))}
          onChange={(funnelId) => onChange({ funnelId })}
        />
      ) : null}
      {showLabel ? (
        <div className="space-y-1.5">
          <FieldLabel>{editor.seriesLabel}</FieldLabel>
          <Input
            maxLength={80}
            value={binding.label}
            placeholder={selected ? catalog.label(selected) : ""}
            onChange={(event) => onChange({ label: event.target.value })}
          />
        </div>
      ) : null}
      {definition?.realtime ? null : (
        <div className="space-y-2">
          <OptionSelect
            label={editor.dateRange}
            value={binding.range?.preset ?? "inherit"}
            options={[
              { value: "inherit", label: editor.dateInherit },
              ...DASHBOARD_RANGE_PRESETS.map((preset) => ({
                value: preset,
                label: rangeLabel(messages, preset),
              })),
              { value: "custom", label: rangeLabel(messages, "custom") },
            ]}
            onChange={(preset) => {
              const range: BindingRange | undefined =
                preset === "inherit"
                  ? undefined
                  : preset === "custom"
                    ? {
                        preset: "custom",
                        from:
                          dateBound(dateLabel(window.from), false) ??
                          window.from,
                        to:
                          dateBound(dateLabel(window.to - 1), true) ??
                          window.to,
                      }
                    : { preset: preset as DashboardRangePreset };
              onChange({ range });
            }}
          />
          {binding.range?.preset === "custom" ? (
            <div className="grid gap-2 sm:grid-cols-2">
              <div className="space-y-1">
                <FieldLabel>{editor.dateFrom}</FieldLabel>
                <Input
                  type="date"
                  value={dateLabel(binding.range.from)}
                  onChange={(event) => {
                    if (binding.range?.preset !== "custom") return;
                    const from = dateBound(event.target.value, false);
                    if (from !== null)
                      onChange({ range: { ...binding.range, from } });
                  }}
                />
              </div>
              <div className="space-y-1">
                <FieldLabel>{editor.dateTo}</FieldLabel>
                <Input
                  type="date"
                  value={dateLabel(binding.range.to - 1)}
                  onChange={(event) => {
                    if (binding.range?.preset !== "custom") return;
                    const to = dateBound(event.target.value, true);
                    if (to !== null)
                      onChange({ range: { ...binding.range, to } });
                  }}
                />
              </div>
              <p className="text-xs text-muted-foreground sm:col-span-2">
                {window.timeZone}
              </p>
              {!bindingRangeSchema.safeParse(binding.range).success ? (
                <p className="text-xs text-destructive sm:col-span-2">
                  {editor.dateInvalid}
                </p>
              ) : null}
            </div>
          ) : null}
          <div className="grid items-start gap-2 sm:grid-cols-[minmax(0,15rem)_minmax(0,1fr)]">
            <OptionSelect
              label={editor.filterMode}
              value={binding.filterMode}
              options={[
                { value: "inherit", label: editor.filterInherit },
                { value: "independent", label: editor.filterIndependent },
              ]}
              onChange={(filterMode) =>
                onChange({
                  filterMode: filterMode as BindingDraft["filterMode"],
                })
              }
            />
            <BindingFilter
              filterDsl={binding.filterDsl}
              invalid={invalidFilter}
              siteId={siteId || undefined}
              messages={messages}
              onChange={(filterDsl) => onChange({ filterDsl })}
            />
          </div>
        </div>
      )}
    </div>
  );
}

export function CardEditorDialog({
  open,
  onOpenChange,
  card,
  size,
  catalog,
  locale,
  messages,
  onSubmit,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  /** undefined creates a new card. */
  readonly card?: DashboardCard;
  readonly size?: CardSize;
  readonly catalog: SourceCatalog;
  readonly locale: Locale;
  readonly messages: AppMessages;
  readonly onSubmit: (card: DashboardCard, size: CardSize) => void;
}) {
  const copy = messages.customDashboards;
  const editor = copy.editor;
  const defaultSource =
    catalog.sites.length === 1 ? `site:${catalog.sites[0]?.id}` : "";
  // The page keys this dialog per opening, so each one starts from the card
  // as saved; closing keeps the instance for the exit animation.
  const [draft, setDraft] = useState(() =>
    draftFromCard(card, size, defaultSource),
  );

  const built = useMemo(() => buildCard(draft), [draft]);
  const shape = SLOT_FOR[draft.type]?.shape;
  const definition = dataDefinition(draft.definitionId);
  const visualization = VISUALIZATIONS[draft.type];
  const firstSlot = visualization.slots[0];
  const maxBindings = firstSlot?.repeatable
    ? firstSlot.repeatable.max
    : (firstSlot?.maxBindings ?? 0);
  const complete =
    cardIssues(built).length === 0 &&
    !draft.bindings.some(
      (binding) =>
        !filterValid(binding.filterDsl) ||
        (binding.range && !bindingRangeSchema.safeParse(binding.range).success),
    ) &&
    !missingReferences(draft);
  const span = CARD_SIZE_SPANS[draft.size];
  const sizeLabelId = useId();
  const previewWidth =
    span.columns * PREVIEW_CELL + (span.columns - 1) * PREVIEW_GAP;
  const previewHeight =
    span.rows * PREVIEW_CELL + (span.rows - 1) * PREVIEW_GAP;
  const [mobilePane, setMobilePane] = useState<"configure" | "preview">(
    "configure",
  );
  const update = (patch: Partial<CardDraft>) =>
    setDraft((current) => ({ ...current, ...patch }));
  const updateBinding = (id: string, patch: Partial<BindingDraft>) =>
    setDraft((current) => ({
      ...current,
      bindings: current.bindings.map((binding) =>
        binding.id === id ? { ...binding, ...patch } : binding,
      ),
    }));
  const sourceKind = draft.bindings[0]?.source.startsWith("team:")
    ? "team"
    : "site";
  const pickDimension = (definitionId: string, current: string) => {
    const dimensions = dimensionsFor(definitionId, sourceKind);
    return dimensions.includes(current) ? current : (dimensions[0] ?? current);
  };
  // Switching between a team and a site source changes which dimensions
  // exist; keep the selection valid instead of leaving a dead value.
  const dimensionOptions = dimensionsFor(draft.definitionId, sourceKind);
  const validDimension =
    dimensionOptions.length === 0 || dimensionOptions.includes(draft.dimension);
  // Adjusted during render (not in an effect) so no frame shows the dead
  // value; the update converges because the replacement is valid.
  if (!validDimension)
    setDraft((current) => ({ ...current, dimension: dimensionOptions[0]! }));
  const setDefinition = (definitionId: string) =>
    setDraft((current) => ({
      ...current,
      definitionId,
      dimension: pickDimension(definitionId, current.dimension),
    }));
  const setType = (type: VisualizationType) =>
    setDraft((current) => {
      const options = definitionsFor(type);
      const definitionId = options.includes(current.definitionId)
        ? current.definitionId
        : (options[0] ?? current.definitionId);
      const nextSlot = VISUALIZATIONS[type].slots[0];
      const maxNext = nextSlot?.repeatable
        ? nextSlot.repeatable.max
        : (nextSlot?.maxBindings ?? 0);
      const sizes = VISUALIZATIONS[type].sizes;
      return {
        ...current,
        type,
        definitionId,
        dimension: pickDimension(definitionId, current.dimension),
        // Keep compatible bindings; drop extras a single-source chart cannot
        // show, and the per-row metric outside metric groups.
        bindings:
          maxNext === 0
            ? []
            : (current.bindings.length
                ? current.bindings
                : [emptyBinding(defaultSource)]
              )
                .slice(0, maxNext)
                .map((binding) => ({
                  ...binding,
                  definitionId:
                    type === "metric-list"
                      ? (binding.definitionId ?? definitionId)
                      : undefined,
                })),
        size: sizes.includes(current.size)
          ? current.size
          : VISUALIZATIONS[type].defaultSize,
      };
    });
  const notices = [
    cardIssues(built).some((issue) => issue.kind === "incompatible-ranges")
      ? editor.dateAxisMismatch
      : null,
    draft.bindings.some((binding) => binding.source.startsWith("team:"))
      ? editor.teamNotice
      : null,
    draft.bindings.some((binding) => binding.source.startsWith("sites:"))
      ? editor.sitesNotice
      : null,
    definition?.realtime ? editor.realtimeNotice : null,
    draft.type === "heatmap" ? editor.heatmapNotice : null,
  ].filter((notice): notice is string => Boolean(notice));
  const params = definition?.params ?? [];
  const definitionLabels = copy.definitions as Record<string, string>;

  const typeLabel = (copy.visualizations as Record<string, string>)[draft.type];
  return (
    <ResponsiveDialog open={open} onOpenChange={onOpenChange}>
      {/* Same frame as the widget and notification rule editors: fixed
          header and footer, one scrolling body. */}
      <ResponsiveDialogContent
        className="flex flex-col overflow-hidden p-0"
        desktopClassName="max-h-[min(860px,calc(100dvh-1rem))] max-w-6xl"
        drawerClassName="h-[85dvh] max-h-[85dvh]"
      >
        <div className="shrink-0 border-b p-4 sm:p-6">
          <ResponsiveDialogHeader>
            <ResponsiveDialogTitle icon={RiLayoutGridLine}>
              {card ? editor.editTitle : editor.addTitle}
            </ResponsiveDialogTitle>
            <ResponsiveDialogDescription>
              {editor.description}
            </ResponsiveDialogDescription>
          </ResponsiveDialogHeader>
        </div>
        {/* Narrow screens show one pane at a time; the switch stays pinned
            above the scrolling body. */}
        <div className="shrink-0 border-b px-4 py-2 lg:hidden">
          <div
            role="tablist"
            aria-label={editor.preview}
            className="grid grid-cols-2 border border-border p-0.5"
          >
            {(["configure", "preview"] as const).map((pane) => (
              <button
                key={pane}
                type="button"
                role="tab"
                aria-selected={mobilePane === pane}
                onClick={() => setMobilePane(pane)}
                className={cn(
                  "h-7 text-xs transition-colors",
                  mobilePane === pane
                    ? "bg-muted font-medium text-foreground"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {pane === "configure" ? editor.configure : editor.preview}
              </button>
            ))}
          </div>
        </div>
        <ResponsiveDialogBody className="flex-1 p-4 sm:p-6">
          <div className="grid min-w-0 gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
            <div
              className={cn(
                "min-w-0 space-y-5",
                mobilePane === "preview" && "hidden lg:block",
              )}
            >
              <FormSection title={editor.type} divided={false}>
                <div className="grid grid-cols-3 gap-2 sm:grid-cols-5">
                  {EDITABLE_VISUALIZATIONS.map((type) => {
                    const Icon = VISUALIZATION_ICONS[type];
                    return (
                      <button
                        key={type}
                        type="button"
                        onClick={() => setType(type)}
                        aria-pressed={draft.type === type}
                        className={cn(
                          "flex min-h-16 flex-col items-center justify-center gap-1.5 border px-2 py-2 text-xs transition-colors focus-visible:outline-1 focus-visible:outline-ring",
                          draft.type === type
                            ? "border-primary bg-primary/5 text-foreground"
                            : "border-border text-muted-foreground hover:bg-muted/40 hover:text-foreground",
                        )}
                      >
                        <Icon
                          className={cn(
                            "size-5",
                            draft.type === type && "text-primary",
                          )}
                        />
                        <span className="text-center leading-tight">
                          {
                            (copy.visualizations as Record<string, string>)[
                              type
                            ]
                          }
                        </span>
                      </button>
                    );
                  })}
                </div>
              </FormSection>

              <FormSection title={editor.sectionBasics}>
                <AutoResizer initial={false} duration={0.2}>
                  <div className="space-y-4">
                    <Field>
                      <FieldLabel htmlFor="card-title">
                        {editor.titleLabel}
                      </FieldLabel>
                      <Input
                        id="card-title"
                        maxLength={120}
                        value={draft.title}
                        placeholder={editor.titlePlaceholder}
                        onChange={(event) =>
                          update({ title: event.target.value })
                        }
                      />
                    </Field>
                    <AutoTransition
                      transitionKey={draft.type === "text" ? "text" : "none"}
                      type="fade"
                      duration={0.18}
                      initial={false}
                    >
                      {draft.type === "text" ? (
                        <Field>
                          <FieldLabel htmlFor="card-text">
                            {editor.text}
                          </FieldLabel>
                          <textarea
                            id="card-text"
                            maxLength={1_000}
                            value={draft.text}
                            onChange={(event) =>
                              update({ text: event.target.value })
                            }
                            className="flex min-h-28 w-full resize-y border border-input bg-transparent px-2 py-1.5 text-xs outline-none focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring/50"
                          />
                        </Field>
                      ) : null}
                    </AutoTransition>
                  </div>
                </AutoResizer>
              </FormSection>

              {/* Text cards have no data: the data sections fold away. */}
              <AutoResizer initial={false} duration={0.2}>
                <AutoTransition
                  transitionKey={draft.type === "text" ? "text" : "data"}
                  type="fade"
                  duration={0.18}
                  initial={false}
                >
                  {draft.type === "text" ? null : (
                    <div className="space-y-5">
                      <FormSection title={editor.data}>
                        <AutoResizer initial={false} duration={0.2}>
                          <AutoTransition
                            transitionKey={`${draft.type}:${shape}:${params.join(",")}:${draft.definitionId === CALCULATED_DEFINITION_ID}`}
                            type="fade"
                            duration={0.18}
                            initial={false}
                          >
                            {draft.type !== "metric-list" ? (
                              <div className="grid items-start gap-3 sm:grid-cols-2">
                                <OptionSelect
                                  label={editor.metric}
                                  value={draft.definitionId}
                                  options={definitionsFor(draft.type).map(
                                    (id) => ({
                                      value: id,
                                      label: definitionLabels[id] ?? id,
                                    }),
                                  )}
                                  onChange={setDefinition}
                                />
                                {shape === "category-series" ? (
                                  <OptionSelect
                                    label={editor.dimension}
                                    value={draft.dimension}
                                    options={dimensionOptions.map((id) => ({
                                      value: id,
                                      label:
                                        (
                                          copy.dimensions as Record<
                                            string,
                                            string
                                          >
                                        )[id] ?? id,
                                    }))}
                                    onChange={(dimension) =>
                                      update({ dimension })
                                    }
                                  />
                                ) : null}
                                {params.includes("goal-basis") ? (
                                  <OptionSelect
                                    label={editor.basis}
                                    value={draft.basis}
                                    options={[
                                      {
                                        value: "sessions",
                                        label: editor.basisSessions,
                                      },
                                      {
                                        value: "visitors",
                                        label: editor.basisVisitors,
                                      },
                                    ]}
                                    onChange={(basis) => update({ basis })}
                                  />
                                ) : null}
                                {params.includes("statistic") ? (
                                  <OptionSelect
                                    label={editor.statistic}
                                    value={performanceStatistic(
                                      draft.statistic,
                                    )}
                                    options={PERFORMANCE_STATISTICS.map(
                                      (value) => ({
                                        value,
                                        label: value.toUpperCase(),
                                      }),
                                    )}
                                    onChange={(statistic) =>
                                      update({ statistic })
                                    }
                                  />
                                ) : null}
                                {draft.definitionId ===
                                CALCULATED_DEFINITION_ID ? (
                                  <div className="sm:col-span-2">
                                    <CalculationEditor
                                      value={draft.calc}
                                      onChange={(calc) => update({ calc })}
                                      catalog={catalog}
                                      messages={messages}
                                    />
                                  </div>
                                ) : null}
                                {shape === "cohort-matrix" ? (
                                  <OptionSelect
                                    label={editor.granularity}
                                    value={draft.granularity}
                                    options={[
                                      {
                                        value: "day",
                                        label: editor.granularityDay,
                                      },
                                      {
                                        value: "week",
                                        label: editor.granularityWeek,
                                      },
                                    ]}
                                    onChange={(granularity) =>
                                      update({ granularity })
                                    }
                                  />
                                ) : null}
                              </div>
                            ) : null}
                          </AutoTransition>
                        </AutoResizer>
                      </FormSection>
                      <FormSection title={editor.sectionSources}>
                        <AutoResizer initial={false} duration={0.2}>
                          <div className="space-y-3">
                            {draft.bindings.map((binding) => (
                              <BindingEditor
                                key={binding.id}
                                binding={binding}
                                draft={draft}
                                catalog={catalog}
                                messages={messages}
                                removable={draft.bindings.length > 1}
                                showLabel={maxBindings > 1}
                                onChange={(patch) =>
                                  updateBinding(binding.id, patch)
                                }
                                onRemove={() =>
                                  update({
                                    bindings: draft.bindings.filter(
                                      (item) => item.id !== binding.id,
                                    ),
                                  })
                                }
                              />
                            ))}
                            {draft.bindings.length < maxBindings ? (
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                onClick={() =>
                                  update({
                                    bindings: [
                                      ...draft.bindings,
                                      {
                                        ...emptyBinding(defaultSource),
                                        ...(draft.type === "metric-list"
                                          ? { definitionId: draft.definitionId }
                                          : {}),
                                      },
                                    ],
                                  })
                                }
                              >
                                <RiAddLine data-icon="inline-start" />
                                {editor.addSource}
                              </Button>
                            ) : null}
                            {notices.map((notice) => (
                              <p
                                key={notice}
                                className="text-xs text-muted-foreground"
                              >
                                {notice}
                              </p>
                            ))}
                          </div>
                        </AutoResizer>
                      </FormSection>
                    </div>
                  )}
                </AutoTransition>
              </AutoResizer>

              <FormSection title={editor.display}>
                <AutoResizer initial={false} duration={0.2}>
                  <AutoTransition
                    transitionKey={
                      draft.type === "metric" || draft.type === "time-series"
                        ? draft.type
                        : "none"
                    }
                    type="fade"
                    duration={0.18}
                    initial={false}
                  >
                    <div className="grid items-start gap-3 sm:grid-cols-2">
                      {draft.type === "metric" ? (
                        <OptionSelect
                          label={editor.trend}
                          value={draft.trend}
                          options={[
                            { value: "area", label: editor.trendArea },
                            {
                              value: "sparkline",
                              label: editor.trendSparkline,
                            },
                            { value: "off", label: editor.trendOff },
                          ]}
                          onChange={(trend) => update({ trend })}
                        />
                      ) : null}
                      {draft.type === "time-series" ? (
                        <OptionSelect
                          label={editor.style}
                          value={draft.style}
                          options={[
                            { value: "line", label: editor.styleLine },
                            { value: "area", label: editor.styleArea },
                            { value: "bar", label: editor.styleBar },
                          ]}
                          onChange={(style) => update({ style })}
                        />
                      ) : null}
                    </div>
                  </AutoTransition>
                </AutoResizer>
                <Field>
                  <FieldLabel id={sizeLabelId}>{editor.size}</FieldLabel>
                  <div
                    role="radiogroup"
                    aria-labelledby={sizeLabelId}
                    className="flex flex-wrap gap-2"
                  >
                    {visualization.sizes.map((item) => {
                      const shape = CARD_SIZE_SPANS[item];
                      const selected = draft.size === item;
                      return (
                        <button
                          key={item}
                          type="button"
                          role="radio"
                          aria-checked={selected}
                          onClick={() => update({ size: item })}
                          className={cn(
                            "flex items-center gap-2 border px-2.5 py-2 text-xs transition-colors focus-visible:outline-1 focus-visible:outline-ring",
                            selected
                              ? "border-primary bg-primary/5 text-foreground"
                              : "border-border text-muted-foreground hover:bg-muted/40 hover:text-foreground",
                          )}
                        >
                          <span
                            aria-hidden
                            className="grid gap-0.5"
                            style={{
                              gridTemplateColumns: "repeat(2, 0.5rem)",
                              gridTemplateRows: "repeat(2, 0.5rem)",
                            }}
                          >
                            <span
                              className={cn(
                                selected
                                  ? "bg-primary"
                                  : "bg-muted-foreground/50",
                              )}
                              style={{
                                gridColumn: `span ${shape.columns}`,
                                gridRow: `span ${shape.rows}`,
                              }}
                            />
                          </span>
                          {(copy.sizes as Record<string, string>)[item] ?? item}
                        </button>
                      );
                    })}
                  </div>
                </Field>
              </FormSection>
            </div>

            {/* Preview column, as in the widget editor. */}
            <section
              className={cn(
                "min-w-0 space-y-4 lg:sticky lg:top-0 lg:self-start lg:border-l lg:pl-5",
                mobilePane === "configure" && "hidden lg:block",
              )}
            >
              <div className="flex min-w-0 items-center justify-between gap-3">
                <h3 className="text-sm font-semibold">{editor.preview}</h3>
                <span className="truncate text-xs text-muted-foreground">
                  {typeLabel} ·{" "}
                  {(copy.sizes as Record<string, string>)[draft.size]}
                </span>
              </div>
              <AutoResizer initial={false} duration={0.2}>
                <div className="flex min-h-64 items-center justify-center overflow-auto border border-border bg-muted/20 p-4">
                  <div
                    // Real cell size where it fits; narrower screens keep the
                    // card's proportions instead of overflowing.
                    style={{
                      width: `min(100%, ${previewWidth}px)`,
                      aspectRatio: `${previewWidth} / ${previewHeight}`,
                    }}
                  >
                    <CardChromeProvider
                      value={{ icon: headerIcon(built.visualization.type) }}
                    >
                      <AutoTransition
                        transitionKey={`${built.visualization.type}:${draft.definitionId}`}
                        type="fade"
                        duration={0.18}
                        initial={false}
                        className="h-full"
                      >
                        <CardRenderer
                          key={`${built.visualization.type}:${draft.definitionId}`}
                          card={built}
                          size={draft.size}
                          locale={locale}
                          messages={messages}
                          showComparison
                          catalog={catalog}
                        />
                      </AutoTransition>
                    </CardChromeProvider>
                  </div>
                </div>
                <AutoTransition
                  transitionKey={complete ? "complete" : "incomplete"}
                  type="fade"
                  duration={0.18}
                  initial={false}
                >
                  {!complete ? (
                    <p className="pt-4 text-xs text-muted-foreground">
                      {editor.incomplete}
                    </p>
                  ) : (
                    <span />
                  )}
                </AutoTransition>
              </AutoResizer>
            </section>
          </div>
        </ResponsiveDialogBody>
        <ResponsiveDialogFooter className="shrink-0 border-t p-4 sm:p-6">
          <Button
            type="button"
            variant="outline"
            onClick={() => onOpenChange(false)}
          >
            <RiCloseLine data-icon="inline-start" />
            {editor.cancel}
          </Button>
          <Button
            type="button"
            disabled={!complete}
            onClick={() => onSubmit(built, draft.size)}
          >
            {card ? (
              <RiCheckLine data-icon="inline-start" />
            ) : (
              <RiAddLine data-icon="inline-start" />
            )}
            {card ? editor.apply : editor.add}
          </Button>
        </ResponsiveDialogFooter>
      </ResponsiveDialogContent>
    </ResponsiveDialog>
  );
}
