import { type ComponentType, type ReactNode, useEffect, useState } from "react";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import {
  ResponsiveDialog,
  ResponsiveDialogBody,
  ResponsiveDialogContent,
  ResponsiveDialogDescription,
  ResponsiveDialogFooter,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
} from "@insightflare/ui/responsive-dialog";
import { VerticalScrollMask } from "@insightflare/ui/vertical-scroll-mask";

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
  section,
  children,
}: {
  readonly title: string;
  readonly divided?: boolean;
  readonly action?: ReactNode;
  /** Lets the editor bring this section into view for a located problem. */
  readonly section?: string;
  readonly children: ReactNode;
}) {
  return (
    <section className="scroll-mt-4 space-y-4" data-editor-section={section}>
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

type Pane = "configure" | "preview";

type PaneLayout = "one" | "two" | "three";
const TWO_COLUMNS = "(min-width: 1024px)";
const THREE_COLUMNS = "(min-width: 1280px)";

function currentPaneLayout(withRail: boolean): PaneLayout {
  if (typeof window === "undefined") return "one";
  if (withRail && window.matchMedia(THREE_COLUMNS).matches) return "three";
  return window.matchMedia(TWO_COLUMNS).matches ? "two" : "one";
}

/** How many columns the editor shows at the current window width. */
function usePaneLayout(withRail: boolean): PaneLayout {
  const [layout, setLayout] = useState(() => currentPaneLayout(withRail));
  useEffect(() => {
    const queries = [TWO_COLUMNS, THREE_COLUMNS].map((query) =>
      window.matchMedia(query),
    );
    const update = () => setLayout(currentPaneLayout(withRail));
    update();
    for (const query of queries) query.addEventListener("change", update);
    return () => {
      for (const query of queries) query.removeEventListener("change", update);
    };
  }, [withRail]);
  return layout;
}

/** One column that scrolls on its own, with the project scrollbar and masks. */
function PaneColumn({
  as: Tag = "div",
  label,
  divided = false,
  className,
  children,
}: {
  /** Draws the rule between this column and the one before it. */
  readonly divided?: boolean;
  readonly as?: "div" | "nav" | "section";
  readonly label?: string;
  readonly className?: string;
  readonly children: ReactNode;
}) {
  return (
    <Tag
      aria-label={label}
      className={cn("flex min-h-0 min-w-0 flex-col", divided && "border-l")}
    >
      {/* The masks reach 1px past the column; clip them off the header and footer rules. */}
      <VerticalScrollMask
        className="flex-1 overflow-hidden"
        contentClassName={className}
      >
        {children}
      </VerticalScrollMask>
    </Tag>
  );
}

/**
 * The card editors' shared frame, matching the widget and notification rule
 * editors: fixed header and footer, with the form on the left and the
 * preview on the right, each scrolling on its own. Narrow screens show one
 * pane at a time with a switch pinned above the body.
 */
export function CardEditorFrame({
  open,
  onOpenChange,
  icon,
  title,
  description,
  headerAside,
  labels,
  rail,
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
  /**
   * A third column before the form (the card editor's chart types). Wide
   * screens show three columns; narrower ones put it above the form.
   */
  readonly rail?: ReactNode;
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
        className="flex flex-col gap-0 overflow-hidden p-0"
        desktopClassName={cn(
          // A fixed height, so switching charts does not resize the dialog.
          "h-[min(900px,calc(100dvh-1rem))] max-h-[min(900px,calc(100dvh-1rem))]",
          rail ? "max-w-[min(90rem,calc(100vw-2rem))]" : "max-w-6xl",
        )}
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
        <FramePanes
          labels={labels}
          rail={rail}
          configure={configure}
          preview={preview}
        />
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
  rail,
  configure,
  preview,
}: {
  readonly labels: { readonly configure: string; readonly preview: string };
  readonly rail?: ReactNode;
  readonly configure: ReactNode;
  readonly preview: ReactNode;
}) {
  // Lives inside the dialog content so each opening starts on the form.
  const [pane, setPane] = useState<Pane>("configure");
  const layout = usePaneLayout(Boolean(rail));
  return (
    <>
      {layout === "one" ? (
        <div className="shrink-0 border-b px-4 py-2">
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
      ) : null}
      {layout === "one" ? (
        <ResponsiveDialogBody className="space-y-5 p-4 sm:p-6">
          {pane === "configure" ? (
            <>
              {rail ? <nav aria-label={labels.configure}>{rail}</nav> : null}
              {configure}
            </>
          ) : (
            <section aria-label={labels.preview} className="space-y-4">
              {preview}
            </section>
          )}
        </ResponsiveDialogBody>
      ) : (
        // Each column scrolls on its own between the fixed header and footer:
        // two columns scroll the chart types with the form, three give them
        // a column of their own.
        <ResponsiveDialogBody
          scrollable={false}
          className={cn(
            "grid grid-rows-[minmax(0,1fr)]",
            layout === "three"
              ? "grid-cols-[13rem_minmax(0,1fr)_minmax(0,1fr)]"
              : "grid-cols-[minmax(0,1fr)_minmax(0,1fr)]",
          )}
        >
          {layout === "three" ? (
            <>
              {/* The chart list keeps its search in place and scrolls its
                  own list, so it is not one more scrolling column. */}
              <nav
                aria-label={labels.configure}
                className="flex min-h-0 min-w-0 flex-col"
              >
                {rail}
              </nav>
              <PaneColumn divided className="space-y-5 p-6">
                {configure}
              </PaneColumn>
            </>
          ) : (
            <PaneColumn className="space-y-5 p-6">
              {rail ? <nav aria-label={labels.configure}>{rail}</nav> : null}
              {configure}
            </PaneColumn>
          )}
          <PaneColumn
            as="section"
            label={labels.preview}
            className="space-y-4 p-6"
            divided
          >
            {preview}
          </PaneColumn>
        </ResponsiveDialogBody>
      )}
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
  transitionKey,
  notes,
  children,
}: {
  readonly label: string;
  readonly meta?: ReactNode;
  readonly action?: ReactNode;
  readonly size: CardSize;
  /** Marks the card as showing an older version while a newer one loads. */
  readonly dimmed?: boolean;
  /**
   * Names what the card shows (its chart, state and size): when it changes
   * the card fades from the old to the new while the box eases to its size.
   */
  readonly transitionKey?: string;
  readonly notes?: ReactNode;
  readonly children: ReactNode;
}) {
  const box = cardPreviewBox(size);
  return (
    <>
      <div className="flex min-w-0 items-center justify-between gap-3">
        <h3 className="text-sm font-medium">{label}</h3>
        <div className="flex min-w-0 items-center gap-2">
          <AutoTransition
            as="span"
            transitionKey={typeof meta === "string" ? meta : "meta"}
            initial={false}
            duration={0.16}
            className="truncate text-xs text-muted-foreground"
          >
            {meta ?? null}
          </AutoTransition>
          {action}
        </div>
      </div>
      {/* The resizer clips to its measured height; the 1px inset keeps the
          box border inside it when that height is fractional. The outer
          block keeps the column's spacing, which the negative margin would
          otherwise cancel. */}
      <div>
        <AutoResizer initial={false} duration={0.2} className="-m-px">
          <div className="p-px">
            <div className="flex min-h-64 items-center justify-center overflow-auto border border-border bg-muted/20 p-4">
              <AutoTransition
                transitionKey={transitionKey ?? size}
                initial={false}
                duration={0.16}
                type="fade"
                presenceMode="wait"
                className="flex w-full min-w-0 justify-center"
              >
                <div
                  key={transitionKey ?? size}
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
              </AutoTransition>
            </div>
          </div>
        </AutoResizer>
      </div>
      {notes ? (
        <AutoResizer initial={false} duration={0.2}>
          <div className="space-y-2">{notes}</div>
        </AutoResizer>
      ) : null}
    </>
  );
}
