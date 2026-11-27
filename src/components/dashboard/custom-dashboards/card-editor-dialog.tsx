import { useEffect, useMemo, useState } from "react";
import { Button } from "@insightflare/ui/button";
import { Input } from "@insightflare/ui/input";
import { Label } from "@insightflare/ui/label";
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
import { RiAddLine, RiDeleteBinLine, RiLayoutGridLine } from "@remixicon/react";

import type {
  Binding,
  DashboardCard,
  DataShape,
  VisualizationType,
} from "@/lib/custom-dashboards/contract/config";
import { DATA_DEFINITIONS } from "@/lib/custom-dashboards/contract/definitions";
import {
  CARD_SIZE_SPANS,
  type CardSize,
} from "@/lib/custom-dashboards/contract/sizes";
import {
  cardIssues,
  VISUALIZATIONS,
} from "@/lib/custom-dashboards/contract/visualizations";
import { newEditorId } from "@/lib/custom-dashboards/editor/draft";
import {
  CATEGORY_DIMENSIONS,
  categoryMeasure,
} from "@/lib/custom-dashboards/query/category";
import { isTrafficDefinition } from "@/lib/custom-dashboards/query/traffic";
import { analyticsFilterRegistry, parseFilterDsl } from "@/lib/filter-contract";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { cn } from "@/lib/utils";

import { CardRenderer } from "./card-renderer";
import { metricListSlots } from "./metric-list-card";
import type { SourceCatalog } from "./source-catalog";

/** Visualizations the editor can create today (others render read-only). */
export const EDITABLE_VISUALIZATIONS: readonly VisualizationType[] = [
  "metric",
  "metric-list",
  "time-series",
  "ranking",
  "category-bar",
  "donut",
  "ratio-bar",
  "table",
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
};

interface BindingDraft {
  readonly id: string;
  readonly siteId: string;
  readonly label: string;
  readonly filterMode: "inherit" | "independent";
  readonly filterDsl: string;
  /** metric-list rows choose their own metric. */
  readonly definitionId?: string;
}

interface CardDraft {
  readonly id: string;
  readonly type: VisualizationType;
  readonly title: string;
  readonly definitionId: string;
  readonly dimension: string;
  readonly bindings: readonly BindingDraft[];
  readonly trend: string;
  readonly style: string;
  readonly text: string;
  readonly size: CardSize;
}

function emptyBinding(siteId = ""): BindingDraft {
  return {
    id: newEditorId("b"),
    siteId,
    label: "",
    filterMode: "inherit",
    filterDsl: "",
  };
}

function draftFromCard(
  card: DashboardCard | undefined,
  size: CardSize | undefined,
  defaultSiteId: string,
): CardDraft {
  if (!card)
    return {
      id: newEditorId("c"),
      type: "metric",
      title: "",
      definitionId: "traffic.visitors",
      dimension: "page.path",
      bindings: [emptyBinding(defaultSiteId)],
      trend: "area",
      style: "line",
      text: "",
      size: VISUALIZATIONS.metric.defaultSize,
    };
  const slot = SLOT_FOR[card.visualization.type];
  const value = slot ? card.slots[slot.id] : undefined;
  const options = card.visualization.options;
  if (card.visualization.type === "metric-list") {
    const rows = metricListSlots(card);
    return {
      ...draftFromCard(undefined, size, defaultSiteId),
      id: card.id,
      type: "metric-list",
      title: card.title,
      bindings: rows.flatMap(([, row]) => {
        const binding = row.bindings[0];
        return binding
          ? [
              {
                id: binding.id,
                siteId:
                  binding.source.type === "site" ? binding.source.siteId : "",
                label: binding.label ?? "",
                filterMode: binding.context.filterMode,
                filterDsl: binding.context.filterDsl,
                definitionId: row.type?.definitionId,
              },
            ]
          : [];
      }),
      size: size ?? VISUALIZATIONS["metric-list"].defaultSize,
    };
  }
  return {
    id: card.id,
    type: card.visualization.type,
    title: card.title,
    definitionId: value?.type?.definitionId ?? "traffic.visitors",
    dimension:
      typeof value?.type?.semanticParams.dimension === "string"
        ? value.type.semanticParams.dimension
        : "page.path",
    bindings: (value?.bindings ?? []).map((binding) => ({
      id: binding.id,
      siteId: binding.source.type === "site" ? binding.source.siteId : "",
      label: binding.label ?? "",
      filterMode: binding.context.filterMode,
      filterDsl: binding.context.filterDsl,
    })),
    trend: typeof options.trend === "string" ? options.trend : "area",
    style: typeof options.style === "string" ? options.style : "line",
    text: typeof options.text === "string" ? options.text : "",
    size: size ?? VISUALIZATIONS[card.visualization.type].defaultSize,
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

function buildCard(draft: CardDraft): DashboardCard {
  const slot = SLOT_FOR[draft.type];
  const bindings: Binding[] = draft.bindings
    .filter((binding) => binding.siteId)
    .map((binding) => ({
      id: binding.id,
      ...(binding.label.trim() ? { label: binding.label.trim() } : {}),
      source: { type: "site", siteId: binding.siteId },
      sourceParams: {},
      context: {
        filterMode: binding.filterMode,
        filterDsl: binding.filterDsl,
        scopePreference: "auto",
      },
    }));
  if (draft.type === "metric-list")
    return {
      id: draft.id,
      title: draft.title.trim(),
      description: "",
      visualization: { type: "metric-list", options: {} },
      slots: Object.fromEntries(
        bindings.map((binding, index) => [
          `metric-${index + 1}`,
          {
            type: {
              definitionId:
                draft.bindings.find((item) => item.id === binding.id)
                  ?.definitionId ?? draft.definitionId,
              shape: "scalar",
              semanticParams: {},
            },
            bindings: [binding],
          },
        ]),
      ),
    };
  const options: Record<string, unknown> =
    draft.type === "metric"
      ? { trend: draft.trend }
      : draft.type === "time-series"
        ? { style: draft.style }
        : draft.type === "text"
          ? { text: draft.text }
          : {};
  return {
    id: draft.id,
    title: draft.title.trim(),
    description: "",
    visualization: { type: draft.type, options },
    slots: slot
      ? {
          [slot.id]: {
            type: bindings.length
              ? {
                  definitionId: draft.definitionId,
                  shape: slot.shape,
                  semanticParams:
                    slot.shape === "category-series"
                      ? { dimension: draft.dimension }
                      : {},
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
  return Object.values(DATA_DEFINITIONS)
    .filter((definition) =>
      shape === "category-series"
        ? Boolean(categoryMeasure(definition.id))
        : shape
          ? definition.shapes.includes(shape) &&
            isTrafficDefinition(definition.id)
          : false,
    )
    .map((definition) => definition.id);
}

const PREVIEW_CELL = 132;
const PREVIEW_GAP = 12;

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
  const defaultSiteId =
    catalog.sites.length === 1 ? (catalog.sites[0]?.id ?? "") : "";
  const [draft, setDraft] = useState(() =>
    draftFromCard(card, size, defaultSiteId),
  );
  useEffect(() => {
    if (open) setDraft(draftFromCard(card, size, defaultSiteId));
    // Reset only when the dialog opens for a (new) card.
  }, [open, card?.id]);

  const built = useMemo(() => buildCard(draft), [draft]);
  const invalidFilters = draft.bindings.some(
    (binding) => !filterValid(binding.filterDsl),
  );
  const complete = cardIssues(built).length === 0 && !invalidFilters;
  const definition = VISUALIZATIONS[draft.type];
  const firstSlot = definition.slots[0];
  const maxBindings = firstSlot?.repeatable
    ? firstSlot.repeatable.max
    : (firstSlot?.maxBindings ?? 0);
  const perRowMetric = draft.type === "metric-list";
  const span = CARD_SIZE_SPANS[draft.size];
  const update = (patch: Partial<CardDraft>) =>
    setDraft((current) => ({ ...current, ...patch }));
  const updateBinding = (id: string, patch: Partial<BindingDraft>) =>
    setDraft((current) => ({
      ...current,
      bindings: current.bindings.map((binding) =>
        binding.id === id ? { ...binding, ...patch } : binding,
      ),
    }));
  const setType = (type: VisualizationType) =>
    setDraft((current) => {
      const options = definitionsFor(type);
      const sizes = VISUALIZATIONS[type].sizes;
      const nextSlot = VISUALIZATIONS[type].slots[0];
      const maxNext = nextSlot?.repeatable
        ? nextSlot.repeatable.max
        : (nextSlot?.maxBindings ?? 0);
      return {
        ...current,
        type,
        definitionId: options.includes(current.definitionId)
          ? current.definitionId
          : (options[0] ?? current.definitionId),
        // Keep compatible bindings; drop the extras a single-source chart
        // cannot show.
        bindings:
          maxNext === 0
            ? []
            : (current.bindings.length
                ? current.bindings
                : [emptyBinding(defaultSiteId)]
              ).slice(0, maxNext),
        size: sizes.includes(current.size)
          ? current.size
          : VISUALIZATIONS[type].defaultSize,
      };
    });
  const teamsById = new Map(catalog.teams.map((team) => [team.id, team.name]));

  return (
    <ResponsiveDialog open={open} onOpenChange={onOpenChange}>
      <ResponsiveDialogContent desktopClassName="max-w-6xl">
        <ResponsiveDialogHeader>
          <ResponsiveDialogTitle icon={RiLayoutGridLine}>
            {card ? editor.editTitle : editor.addTitle}
          </ResponsiveDialogTitle>
          <ResponsiveDialogDescription>
            {editor.description}
          </ResponsiveDialogDescription>
        </ResponsiveDialogHeader>
        <ResponsiveDialogBody>
          <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
            <div className="space-y-5">
              <section className="space-y-2">
                <Label>{editor.type}</Label>
                <div className="grid grid-cols-3 gap-2 sm:grid-cols-5">
                  {EDITABLE_VISUALIZATIONS.map((type) => (
                    <button
                      key={type}
                      type="button"
                      onClick={() => setType(type)}
                      aria-pressed={draft.type === type}
                      className={cn(
                        "border px-2 py-2 text-xs transition-colors",
                        draft.type === type
                          ? "border-primary bg-primary/5 text-foreground"
                          : "border-border text-muted-foreground hover:bg-muted/40",
                      )}
                    >
                      {(copy.visualizations as Record<string, string>)[type]}
                    </button>
                  ))}
                </div>
              </section>

              <section className="space-y-1.5">
                <Label htmlFor="card-title">{editor.titleLabel}</Label>
                <Input
                  id="card-title"
                  maxLength={120}
                  value={draft.title}
                  placeholder={editor.titlePlaceholder}
                  onChange={(event) => update({ title: event.target.value })}
                />
              </section>

              {draft.type === "text" ? (
                <section className="space-y-1.5">
                  <Label htmlFor="card-text">{editor.text}</Label>
                  <textarea
                    id="card-text"
                    maxLength={1_000}
                    value={draft.text}
                    onChange={(event) => update({ text: event.target.value })}
                    className="flex min-h-28 w-full resize-y border border-input bg-transparent px-2 py-1.5 text-xs outline-none focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring/50"
                  />
                </section>
              ) : (
                <section className="space-y-3">
                  <h3 className="border-b border-border pb-1 text-xs font-medium text-muted-foreground">
                    {editor.data}
                  </h3>
                  <div
                    className={cn(
                      "grid gap-3 sm:grid-cols-2",
                      perRowMetric && "hidden",
                    )}
                  >
                    <div className="space-y-1.5">
                      <Label>{editor.metric}</Label>
                      <Select
                        value={draft.definitionId}
                        onValueChange={(definitionId) =>
                          update({ definitionId })
                        }
                      >
                        <SelectTrigger className="w-full">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {definitionsFor(draft.type).map((id) => (
                            <SelectItem key={id} value={id}>
                              {(copy.definitions as Record<string, string>)[
                                id
                              ] ?? id}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                    {SLOT_FOR[draft.type]?.shape === "category-series" ? (
                      <div className="space-y-1.5">
                        <Label>{editor.dimension}</Label>
                        <Select
                          value={draft.dimension}
                          onValueChange={(dimension) => update({ dimension })}
                        >
                          <SelectTrigger className="w-full">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            {Object.keys(CATEGORY_DIMENSIONS).map((id) => (
                              <SelectItem key={id} value={id}>
                                {(copy.dimensions as Record<string, string>)[
                                  id
                                ] ?? id}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>
                    ) : null}
                  </div>

                  {draft.bindings.map((binding, index) => (
                    <div
                      key={binding.id}
                      className="space-y-2 border border-border p-3"
                    >
                      <div className="flex items-end gap-2">
                        <div className="min-w-0 flex-1 space-y-1.5">
                          <Label>{editor.source}</Label>
                          <Select
                            value={binding.siteId || undefined}
                            onValueChange={(siteId) =>
                              updateBinding(binding.id, { siteId })
                            }
                          >
                            <SelectTrigger className="w-full">
                              <SelectValue
                                placeholder={editor.sourcePlaceholder}
                              />
                            </SelectTrigger>
                            <SelectContent>
                              {catalog.teams.map((team) => {
                                const sites = catalog.sites.filter(
                                  (site) => site.teamId === team.id,
                                );
                                if (sites.length === 0) return null;
                                return (
                                  <SelectGroup key={team.id}>
                                    {catalog.teams.length > 1 ? (
                                      <SelectLabel>
                                        {teamsById.get(team.id)}
                                      </SelectLabel>
                                    ) : null}
                                    {sites.map((site) => (
                                      <SelectItem key={site.id} value={site.id}>
                                        {site.name}
                                      </SelectItem>
                                    ))}
                                  </SelectGroup>
                                );
                              })}
                            </SelectContent>
                          </Select>
                        </div>
                        {draft.bindings.length > 1 ? (
                          <Button
                            type="button"
                            variant="outline"
                            size="icon"
                            aria-label={editor.removeSource}
                            onClick={() =>
                              update({
                                bindings: draft.bindings.filter(
                                  (item) => item.id !== binding.id,
                                ),
                              })
                            }
                          >
                            <RiDeleteBinLine />
                          </Button>
                        ) : null}
                      </div>
                      {perRowMetric ? (
                        <div className="space-y-1.5">
                          <Label>{editor.metric}</Label>
                          <Select
                            value={binding.definitionId ?? draft.definitionId}
                            onValueChange={(definitionId) =>
                              updateBinding(binding.id, { definitionId })
                            }
                          >
                            <SelectTrigger className="w-full">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              {definitionsFor("metric").map((id) => (
                                <SelectItem key={id} value={id}>
                                  {(copy.definitions as Record<string, string>)[
                                    id
                                  ] ?? id}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </div>
                      ) : null}
                      {maxBindings > 1 ? (
                        <div className="space-y-1.5">
                          <Label>{editor.seriesLabel}</Label>
                          <Input
                            maxLength={80}
                            value={binding.label}
                            placeholder={
                              binding.siteId
                                ? catalog.label({
                                    type: "site",
                                    siteId: binding.siteId,
                                  })
                                : String(index + 1)
                            }
                            onChange={(event) =>
                              updateBinding(binding.id, {
                                label: event.target.value,
                              })
                            }
                          />
                        </div>
                      ) : null}
                      <div className="grid gap-2 sm:grid-cols-[minmax(0,12rem)_minmax(0,1fr)]">
                        <div className="space-y-1.5">
                          <Label>{editor.filterMode}</Label>
                          <Select
                            value={binding.filterMode}
                            onValueChange={(filterMode) =>
                              updateBinding(binding.id, {
                                filterMode:
                                  filterMode as BindingDraft["filterMode"],
                              })
                            }
                          >
                            <SelectTrigger className="w-full">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value="inherit">
                                {editor.filterInherit}
                              </SelectItem>
                              <SelectItem value="independent">
                                {editor.filterIndependent}
                              </SelectItem>
                            </SelectContent>
                          </Select>
                        </div>
                        <div className="space-y-1.5">
                          <Label>{editor.filterDsl}</Label>
                          <Input
                            className="font-mono"
                            value={binding.filterDsl}
                            placeholder={editor.filterDslPlaceholder}
                            aria-invalid={!filterValid(binding.filterDsl)}
                            onChange={(event) =>
                              updateBinding(binding.id, {
                                filterDsl: event.target.value,
                              })
                            }
                          />
                          {!filterValid(binding.filterDsl) ? (
                            <p className="text-xs text-destructive">
                              {editor.filterInvalid}
                            </p>
                          ) : null}
                        </div>
                      </div>
                    </div>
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
                              ...emptyBinding(defaultSiteId),
                              ...(perRowMetric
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
                </section>
              )}

              <section className="grid gap-3 sm:grid-cols-2">
                {draft.type === "metric" ? (
                  <div className="space-y-1.5">
                    <Label>{editor.trend}</Label>
                    <Select
                      value={draft.trend}
                      onValueChange={(trend) => update({ trend })}
                    >
                      <SelectTrigger className="w-full">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="area">{editor.trendArea}</SelectItem>
                        <SelectItem value="sparkline">
                          {editor.trendSparkline}
                        </SelectItem>
                        <SelectItem value="off">{editor.trendOff}</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                ) : null}
                {draft.type === "time-series" ? (
                  <div className="space-y-1.5">
                    <Label>{editor.style}</Label>
                    <Select
                      value={draft.style}
                      onValueChange={(style) => update({ style })}
                    >
                      <SelectTrigger className="w-full">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="line">{editor.styleLine}</SelectItem>
                        <SelectItem value="area">{editor.styleArea}</SelectItem>
                        <SelectItem value="bar">{editor.styleBar}</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                ) : null}
                <div className="space-y-1.5">
                  <Label>{editor.size}</Label>
                  <Select
                    value={draft.size}
                    onValueChange={(next) => update({ size: next as CardSize })}
                  >
                    <SelectTrigger className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {definition.sizes.map((item) => (
                        <SelectItem key={item} value={item}>
                          {(copy.sizes as Record<string, string>)[item]}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </section>
            </div>

            <div className="space-y-2 lg:sticky lg:top-0 lg:self-start">
              <Label>{editor.preview}</Label>
              <div className="flex min-h-64 items-center justify-center overflow-auto border border-dashed border-border bg-muted/20 p-4">
                <div
                  style={{
                    width:
                      span.columns * PREVIEW_CELL +
                      (span.columns - 1) * PREVIEW_GAP,
                    height:
                      span.rows * PREVIEW_CELL + (span.rows - 1) * PREVIEW_GAP,
                  }}
                >
                  <CardRenderer
                    card={built}
                    size={draft.size}
                    locale={locale}
                    messages={messages}
                    showComparison
                    catalog={catalog}
                  />
                </div>
              </div>
              {!complete ? (
                <p className="text-xs text-muted-foreground">
                  {editor.incomplete}
                </p>
              ) : null}
            </div>
          </div>
        </ResponsiveDialogBody>
        <ResponsiveDialogFooter>
          <Button
            type="button"
            variant="outline"
            onClick={() => onOpenChange(false)}
          >
            {editor.cancel}
          </Button>
          <Button
            type="button"
            disabled={!complete}
            onClick={() => onSubmit(built, draft.size)}
          >
            {card ? editor.apply : editor.add}
          </Button>
        </ResponsiveDialogFooter>
      </ResponsiveDialogContent>
    </ResponsiveDialog>
  );
}
