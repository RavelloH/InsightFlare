import { useEffect, useMemo, useRef, useState } from "react";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { Disclosure } from "@insightflare/ui/disclosure";
import { Input } from "@insightflare/ui/input";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@insightflare/ui/tooltip";
import { VerticalScrollMask } from "@insightflare/ui/vertical-scroll-mask";
import {
  RiArrowDownSLine,
  RiArrowRightSLine,
  RiErrorWarningLine,
  RiSearchLine,
} from "@remixicon/react";

import {
  canvasChartTree,
  type CanvasGroupId,
  getCanvasPreset,
  type PresetCategory,
  type PresetId,
} from "@/lib/custom-dashboards/contract/visualization-v2";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { getRuntimeMessages } from "@/lib/i18n/runtime-messages";
import { formatI18nTemplate } from "@/lib/i18n/template";
import { cn } from "@/lib/utils";

import {
  canvasCategoryLabel,
  canvasChartLabel,
  canvasCopy,
  canvasRoleLabel,
} from "./canvas-editor-copy";
import type { Copy } from "./canvas-editor-fields";
import { type BindableField, missingRoles } from "./canvas-editor-model";
import { CanvasPresetGlyph } from "./canvas-preset-glyph";

const TREE = canvasChartTree();

function groupLabel(group: CanvasGroupId, locale: Locale) {
  const messages: AppMessages = getRuntimeMessages(locale);
  return messages.customDashboards.canvas.groups[group];
}
const groupOf = (preset: PresetId | undefined) =>
  preset ? getCanvasPreset(preset)?.group : undefined;
const categoryOf = (preset: PresetId | undefined) =>
  preset ? getCanvasPreset(preset)?.category : undefined;

/**
 * The chart list: categories, the chart families in them and each family's
 * charts, all derived from the registry. A family of one chart shows the
 * chart itself. Headings only open and close; picking a chart is a radio
 * choice. Search reveals matches by name, family, category or ID without
 * touching what the user opened.
 */
function ChartTree({
  value,
  recommended,
  fields,
  locale,
  copy,
  onChange,
  inset = false,
}: {
  /** Pads the search and list for a column of their own. */
  readonly inset?: boolean;
  readonly value: PresetId | undefined;
  readonly recommended: readonly PresetId[];
  readonly fields: readonly BindableField[];
  readonly locale: Locale;
  readonly copy: Copy;
  readonly onChange: (preset: PresetId) => void;
}) {
  const [query, setQuery] = useState("");
  const [closedCategories, setClosedCategories] = useState<
    ReadonlySet<PresetCategory>
  >(new Set());
  // Everything starts open; the user closes what they do not need.
  const [closedGroups, setClosedGroups] = useState<ReadonlySet<CanvasGroupId>>(
    new Set(),
  );
  // The chart in use is always on a visible path.
  const [shownFor, setShownFor] = useState(value);
  if (shownFor !== value) {
    setShownFor(value);
    const group = groupOf(value);
    const category = categoryOf(value);
    if (group && closedGroups.has(group))
      setClosedGroups(
        new Set([...closedGroups].filter((item) => item !== group)),
      );
    if (category && closedCategories.has(category))
      setClosedCategories(
        new Set([...closedCategories].filter((item) => item !== category)),
      );
  }
  const selected = useRef<HTMLButtonElement>(null);
  const viewport = useRef<HTMLDivElement | null>(null);
  const placed = useRef(false);
  // On opening, the chart in use is centred in the list; later picks only
  // scroll as far as needed to keep it in view.
  useEffect(() => {
    const frame = window.requestAnimationFrame(() => {
      const view = viewport.current;
      const item = selected.current;
      if (!view || !item) return;
      const box = view.getBoundingClientRect();
      const rect = item.getBoundingClientRect();
      if (!box.height || !view.offsetHeight) return;
      if (placed.current) {
        if (rect.top < box.top || rect.bottom > box.bottom)
          item.scrollIntoView({ block: "nearest" });
        return;
      }
      placed.current = true;
      // The dialog may still be scaling in, so measure in its own pixels.
      const scale = box.height / view.offsetHeight;
      view.scrollTop +=
        (rect.top - box.top) / scale -
        (view.clientHeight - item.offsetHeight) / 2;
    });
    return () => window.cancelAnimationFrame(frame);
    // Only when the chart changes, not on every render.
  }, [value]);

  const needle = query.trim().toLowerCase();
  const matches = useMemo(() => {
    if (!needle) return null;
    const found = new Set<PresetId>();
    for (const { category, groups } of TREE)
      for (const group of groups)
        for (const preset of group.presets)
          if (
            [
              preset,
              canvasChartLabel(preset, locale),
              group.id,
              groupLabel(group.id, locale),
              category,
              canvasCategoryLabel(category, locale),
            ].some((text) => text.toLowerCase().includes(needle))
          )
            found.add(preset);
    return found;
  }, [needle, locale]);

  const leaf = (preset: PresetId, nested: boolean) => {
    const isSelected = preset === value;
    const lacking =
      fields.length && !isSelected
        ? missingRoles(getCanvasPreset(preset)!, fields)
        : [];
    const needs = lacking.length
      ? formatI18nTemplate(copy("chartNeeds"), {
          roles: lacking
            .map((role) => canvasRoleLabel(role, locale))
            .join(canvasCopy(locale, "listSeparator")),
        })
      : undefined;
    const isRecommended = recommended.includes(preset) && !isSelected;
    const button = (
      <button
        key={preset}
        ref={isSelected ? selected : undefined}
        type="button"
        role="radio"
        aria-checked={isSelected}
        data-chart={preset}
        onClick={() => onChange(preset)}
        className={cn(
          "flex w-full min-w-0 items-center gap-2 border py-1.5 pr-2 text-left text-xs transition-colors focus-visible:outline-1 focus-visible:outline-ring",
          nested ? "pl-6" : "pl-2",
          isSelected
            ? "border-primary bg-primary/5 text-foreground"
            : "border-transparent hover:bg-muted/50",
          !isSelected && lacking.length
            ? "text-muted-foreground"
            : "text-foreground",
        )}
      >
        <CanvasPresetGlyph
          preset={preset}
          className={cn("size-4 shrink-0", isSelected && "text-primary")}
        />
        <span className="min-w-0 flex-1 truncate">
          {canvasChartLabel(preset, locale)}
        </span>
        {isRecommended ? (
          <>
            <span aria-hidden className="size-1.5 shrink-0 bg-primary" />
            <span className="sr-only">{copy("recommended")}</span>
          </>
        ) : null}
        {needs ? (
          <>
            <RiErrorWarningLine
              aria-hidden
              className="size-3.5 shrink-0 text-muted-foreground"
            />
            <span className="sr-only">{needs}</span>
          </>
        ) : null}
      </button>
    );
    if (!needs && !isRecommended) return button;
    return (
      <Tooltip key={preset}>
        <TooltipTrigger asChild>{button}</TooltipTrigger>
        <TooltipContent side="right" aria-hidden>
          {[isRecommended ? copy("recommended") : null, needs]
            .filter(Boolean)
            .join(" · ")}
        </TooltipContent>
      </Tooltip>
    );
  };

  const toggle = <T,>(
    set: ReadonlySet<T>,
    item: T,
    update: (next: ReadonlySet<T>) => void,
  ) => {
    const next = new Set(set);
    if (!next.delete(item)) next.add(item);
    update(next);
  };

  const visible = TREE.map(({ category, groups }) => ({
    category,
    groups: groups
      .map((group) => ({
        ...group,
        presets: matches
          ? group.presets.filter((preset) => matches.has(preset))
          : group.presets,
      }))
      .filter((group) => group.presets.length),
  })).filter(({ groups }) => groups.length);

  return (
    <TooltipProvider>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <div className={cn("shrink-0 pb-3", inset && "px-4 pt-4")}>
          <label className="relative block">
            <span className="sr-only">{copy("chartSearch")}</span>
            <RiSearchLine
              aria-hidden
              className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground"
            />
            <Input
              type="search"
              value={query}
              placeholder={copy("chartSearch")}
              className="h-8 pl-7 text-xs"
              onChange={(event) => setQuery(event.target.value)}
            />
          </label>
        </div>
        <VerticalScrollMask
          hostRef={(node) => {
            viewport.current = node;
          }}
          // The masks reach 1px past the list; keep them off the footer rule.
          className="min-h-0 flex-1 overflow-hidden"
          contentClassName={inset ? "px-4 pb-4" : undefined}
        >
          <div
            role="radiogroup"
            aria-label={copy("chartType")}
            className="grid min-w-0 gap-2"
          >
            {visible.length ? null : (
              <p role="status" className="px-2 text-xs text-muted-foreground">
                {copy("chartSearchEmpty")}
              </p>
            )}
            {visible.map(({ category, groups }) => {
              const open = Boolean(matches) || !closedCategories.has(category);
              return (
                <section key={category} className="grid min-w-0 gap-0.5">
                  <button
                    type="button"
                    aria-expanded={open}
                    onClick={() =>
                      toggle(closedCategories, category, setClosedCategories)
                    }
                    className="flex items-center gap-1 px-1 py-1 text-left text-[11px] font-medium tracking-wide text-muted-foreground uppercase hover:text-foreground focus-visible:outline-1 focus-visible:outline-ring"
                  >
                    {open ? (
                      <RiArrowDownSLine aria-hidden className="size-3.5" />
                    ) : (
                      <RiArrowRightSLine aria-hidden className="size-3.5" />
                    )}
                    {canvasCategoryLabel(category, locale)}
                  </button>
                  <AutoResizer initial={false} duration={0.18}>
                    {open ? (
                      <div className="grid min-w-0 gap-0.5">
                        {groups.map((group) => {
                          if (group.presets.length === 1 && !matches)
                            return leaf(group.presets[0]!, false);
                          // A family of one chart is the chart itself.
                          const all = TREE.flatMap((item) => item.groups).find(
                            (item) => item.id === group.id,
                          )!;
                          if (all.presets.length === 1)
                            return leaf(group.presets[0]!, false);
                          const groupOpen =
                            Boolean(matches) || !closedGroups.has(group.id);
                          const holdsSelected = value
                            ? group.presets.includes(value)
                            : false;
                          return (
                            <div
                              key={group.id}
                              className="grid min-w-0 gap-0.5"
                            >
                              <button
                                type="button"
                                aria-expanded={groupOpen}
                                onClick={() =>
                                  toggle(
                                    closedGroups,
                                    group.id,
                                    setClosedGroups,
                                  )
                                }
                                className={cn(
                                  "flex w-full min-w-0 items-center gap-1.5 px-2 py-1.5 text-left text-xs hover:bg-muted/50 focus-visible:outline-1 focus-visible:outline-ring",
                                  holdsSelected && !groupOpen
                                    ? "text-primary"
                                    : "text-foreground",
                                )}
                              >
                                {groupOpen ? (
                                  <RiArrowDownSLine
                                    aria-hidden
                                    className="size-3.5 shrink-0"
                                  />
                                ) : (
                                  <RiArrowRightSLine
                                    aria-hidden
                                    className="size-3.5 shrink-0"
                                  />
                                )}
                                <span className="min-w-0 flex-1 truncate">
                                  {groupLabel(group.id, locale)}
                                </span>
                                <span className="text-muted-foreground">
                                  {all.presets.length}
                                </span>
                              </button>
                              <AutoResizer initial={false} duration={0.18}>
                                {groupOpen ? (
                                  <div className="grid min-w-0 gap-0.5">
                                    {group.presets.map((preset) =>
                                      leaf(preset, true),
                                    )}
                                  </div>
                                ) : null}
                              </AutoResizer>
                            </div>
                          );
                        })}
                      </div>
                    ) : null}
                  </AutoResizer>
                </section>
              );
            })}
          </div>
        </VerticalScrollMask>
      </div>
    </TooltipProvider>
  );
}

/**
 * The chart list in the editor's left column; on narrower screens it folds
 * into a panel above the form that names the chart in use.
 */
export function ChartRail(props: Parameters<typeof ChartTree>[0]) {
  return (
    <>
      <div className="hidden h-full min-h-0 min-w-0 flex-col xl:flex">
        <ChartTree {...props} inset />
      </div>
      <div className="min-w-0 xl:hidden">
        <Disclosure
          title={
            <span className="flex min-w-0 items-center gap-2">
              <span>{props.copy("chartType")}</span>
              {props.value ? (
                <span className="flex min-w-0 items-center gap-1.5 font-normal text-muted-foreground">
                  <CanvasPresetGlyph preset={props.value} />
                  <span className="truncate">
                    {canvasChartLabel(props.value, props.locale)}
                  </span>
                </span>
              ) : null}
            </span>
          }
          contentClassName="flex h-[min(60dvh,32rem)] min-h-0 flex-col"
        >
          <ChartTree {...props} />
        </Disclosure>
      </div>
    </>
  );
}
