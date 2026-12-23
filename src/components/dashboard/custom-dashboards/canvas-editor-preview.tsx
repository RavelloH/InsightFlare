import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@insightflare/ui/button";
import { RiRefreshLine } from "@remixicon/react";

import type { CanvasCardSelection } from "@/lib/custom-dashboards/client/api";
import { canvasCardReadIdentity } from "@/lib/custom-dashboards/contract/canvas-http";
import {
  type DashboardCardV2,
  dashboardCardV2Schema,
  type DashboardConfigV2,
  type PrivateCanvasPreviewCard,
} from "@/lib/custom-dashboards/contract/config-v2";
import type {
  CardSize,
  LayoutColumnCount,
} from "@/lib/custom-dashboards/contract/sizes";
import { putCanvasCard } from "@/lib/custom-dashboards/editor/canvas-draft";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";

import { canvasCardReads, useCanvasCardData } from "./canvas-card";
import { nameCanvasSites, relabelCanvasDatasets } from "./canvas-column-labels";
import { type Copy, SizeChoice } from "./canvas-editor-fields";
import { Reveal } from "./canvas-editor-motion";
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
  siteNames,
  locale,
  copy,
}: {
  readonly open: boolean;
  readonly card: DashboardCardV2;
  readonly size: CardSize;
  readonly config: DashboardConfigV2;
  readonly columns: LayoutColumnCount;
  readonly host: CanvasReadHost;
  readonly selection: CanvasCardSelection;
  readonly siteNames: ReadonlyMap<string, string>;
  readonly locale: Locale;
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
  const datasets = useMemo(
    () =>
      nameCanvasSites(
        relabelCanvasDatasets(shownCard, read.data?.datasets ?? [], locale),
        siteNames,
      ),
    [shownCard, read.data?.datasets, locale, siteNames],
  );
  const reference = useMemo(
    () =>
      nameCanvasSites(
        relabelCanvasDatasets(
          shownCard,
          read.data?.referenceDatasets ?? [],
          locale,
        ),
        siteNames,
      ),
    [shownCard, read.data?.referenceDatasets, locale, siteNames],
  );
  const status = !canvasCardReads(shownCard)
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
    datasets,
    reference,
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
  seriesLabels,
  emptyNotice,
  notes,
  copy,
}: {
  readonly state: Omit<CanvasEditorPreviewState, "card"> & {
    readonly card: PrivateCanvasPreviewCard;
  };
  readonly size: CardSize;
  readonly title: string;
  readonly locale: Locale;
  readonly messages: AppMessages;
  readonly seriesLabels: Parameters<typeof CanvasRender>[0]["seriesLabels"];
  readonly notes: ReactNode;
  readonly emptyNotice?: string;
  readonly copy: Copy;
}) {
  const dashboardCopy = messages.customDashboards;
  const { read } = state;
  const visual = state.card.visualization;
  return (
    <CardEditorPreview
      label={dashboardCopy.editor.preview}
      meta={dashboardCopy.sizes[size]}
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
      transitionKey={[
        visual.mode === "preset" ? visual.presetId : "spec",
        state.status,
        size,
      ].join(":")}
      notes={notes}
    >
      <CanvasRender
        visual={visual}
        datasets={state.datasets}
        reference={state.reference}
        title={title}
        size={size}
        locale={locale}
        messages={messages}
        seriesLabels={seriesLabels}
        status={state.status}
        note={state.note}
        emptyNotice={emptyNotice}
      />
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
