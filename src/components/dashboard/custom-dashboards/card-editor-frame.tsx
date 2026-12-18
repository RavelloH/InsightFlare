import { type ComponentType, type ReactNode, useId, useState } from "react";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { Field, FieldLabel } from "@insightflare/ui/field";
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
  CARD_SIZE_SPANS,
  type CardSize,
} from "@/lib/custom-dashboards/contract/sizes";
import { cn } from "@/lib/utils";

/** One dashboard cell in the editor preview, in CSS pixels. */
export const CARD_PREVIEW_CELL = 184;
export const CARD_PREVIEW_GAP = 12;

export function cardPreviewBox(size: CardSize) {
  const span = CARD_SIZE_SPANS[size];
  return {
    width:
      span.columns * CARD_PREVIEW_CELL + (span.columns - 1) * CARD_PREVIEW_GAP,
    height: span.rows * CARD_PREVIEW_CELL + (span.rows - 1) * CARD_PREVIEW_GAP,
  };
}

/** A titled form section, as in the notification rule editor. */
export function FormSection({
  title,
  divided = true,
  action,
  children,
}: {
  readonly title: string;
  readonly divided?: boolean;
  readonly action?: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <section className="space-y-4">
      {divided ? <hr className="border-border" /> : null}
      {action ? (
        <div className="flex min-w-0 items-center justify-between gap-3">
          <h3 className="text-sm font-medium">{title}</h3>
          {action}
        </div>
      ) : (
        <h3 className="text-sm font-medium">{title}</h3>
      )}
      {children}
    </section>
  );
}

/**
 * Card size as a row of tiles, each drawing its shape on a 2×2 grid, so the
 * choice reads at a glance instead of from a list of names.
 */
export function CardSizeTiles({
  label,
  sizes,
  value,
  sizeLabels,
  onChange,
}: {
  readonly label: string;
  readonly sizes: readonly CardSize[];
  readonly value: CardSize;
  readonly sizeLabels: Readonly<Record<CardSize, string>>;
  readonly onChange: (size: CardSize) => void;
}) {
  const labelId = useId();
  return (
    <Field>
      <FieldLabel id={labelId}>{label}</FieldLabel>
      <div
        role="radiogroup"
        aria-labelledby={labelId}
        className="flex flex-wrap gap-2"
      >
        {sizes.map((item) => {
          const shape = CARD_SIZE_SPANS[item];
          const selected = value === item;
          return (
            <button
              key={item}
              type="button"
              role="radio"
              aria-checked={selected}
              onClick={() => onChange(item)}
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
                    selected ? "bg-primary" : "bg-muted-foreground/50",
                  )}
                  style={{
                    gridColumn: `span ${shape.columns}`,
                    gridRow: `span ${shape.rows}`,
                  }}
                />
              </span>
              {sizeLabels[item]}
            </button>
          );
        })}
      </div>
    </Field>
  );
}

type Pane = "configure" | "preview";

/**
 * The card editors' shared frame, matching the widget and notification rule
 * editors: fixed header and footer, one scrolling body with the form on the
 * left and a sticky preview on the right. Narrow screens show one pane at a
 * time with a switch pinned above the body.
 */
export function CardEditorFrame({
  open,
  onOpenChange,
  icon,
  title,
  description,
  headerAside,
  labels,
  configure,
  preview,
  footer,
  footerStart,
  notice,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly icon: ComponentType<{ className?: string }>;
  readonly title: ReactNode;
  readonly description: ReactNode;
  /** Shown beside the title on wide screens and under it on narrow ones. */
  readonly headerAside?: ReactNode;
  readonly labels: { readonly configure: string; readonly preview: string };
  readonly configure: ReactNode;
  readonly preview: ReactNode;
  readonly footer: ReactNode;
  /** A secondary action kept apart from cancel and submit. */
  readonly footerStart?: ReactNode;
  /**
   * Problems that stop the submit. It sits above the footer, outside the
   * panes, so it shows whichever pane is open on a narrow screen.
   */
  readonly notice?: ReactNode;
}) {
  return (
    <ResponsiveDialog open={open} onOpenChange={onOpenChange}>
      <ResponsiveDialogContent
        className="flex flex-col overflow-hidden p-0"
        desktopClassName="max-h-[min(860px,calc(100dvh-1rem))] max-w-6xl"
        drawerClassName="h-[85dvh] max-h-[85dvh]"
      >
        <div className="shrink-0 border-b p-4 sm:p-6">
          <div className="flex min-w-0 flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
            <ResponsiveDialogHeader className="min-w-0">
              <ResponsiveDialogTitle icon={icon}>{title}</ResponsiveDialogTitle>
              <ResponsiveDialogDescription>
                {description}
              </ResponsiveDialogDescription>
            </ResponsiveDialogHeader>
            {headerAside ? (
              // lg:mr-8 keeps the control clear of the dialog's close button.
              <div className="flex shrink-0 justify-center lg:mr-8 lg:justify-end">
                {headerAside}
              </div>
            ) : null}
          </div>
        </div>
        <FramePanes labels={labels} configure={configure} preview={preview} />
        {notice ? (
          <div className="max-h-40 shrink-0 overflow-y-auto border-t px-4 py-3 sm:px-6">
            {notice}
          </div>
        ) : null}
        <ResponsiveDialogFooter className="shrink-0 border-t p-4 sm:p-6">
          {footerStart ? (
            <div className="flex sm:mr-auto">{footerStart}</div>
          ) : null}
          {footer}
        </ResponsiveDialogFooter>
      </ResponsiveDialogContent>
    </ResponsiveDialog>
  );
}

function FramePanes({
  labels,
  configure,
  preview,
}: {
  readonly labels: { readonly configure: string; readonly preview: string };
  readonly configure: ReactNode;
  readonly preview: ReactNode;
}) {
  // Lives inside the dialog content so each opening starts on the form.
  const [pane, setPane] = useState<Pane>("configure");
  return (
    <>
      <div className="shrink-0 border-b px-4 py-2 lg:hidden">
        <div
          role="tablist"
          aria-label={labels.preview}
          className="grid grid-cols-2 border border-border p-0.5"
        >
          {(["configure", "preview"] as const).map((item) => (
            <button
              key={item}
              type="button"
              role="tab"
              aria-selected={pane === item}
              onClick={() => setPane(item)}
              className={cn(
                "h-7 text-xs transition-colors",
                pane === item
                  ? "bg-muted font-medium text-foreground"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              {item === "configure" ? labels.configure : labels.preview}
            </button>
          ))}
        </div>
      </div>
      <ResponsiveDialogBody className="flex-1 p-4 sm:p-6">
        <div className="grid min-w-0 gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
          <div
            className={cn(
              "min-w-0 space-y-5",
              pane === "preview" && "hidden lg:block",
            )}
          >
            {configure}
          </div>
          <section
            aria-label={labels.preview}
            className={cn(
              "min-w-0 space-y-4 lg:sticky lg:top-0 lg:self-start lg:border-l lg:pl-5",
              pane === "configure" && "hidden lg:block",
            )}
          >
            {preview}
          </section>
        </div>
      </ResponsiveDialogBody>
    </>
  );
}

/**
 * The preview column's content: a heading, the card at its real cell size
 * where it fits (narrower screens keep its proportions) and notes under it.
 */
export function CardEditorPreview({
  label,
  meta,
  action,
  size,
  dimmed = false,
  notes,
  children,
}: {
  readonly label: string;
  readonly meta?: ReactNode;
  readonly action?: ReactNode;
  readonly size: CardSize;
  /** Marks the card as showing an older version while a newer one loads. */
  readonly dimmed?: boolean;
  readonly notes?: ReactNode;
  readonly children: ReactNode;
}) {
  const box = cardPreviewBox(size);
  return (
    <>
      <div className="flex min-w-0 items-center justify-between gap-3">
        <h3 className="text-sm font-medium">{label}</h3>
        <div className="flex min-w-0 items-center gap-2">
          {meta ? (
            <span className="truncate text-xs text-muted-foreground">
              {meta}
            </span>
          ) : null}
          {action}
        </div>
      </div>
      <AutoResizer initial={false} duration={0.2}>
        <div className="flex min-h-64 items-center justify-center overflow-auto border border-border bg-muted/20 p-4">
          <div
            data-card-editor-preview
            aria-busy={dimmed || undefined}
            className={cn(
              "transition-opacity duration-200",
              dimmed && "opacity-60",
            )}
            style={{
              width: `min(100%, ${box.width}px)`,
              aspectRatio: `${box.width} / ${box.height}`,
            }}
          >
            {children}
          </div>
        </div>
        {notes ? <div className="space-y-2 pt-4">{notes}</div> : null}
      </AutoResizer>
    </>
  );
}
