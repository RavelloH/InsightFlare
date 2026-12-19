import { type ReactNode, useEffect, useRef } from "react";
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
import { Disclosure } from "@insightflare/ui/disclosure";
import { Input } from "@insightflare/ui/input";
import { Label } from "@insightflare/ui/label";
import {
  RiAddLine,
  RiAlertLine,
  RiArrowGoBackLine,
  RiArrowGoForwardLine,
} from "@remixicon/react";

import type { DatasetColumn } from "@/lib/analytics/dataset";
import type { DashboardCardV2 } from "@/lib/custom-dashboards/contract/config-v2";
import type { RenderFamily } from "@/lib/custom-dashboards/contract/visualization-v2";
import type { Locale } from "@/lib/i18n/config";
import { formatI18nTemplate } from "@/lib/i18n/template";

import type { Copy } from "./canvas-editor-fields";
import { autoBindVisual, changeCanvasPreset } from "./canvas-editor-model";
import { Growing, Reveal, Row } from "./canvas-editor-motion";
import { FieldDisplay } from "./canvas-field-display";
import { CanvasTransformControls } from "./canvas-transform-controls";
import {
  CanvasPresetControls,
  CanvasSpecControls,
  makeCanvasSpec,
} from "./canvas-visual-controls";
import { FormSection } from "./card-editor-frame";
import type { SourceCatalog } from "./source-catalog";

type Visual = DashboardCardV2["visualization"];
type Field = { readonly datasetId: string; readonly column: DatasetColumn };

/** Which form section a problem path belongs to. */
export function editorSectionOf(path: readonly PropertyKey[]) {
  const at = path[0] === "visualization" ? path.slice(1) : path;
  return at[0] === "queries"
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
}

/** Brings a form section into view and focuses its first control. */
export function focusEditorSection(section: string) {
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
}

/**
 * Ctrl/Cmd+Enter applies; Ctrl/Cmd+Z and Shift+Z (or Y) undo and redo
 * outside text fields, which keep their own undo.
 */
export function useEditorShortcuts(
  open: boolean,
  actions: {
    readonly submit: () => void;
    readonly undo: () => void;
    readonly redo: () => void;
  },
) {
  const submitRef = useRef(actions.submit);
  submitRef.current = actions.submit;
  const { undo, redo } = actions;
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
}

/** Undo, redo and what the last removal took with it. */
export function EditorHistoryBar({
  canUndo,
  canRedo,
  onUndo,
  onRedo,
  status,
  copy,
}: {
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  readonly onUndo: () => void;
  readonly onRedo: () => void;
  readonly status: string | null;
  readonly copy: Copy;
}) {
  return (
    <div className="flex min-w-0 items-center gap-1">
      <Button
        type="button"
        size="icon-sm"
        variant="ghost"
        disabled={!canUndo}
        aria-label={copy("undo")}
        title={`${copy("undo")} (Ctrl+Z)`}
        onClick={onUndo}
      >
        <RiArrowGoBackLine />
      </Button>
      <Button
        type="button"
        size="icon-sm"
        variant="ghost"
        disabled={!canRedo}
        aria-label={copy("redo")}
        title={`${copy("redo")} (Ctrl+Shift+Z)`}
        onClick={onRedo}
      >
        <RiArrowGoForwardLine />
      </Button>
      {status ? (
        <p
          role="status"
          className="ml-2 min-w-0 truncate text-xs text-muted-foreground"
        >
          {status}
        </p>
      ) : null}
    </div>
  );
}

/** The card's data: the main query, then the collapsible pipeline. */
export function DataSection({
  card,
  presetId,
  canAddQuery,
  pipelineOpen,
  onPipelineOpenChange,
  renderQuery,
  onAddQuery,
  fields,
  locale,
  catalog,
  datasetLabel,
  onTransformsChange,
  onCardChange,
  copy,
}: {
  readonly card: DashboardCardV2;
  readonly presetId: string | undefined;
  readonly canAddQuery: boolean;
  readonly pipelineOpen: boolean;
  readonly onPipelineOpenChange: (open: boolean) => void;
  readonly renderQuery: (
    query: DashboardCardV2["queries"][number],
    index: number,
  ) => ReactNode;
  readonly onAddQuery: () => void;
  readonly fields: readonly Field[];
  readonly locale: Locale;
  readonly catalog: SourceCatalog;
  readonly datasetLabel: (id: string) => string;
  readonly onTransformsChange: (
    transforms: DashboardCardV2["transforms"],
  ) => void;
  readonly onCardChange: (card: DashboardCardV2) => void;
  readonly copy: Copy;
}) {
  return (
    <FormSection title={copy("sources")} divided={false} section="data">
      <Reveal
        id={card.queries.length ? "has-data" : "no-data"}
        empty={card.queries.length > 0}
        pull="-mt-4"
      >
        {card.queries.length ? null : (
          <p className="text-xs text-muted-foreground">
            {presetId === "text"
              ? copy("textNeedsNoData")
              : copy("previewNeedsQuery")}
          </p>
        )}
      </Reveal>
      {card.queries[0] ? renderQuery(card.queries[0], 0) : null}
      {/* Everything past the main query: more queries and the steps that
        combine them. Collapsed until wanted; the title says what is inside. */}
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
          onOpenChange={onPipelineOpenChange}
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
          {canAddQuery && card.queries.length < 32 ? (
            <div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={onAddQuery}
              >
                <RiAddLine data-icon="inline-start" />
                {copy("addQuery")}
              </Button>
            </div>
          ) : null}
          {card.queries.length ? (
            <div className="grid gap-3">
              <h4 className="text-sm font-medium">{copy("transforms")}</h4>
              <p className="-mt-2 text-xs text-muted-foreground">
                {copy("transformsHint")}
              </p>
              <CanvasTransformControls
                card={card}
                fields={fields}
                locale={locale}
                datasetLabel={datasetLabel}
                catalog={catalog}
                onChange={onTransformsChange}
                onCardChange={onCardChange}
              />
            </div>
          ) : null}
        </Disclosure>
      </div>
    </FormSection>
  );
}

/**
 * The chart's style and per-field display, then, for cartesian charts, the
 * custom layers behind a disclosure.
 */
export function StyleSections({
  visual,
  family,
  fields,
  locale,
  datasetLabel,
  onChange,
  copy,
}: {
  readonly visual: Visual;
  readonly family: RenderFamily | undefined;
  readonly fields: readonly Field[];
  readonly locale: Locale;
  readonly datasetLabel: (id: string) => string;
  readonly onChange: (visual: Visual) => void;
  readonly copy: Copy;
}) {
  const styled = visual.mode === "preset" && visual.presetId !== "text";
  return (
    <>
      <Reveal
        id={styled ? visual.presetId : "no-style"}
        empty={!styled}
        pull="-mt-5"
      >
        {styled ? (
          <FormSection title={copy("style")} section="style">
            <CanvasPresetControls
              visual={visual}
              locale={locale}
              onChange={onChange}
            />
            <FieldDisplay
              visual={visual}
              fields={fields}
              datasetLabel={datasetLabel}
              locale={locale}
              onChange={onChange}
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
                  datasetLabel={datasetLabel}
                  locale={locale}
                  onChange={onChange}
                />
                <div>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() =>
                      onChange(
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
            ) : (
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
                      if (spec) onChange(spec);
                    }}
                  >
                    {copy("showType")}
                  </Button>
                </div>
              </>
            )}
          </Disclosure>
        ) : null}
      </Reveal>
    </>
  );
}

/** Title, description and, for the text card, its text. */
export function BasicsSection({
  card,
  titlePlaceholder,
  labels,
  onCardChange,
  copy,
}: {
  readonly card: DashboardCardV2;
  readonly titlePlaceholder: string;
  readonly labels: { readonly section: string; readonly title: string };
  readonly onCardChange: (card: DashboardCardV2) => void;
  readonly copy: Copy;
}) {
  const visual = card.visualization;
  const text = visual.mode === "preset" && visual.presetId === "text";
  return (
    <FormSection title={labels.section} section="basics">
      <div className="grid gap-3 sm:grid-cols-2">
        <Label className="grid gap-1.5">
          <span>{labels.title}</span>
          <Input
            value={card.title}
            maxLength={120}
            placeholder={titlePlaceholder}
            onChange={(event) =>
              onCardChange({ ...card, title: event.target.value })
            }
          />
        </Label>
        <Label className="grid gap-1.5">
          <span>{copy("descriptionLabel")}</span>
          <Input
            value={card.description}
            maxLength={500}
            onChange={(event) =>
              onCardChange({ ...card, description: event.target.value })
            }
          />
        </Label>
      </div>
      <Reveal id={text ? "text" : "no-text"} empty={!text} pull="-mt-4">
        {text && visual.mode === "preset" ? (
          <Label className="grid gap-1.5">
            <span>{copy("text")}</span>
            <textarea
              className="min-h-28 w-full min-w-0 resize-y border border-input bg-transparent px-2.5 py-2 text-sm placeholder:text-muted-foreground focus-visible:border-ring focus-visible:outline-none dark:bg-input/30"
              value={visual.options.text ?? ""}
              onChange={(event) =>
                onCardChange({
                  ...card,
                  visualization: {
                    ...visual,
                    options: { ...visual.options, text: event.target.value },
                  },
                })
              }
            />
          </Label>
        ) : null}
      </Reveal>
    </FormSection>
  );
}

/** Asks before closing the editor with unsaved edits. */
export function DiscardChangesDialog({
  open,
  onOpenChange,
  onDiscard,
  copy,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onDiscard: () => void;
  readonly copy: Copy;
}) {
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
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
              onOpenChange(false);
              onDiscard();
            }}
          >
            <span>{copy("discardChanges")}</span>
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
