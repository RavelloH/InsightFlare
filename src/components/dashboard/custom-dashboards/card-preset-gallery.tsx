import { startTransition, useEffect, useMemo, useRef, useState } from "react";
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
import { Button } from "@insightflare/ui/button";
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
import { Tabs, TabsList, TabsTrigger } from "@insightflare/ui/tabs";
import {
  RiArrowLeftLine,
  RiCheckLine,
  RiLayoutMasonryLine,
  RiSearchLine,
} from "@remixicon/react";

import type { CanvasCardSelection } from "@/lib/custom-dashboards/client/api";
import type { DataSource } from "@/lib/custom-dashboards/contract/config";
import type { DashboardCardV2 } from "@/lib/custom-dashboards/contract/config-v2";
import type { CardSize } from "@/lib/custom-dashboards/contract/sizes";
import { CARD_PRESETS } from "@/lib/custom-dashboards/presets/cards";
import {
  checkPresetValues,
  instantiateCardPreset,
  presetValuesWithDefaults,
} from "@/lib/custom-dashboards/presets/instantiate";
import {
  samplePresetAnswers,
  sampleSourceName,
} from "@/lib/custom-dashboards/presets/sample";
import {
  CARD_PRESET_CATEGORIES,
  type CardPresetDefinition,
  type CardPresetIssue,
  type CardPresetParam,
  type CardPresetValues,
} from "@/lib/custom-dashboards/presets/types";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";

import { canvasChartLabel } from "./canvas-editor-copy";
import { CanvasPresetGlyph } from "./canvas-preset-glyph";
import { cardPreviewBox } from "./card-editor-frame";
import { CardPresetForm } from "./card-preset-form";
import { CardPresetPreview } from "./card-preset-preview";
import type { SourceCatalog } from "./source-catalog";

const VIEWS = ["featured", "all", ...CARD_PRESET_CATEGORIES] as const;
type View = (typeof VIEWS)[number];

/** What a preset is called and answers, in the reader's language. */
export function cardPresetText(id: string, messages: AppMessages) {
  const { titles, descriptions } = messages.customDashboards.presets;
  return {
    title: (titles as Record<string, string>)[id] ?? id,
    description: (descriptions as Record<string, string>)[id] ?? "",
  };
}

/** Matches every typed word against a preset's words and its chart's. */
function findPresets(
  view: View,
  search: string,
  locale: Locale,
  messages: AppMessages,
) {
  const words = search.toLocaleLowerCase(locale).split(/\s+/).filter(Boolean);
  // A search looks everywhere: what it finds may be in another category.
  if (!words.length)
    return CARD_PRESETS.filter(
      ({ category, featured }) =>
        view === "all" || (view === "featured" ? featured : category === view),
    );
  return CARD_PRESETS.filter((preset) => {
    const { title, description } = cardPresetText(preset.id, messages);
    const text = [
      title,
      description,
      preset.id.replaceAll("-", " "),
      canvasChartLabel(preset.chart, locale),
      messages.customDashboards.presets.categories[preset.category],
    ]
      .join(" ")
      .toLocaleLowerCase(locale);
    return words.every((word) => text.includes(word));
  });
}

/** True once the element has come near the visible part of its list. */
function useSeen<T extends Element>() {
  const ref = useRef<T>(null);
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    const element = ref.current;
    if (seen || !element) return;
    if (typeof IntersectionObserver === "undefined") {
      setSeen(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        // Several charts come into view at once; scrolling goes before them.
        if (entries.some(({ isIntersecting }) => isIntersecting))
          startTransition(() => setSeen(true));
      },
      { rootMargin: "240px" },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [seen]);
  return [ref, seen] as const;
}

function PresetTile({
  preset,
  locale,
  messages,
  onPick,
}: {
  readonly preset: CardPresetDefinition;
  readonly locale: Locale;
  readonly messages: AppMessages;
  readonly onPick: () => void;
}) {
  const [ref, seen] = useSeen<HTMLLIElement>();
  const { title, description } = cardPresetText(preset.id, messages);
  const sample = useMemo(() => {
    if (!seen) return null;
    const result = instantiateCardPreset(preset, samplePresetAnswers(preset), {
      title,
      source: sampleSourceName,
    });
    return result.ok ? result : null;
  }, [preset, seen, title]);
  const box = cardPreviewBox(preset.size);
  return (
    <li
      ref={ref}
      className="group relative mb-3 break-inside-avoid border border-border bg-card transition-colors focus-within:border-ring hover:border-foreground/30"
    >
      <div className="border-b border-border bg-muted/40 p-3">
        {sample ? (
          <CardPresetPreview
            card={sample.card}
            size={sample.size}
            name={title}
            locale={locale}
            messages={messages}
          />
        ) : (
          // Holds the card's place, so the list does not move as it loads.
          <div
            className="mx-auto"
            style={{
              width: `min(100%, ${box.width}px)`,
              aspectRatio: `${box.width} / ${box.height}`,
            }}
          />
        )}
      </div>
      <div className="space-y-1 p-3">
        <h3 className="text-sm font-medium">
          {/* The whole tile is the button's target. */}
          <button
            type="button"
            data-card-preset={preset.id}
            aria-describedby={`card-preset-${preset.id}`}
            onClick={onPick}
            className="text-left outline-none after:absolute after:inset-0 after:content-[''] focus-visible:after:outline-1 focus-visible:after:outline-ring"
          >
            {title}
          </button>
        </h3>
        <p
          id={`card-preset-${preset.id}`}
          className="text-xs text-muted-foreground"
        >
          {description}
        </p>
        <p className="flex items-center gap-1.5 pt-1 text-xs text-muted-foreground">
          <CanvasPresetGlyph preset={preset.chart} className="size-3.5" />
          {canvasChartLabel(preset.chart, locale)}
        </p>
      </div>
    </li>
  );
}

type SourceParam = Extract<CardPresetParam, { kind: "source" }>;

/** Fills in the site in use, and the only other one to compare it with. */
function startingValues(
  preset: CardPresetDefinition,
  site: string,
  catalog: SourceCatalog,
): CardPresetValues {
  const teamId = catalog.sites.find(({ id }) => id === site)?.teamId;
  const others = catalog.sites.filter(({ id }) => id !== site);
  const sourceOf = ({ id, accepts }: SourceParam): DataSource | undefined => {
    if (id === "baseline")
      return others.length === 1
        ? { type: "site", siteId: others[0]!.id }
        : undefined;
    if (accepts.includes("site")) return { type: "site", siteId: site };
    return teamId && accepts.includes("team")
      ? { type: "team", teamId }
      : undefined;
  };
  const values: Record<string, DataSource | undefined> = {};
  if (site)
    for (const param of preset.params)
      if (param.kind === "source") values[param.id] = sourceOf(param);
  return presetValuesWithDefaults(preset, values);
}

/** The first thing in the way, in words. */
function issueText(
  issues: readonly CardPresetIssue[],
  { customDashboards: { presets: copy } }: AppMessages,
) {
  const [issue] = issues;
  if (!issue) return null;
  if (issue.code === "required") return copy.missing;
  if (issue.code === "invalid_card") return copy.invalidCard;
  return issue.param === "baseline" ? copy.sameSource : copy.invalidValue;
}

interface GalleryProps {
  readonly catalog: SourceCatalog;
  readonly selection: CanvasCardSelection;
  /** The site a preset starts on; empty when the viewer has none. */
  readonly site: string;
  /** Whether using a preset discards work, which is asked about first. */
  readonly replaces: boolean;
  readonly locale: Locale;
  readonly messages: AppMessages;
  readonly onUse: (card: DashboardCardV2, size: CardSize) => void;
}

/** A picked preset: its settings beside the card they make. */
function PresetSettings({
  preset,
  onBack,
  ...props
}: GalleryProps & {
  readonly preset: CardPresetDefinition;
  readonly onBack: () => void;
}) {
  const { catalog, selection, site, replaces, locale, messages, onUse } = props;
  const copy = messages.customDashboards.presets;
  const { title, description } = cardPresetText(preset.id, messages);
  const [answers, setAnswers] = useState(() =>
    startingValues(preset, site, catalog),
  );
  const [confirming, setConfirming] = useState(false);
  const back = useRef<HTMLButtonElement>(null);
  const confirm = useRef<HTMLButtonElement>(null);
  useEffect(() => back.current?.focus(), []);
  const values = useMemo(
    () => presetValuesWithDefaults(preset, answers),
    [answers, preset],
  );
  const built = useMemo(
    () =>
      instantiateCardPreset(preset, values, { title, source: catalog.label }),
    [catalog.label, preset, title, values],
  );
  // While something is missing, a stand-in takes its place in the picture.
  const shown = useMemo(() => {
    if (built.ok) return built;
    const wrong = new Set(
      checkPresetValues(preset, values).map(({ param }) => param),
    );
    const given = Object.entries(values).filter(([id]) => !wrong.has(id));
    const result = instantiateCardPreset(
      preset,
      { ...samplePresetAnswers(preset), ...Object.fromEntries(given) },
      { title, source: catalog.label },
    );
    return result.ok ? result : null;
  }, [built, catalog.label, preset, title, values]);
  const problem = built.ok ? null : issueText(built.issues, messages);
  const use = () => {
    if (built.ok) onUse(built.card, built.size);
  };
  return (
    <>
      <ResponsiveDialogBody className="grid content-start gap-6 p-4 sm:p-6 lg:grid-cols-2">
        <section className="min-w-0 space-y-4">
          <div className="space-y-1">
            <Button
              ref={back}
              type="button"
              size="sm"
              variant="ghost"
              className="-ml-2"
              onClick={onBack}
            >
              <RiArrowLeftLine data-icon="inline-start" />
              {copy.back}
            </Button>
            <h3 className="text-base font-medium">{title}</h3>
            <p className="text-sm text-muted-foreground">{description}</p>
          </div>
          <CardPresetForm
            preset={preset}
            values={values}
            catalog={catalog}
            selection={selection}
            locale={locale}
            messages={messages}
            onChange={setAnswers}
          />
        </section>
        <section
          aria-label={messages.customDashboards.editor.preview}
          className="min-w-0 space-y-2"
        >
          <div className="flex min-h-64 items-center justify-center border border-border bg-muted/20 p-4">
            {shown ? (
              <div className="w-full">
                <CardPresetPreview
                  card={shown.card}
                  size={shown.size}
                  name={title}
                  sourceLabel={catalog.label}
                  locale={locale}
                  messages={messages}
                />
              </div>
            ) : null}
          </div>
          <p className="text-xs text-muted-foreground">{copy.sample}</p>
        </section>
      </ResponsiveDialogBody>
      <ResponsiveDialogFooter className="shrink-0 items-center border-t p-4 sm:p-6">
        <p
          role="status"
          className="min-w-0 text-xs text-muted-foreground sm:mr-auto"
        >
          {problem}
        </p>
        <Button
          ref={confirm}
          type="button"
          disabled={!built.ok}
          onClick={() => (replaces ? setConfirming(true) : use())}
        >
          <RiCheckLine data-icon="inline-start" />
          {copy.use}
        </Button>
      </ResponsiveDialogFooter>
      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogContent
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            confirm.current?.focus();
          }}
        >
          <AlertDialogHeader>
            <AlertDialogTitle>{copy.replaceTitle}</AlertDialogTitle>
            <AlertDialogDescription>
              {copy.replaceDescription}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>
              {messages.customDashboards.actions.cancel}
            </AlertDialogCancel>
            <AlertDialogAction onClick={use}>
              {copy.replaceConfirm}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

function GalleryContent({
  picked,
  onPick,
  ...props
}: GalleryProps & {
  readonly picked: CardPresetDefinition | null;
  readonly onPick: (preset: CardPresetDefinition | null) => void;
}) {
  const { locale, messages } = props;
  const copy = messages.customDashboards.presets;
  const [view, setView] = useState<View>("featured");
  const [search, setSearch] = useState("");
  const list = useRef<HTMLUListElement>(null);
  const found = useMemo(
    () => findPresets(view, search, locale, messages),
    [locale, messages, search, view],
  );
  // Coming back from a preset returns to the tile it was opened from.
  const last = useRef<string | null>(null);
  useEffect(() => {
    if (picked) last.current = picked.id;
    else if (last.current)
      list.current
        ?.querySelector<HTMLElement>(`[data-card-preset="${last.current}"]`)
        ?.focus();
  }, [picked]);
  const viewLabel = (id: View) =>
    id === "featured" || id === "all" ? copy[id] : copy.categories[id];
  return (
    <>
      {picked ? (
        <PresetSettings
          key={picked.id}
          {...props}
          preset={picked}
          onBack={() => onPick(null)}
        />
      ) : null}
      {/* Kept while a preset is open, with its search and place in the list. */}
      <div hidden={Boolean(picked)} className="contents [&[hidden]]:hidden">
        <div className="flex shrink-0 flex-col gap-3 border-b px-4 py-3 sm:px-6 lg:flex-row lg:items-center">
          <div className="-mx-1 min-w-0 flex-1 overflow-x-auto px-1">
            <Tabs
              value={search.trim() ? "" : view}
              onValueChange={(next) => {
                const chosen = VIEWS.find((id) => id === next);
                if (!chosen) return;
                setSearch("");
                setView(chosen);
              }}
            >
              <TabsList aria-label={copy.title}>
                {VIEWS.map((id) => (
                  <TabsTrigger key={id} value={id}>
                    {viewLabel(id)}
                  </TabsTrigger>
                ))}
              </TabsList>
            </Tabs>
          </div>
          <div className="relative shrink-0 lg:w-56">
            <RiSearchLine
              aria-hidden
              className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground"
            />
            <Input
              type="search"
              value={search}
              aria-label={copy.search}
              placeholder={copy.search}
              className="pl-8"
              onChange={(event) => setSearch(event.target.value)}
            />
          </div>
        </div>
        <ResponsiveDialogBody className="p-4 sm:p-6">
          <p role="status" className="mb-3 text-xs text-muted-foreground">
            {formatI18nTemplate(copy.count, { count: found.length })}
          </p>
          {found.length ? (
            <ul
              ref={list}
              className="columns-1 gap-3 sm:columns-2 lg:columns-3 xl:columns-4"
            >
              {found.map((preset) => (
                <PresetTile
                  key={preset.id}
                  preset={preset}
                  locale={locale}
                  messages={messages}
                  onPick={() => onPick(preset)}
                />
              ))}
            </ul>
          ) : (
            <div className="flex flex-col items-center gap-3 py-16 text-sm text-muted-foreground">
              <p>{copy.noResults}</p>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => setSearch("")}
              >
                {copy.clearSearch}
              </Button>
            </div>
          )}
        </ResponsiveDialogBody>
      </div>
    </>
  );
}

/**
 * Card presets to browse by topic or by words. Picking one asks only what it
 * needs, then hands over an ordinary card; closing at any point changes
 * nothing. The gallery itself reads no figures, only the lists of events,
 * goals and funnels that a preset asks to choose from.
 */
export function CardPresetGallery({
  open,
  onOpenChange,
  ...props
}: GalleryProps & {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const copy = props.messages.customDashboards.presets;
  const [picked, setPicked] = useState<CardPresetDefinition | null>(null);
  const opener = useRef<Element | null>(null);
  const change = (next: boolean) => {
    if (!next) setPicked(null);
    onOpenChange(next);
  };
  return (
    <ResponsiveDialog open={open} onOpenChange={change}>
      <ResponsiveDialogContent
        className="flex flex-col gap-0 overflow-hidden p-0"
        desktopClassName="h-[min(860px,calc(100dvh-2rem))] max-h-[min(860px,calc(100dvh-2rem))] max-w-[min(80rem,calc(100vw-3rem))]"
        drawerClassName="h-[85dvh] max-h-[85dvh]"
        onOpenAutoFocus={() => {
          opener.current = document.activeElement;
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (opener.current instanceof HTMLElement) opener.current.focus();
        }}
        onEscapeKeyDown={(event) => {
          // Escape goes back one step before it closes the gallery.
          if (!picked) return;
          event.preventDefault();
          setPicked(null);
        }}
      >
        <div className="shrink-0 border-b p-4 sm:p-6">
          <ResponsiveDialogHeader>
            <ResponsiveDialogTitle icon={RiLayoutMasonryLine}>
              {copy.title}
            </ResponsiveDialogTitle>
            <ResponsiveDialogDescription>
              {copy.description}
            </ResponsiveDialogDescription>
          </ResponsiveDialogHeader>
        </div>
        <GalleryContent
          {...props}
          picked={picked}
          onPick={setPicked}
          onUse={(card, size) => {
            change(false);
            props.onUse(card, size);
          }}
        />
      </ResponsiveDialogContent>
    </ResponsiveDialog>
  );
}
