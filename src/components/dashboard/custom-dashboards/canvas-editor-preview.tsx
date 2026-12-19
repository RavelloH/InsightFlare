import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Button } from "@insightflare/ui/button";
import { RiRefreshLine } from "@remixicon/react";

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
import { putCanvasCard } from "@/lib/custom-dashboards/editor/canvas-draft";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";

import { useCanvasCardData } from "./canvas-card";
import { relabelCanvasDatasets } from "./canvas-column-labels";
import { type Copy, SizeChoice } from "./canvas-editor-fields";
import { Reveal } from "./canvas-editor-motion";
import { projectCanvasPresentation } from "./canvas-legacy-history";
import type { CanvasReadHost } from "./canvas-read-host";
import { CanvasRender } from "./canvas-render";
import { CardEditorPreview } from "./card-editor-frame";

/** How long the preview waits after the last edit before reading again. */
export const CANVAS_PREVIEW_DELAY_MS = 450;

/**
 * The editor's live preview: a short pause after the last edit, then the
 * card reads again; the first preview after opening starts at once. Until a
 * changed query reads again, the preview keeps showing the version its data
 * belongs to; style and mapping edits show at once.
 */
export function useCanvasEditorPreview({
  open,
  card,
  size,
  config,
  columns,
  host,
  selection,
  locale,
  legacy,
  copy,
}: {
  readonly open: boolean;
  readonly card: DashboardCardV2;
  readonly size: CardSize;
  readonly config: DashboardConfigV2;
  readonly columns: LayoutColumnCount;
  readonly host: CanvasReadHost;
  readonly selection: CanvasCardSelection;
  readonly locale: Locale;
  readonly legacy: boolean;
  readonly copy: Copy;
}) {
  const [preview, setPreview] = useState<{
    config: DashboardConfigV2;
    card: DashboardCardV2;
  } | null>(null);
  // True while the latest edit does not validate; the preview then keeps the
  // last version that did.
  const [invalid, setInvalid] = useState(false);
  const started = useRef(false);
  // The layout is only context for the read; its identity must not restart
  // the pause after every parent render.
  const layout = useRef({ config, columns });
  layout.current = { config, columns };

  const read = useCanvasCardData({
    host,
    card: preview?.card ?? card,
    selection,
    draftConfig: preview?.config,
    enabled: Boolean(preview && open),
    forcePreview: true,
  });
  const changed = Boolean(
    preview &&
    canvasCardReadIdentity(preview.card) !== canvasCardReadIdentity(card),
  );

  useEffect(() => {
    if (!open) {
      started.current = false;
      return;
    }
    const timer = window.setTimeout(
      () => {
        started.current = true;
        const result = dashboardCardV2Schema.safeParse(card);
        if (!result.success) return setInvalid(true);
        setInvalid(false);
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
      started.current ? CANVAS_PREVIEW_DELAY_MS : 0,
    );
    return () => window.clearTimeout(timer);
  }, [open, card, size]);

  const shownCard = changed && preview ? preview.card : card;
  const chart = useMemo(
    () =>
      projectCanvasPresentation(
        shownCard,
        relabelCanvasDatasets(shownCard, read.data?.datasets ?? [], locale),
        relabelCanvasDatasets(
          shownCard,
          read.data?.referenceDatasets ?? [],
          locale,
        ),
        read.data?.legacyTrendDatasets ?? [],
        read.data?.legacyReferenceTrendDatasets ?? [],
        legacy,
      ),
    [shownCard, read.data, legacy, locale],
  );
  const status = !shownCard.queries.length
    ? "ready"
    : read.isError
      ? "error"
      : !read.data
        ? "loading"
        : read.data.status === "unavailable"
          ? "unavailable"
          : "ready";
  const note = read.data?.queries.some(
    (query) =>
      query.status === "partial" &&
      query.referenceReason === "query_budget_exceeded",
  )
    ? copy("referenceBudgetNote")
    : undefined;
  return {
    read,
    /** Whether a preview has been requested yet. */
    requested: Boolean(preview),
    /** The data shown belongs to an earlier version of the queries. */
    changed,
    invalid,
    pending: changed || (read.isFetching && Boolean(read.data)),
    card: shownCard,
    chart,
    status,
    note,
  } as const;
}

export type CanvasEditorPreviewState = ReturnType<
  typeof useCanvasEditorPreview
>;

/** The preview column: the card as it will look, with hints and its size. */
export function EditorPreviewPane({
  state,
  size,
  title,
  locale,
  messages,
  legacy,
  legacySourceLabels,
  notes,
  copy,
}: {
  readonly state: CanvasEditorPreviewState;
  readonly size: CardSize;
  readonly title: string;
  readonly locale: Locale;
  readonly messages: AppMessages;
  readonly legacy: boolean;
  readonly legacySourceLabels: Parameters<
    typeof CanvasRender
  >[0]["legacySourceLabels"];
  readonly notes: ReactNode;
  readonly copy: Copy;
}) {
  const legacyCopy = messages.customDashboards;
  const { read, chart } = state;
  return (
    <CardEditorPreview
      label={legacyCopy.editor.preview}
      meta={legacyCopy.sizes[size]}
      action={
        state.card.queries.length ? (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={!state.requested || read.isFetching}
            onClick={() => void read.refetch()}
          >
            <RiRefreshLine data-icon="inline-start" />
            {copy("refreshData")}
          </Button>
        ) : null
      }
      size={size}
      dimmed={state.pending}
      notes={notes}
    >
      <AutoTransition
        transitionKey={
          chart.visual.mode === "preset" ? chart.visual.presetId : "spec"
        }
        initial={false}
        duration={0.16}
        type="fade"
        presenceMode="wait"
        className="h-full"
      >
        <CanvasRender
          visual={chart.visual}
          datasets={chart.datasets}
          reference={chart.reference}
          title={title}
          size={size}
          locale={locale}
          messages={messages}
          legacy={legacy}
          legacySourceLabels={legacySourceLabels}
          status={state.status}
          note={state.note}
        />
      </AutoTransition>
    </CardEditorPreview>
  );
}

/** The size picker, with a note when the chart cannot use the current one. */
export function EditorSizeChoice({
  size,
  allowed,
  labels,
  label,
  onChange,
  copy,
}: {
  readonly size: CardSize;
  readonly allowed: readonly CardSize[];
  readonly labels: Record<CardSize, string>;
  readonly label: string;
  readonly onChange: (size: CardSize) => void;
  readonly copy: Copy;
}) {
  const fits = allowed.includes(size);
  return (
    <>
      <div data-editor-section="size" className="scroll-mt-4">
        <SizeChoice
          sizes={fits ? allowed : [...allowed, size]}
          value={size}
          labels={labels}
          label={label}
          onChange={onChange}
        />
      </div>
      <Reveal id={fits ? "fits" : "no-fit"} empty={fits} pull="-mt-2">
        {!fits ? (
          <p className="text-xs text-muted-foreground">{copy("replaceSize")}</p>
        ) : null}
      </Reveal>
    </>
  );
}
