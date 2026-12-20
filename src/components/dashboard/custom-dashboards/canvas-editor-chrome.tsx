import { useEffect, useRef } from "react";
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
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@insightflare/ui/tooltip";
import {
  RiAddLine,
  RiAlertLine,
  RiArrowGoBackLine,
  RiArrowGoForwardLine,
  RiCheckLine,
  RiCloseLine,
} from "@remixicon/react";

import type { Copy } from "./canvas-editor-fields";

/** Which form section a problem path belongs to. */
export function editorSectionOf(path: readonly PropertyKey[]) {
  const at = path[0] === "visualization" ? path.slice(1) : path;
  return at[0] === "queries"
    ? at[1] === 0
      ? "data"
      : "pipeline"
    : at[0] === "transforms"
      ? "pipeline"
      : at[0] === "overrides"
        ? "field-display"
        : at[0] === "layers"
          ? "layers"
          : at[0] === "bindings"
            ? "mapping"
            : at[0] === "options"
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
    <TooltipProvider>
      <div className="flex min-w-0 items-center gap-1">
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              disabled={!canUndo}
              aria-label={copy("undo")}
              aria-keyshortcuts="Control+Z"
              onClick={onUndo}
            >
              <RiArrowGoBackLine />
            </Button>
          </TooltipTrigger>
          <TooltipContent aria-hidden>
            {copy("undo")} ({"Ctrl+Z"})
          </TooltipContent>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              disabled={!canRedo}
              aria-label={copy("redo")}
              aria-keyshortcuts="Control+Shift+Z"
              onClick={onRedo}
            >
              <RiArrowGoForwardLine />
            </Button>
          </TooltipTrigger>
          <TooltipContent aria-hidden>
            {copy("redo")} ({"Ctrl+Shift+Z"})
          </TooltipContent>
        </Tooltip>
        {status ? (
          <p
            role="status"
            className="ml-2 min-w-0 truncate text-xs text-muted-foreground"
          >
            {status}
          </p>
        ) : null}
      </div>
    </TooltipProvider>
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

/** Cancel, and add or apply the card. */
export function EditorActions({
  adding,
  canApply,
  onCancel,
  onApply,
  labels,
}: {
  readonly adding: boolean;
  readonly canApply: boolean;
  readonly onCancel: () => void;
  readonly onApply: () => void;
  readonly labels: {
    readonly cancel: string;
    readonly add: string;
    readonly apply: string;
  };
}) {
  return (
    <>
      <Button type="button" variant="outline" onClick={onCancel}>
        <RiCloseLine data-icon="inline-start" />
        {labels.cancel}
      </Button>
      <Button type="button" disabled={!canApply} onClick={onApply}>
        {adding ? (
          <RiAddLine data-icon="inline-start" />
        ) : (
          <RiCheckLine data-icon="inline-start" />
        )}
        {adding ? labels.add : labels.apply}
      </Button>
    </>
  );
}
