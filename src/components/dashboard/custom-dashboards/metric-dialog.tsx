import { useId, useState } from "react";
import { Button } from "@insightflare/ui/button";
import {
  ResponsiveDialog,
  ResponsiveDialogBody,
  ResponsiveDialogContent,
  ResponsiveDialogDescription,
  ResponsiveDialogFooter,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
} from "@insightflare/ui/responsive-dialog";
import { RiFunctionLine } from "@remixicon/react";
import { useQuery } from "@tanstack/react-query";

import { readGuidedFields } from "@/lib/custom-dashboards/client/custom-analyses";
import type { CanvasCardSelection } from "@/lib/custom-dashboards/contract/canvas-http";
import type { DashboardCardV2 } from "@/lib/custom-dashboards/contract/config-v2";
import type { CardSize } from "@/lib/custom-dashboards/contract/sizes";
import { newEditorId } from "@/lib/custom-dashboards/editor/draft";
import { withMetricCards } from "@/lib/custom-dashboards/editor/metric-cards";
import type {
  GuidedField,
  GuidedFields,
} from "@/lib/custom-dashboards/presets/guided";
import {
  metricLabels,
  metricProblemText,
} from "@/lib/custom-dashboards/presets/metric-text";
import {
  compileMetric,
  type Metric,
  type MetricCard,
} from "@/lib/custom-dashboards/presets/metrics";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import {
  eventKey,
  parseEventKey,
} from "@/lib/edge/analytics/contract/event-identity";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";

import { EventPicker } from "./canvas-event-pickers";
import { presetResourceWindow } from "./card-preset-form";
import { EMPTY_METRIC, MetricForm } from "./metric-form";

export type CompiledMetric = Extract<MetricCard, { ok: true }>["card"];

const DAY = 86_400_000;

/** What an event holds, of at most the last 30 days before the window ends. */
export const guidedFieldsQuery = (
  viewer: string,
  siteId: string,
  eventKey: string,
  window: TimeWindow,
) => ({
  queryKey: [
    "analysis-guided-fields",
    viewer,
    siteId,
    eventKey,
    window.from,
    window.to,
    window.timeZone,
  ],
  queryFn: ({ signal }: { signal: AbortSignal }): Promise<GuidedFields> =>
    readGuidedFields(
      siteId,
      eventKey,
      { ...window, from: Math.max(window.from, window.to - 30 * DAY) },
      signal,
    ),
  enabled: Boolean(eventKey),
  staleTime: 60_000,
});

/** Writes out one figure and hands over the card made from it. */
export function MetricDialog({
  open,
  onOpenChange,
  viewer,
  siteId,
  event,
  selection,
  locale,
  messages,
  onAdd,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly viewer: string;
  readonly siteId: string;
  /** The event it is about; without one, the reader picks it here. */
  readonly event?: string;
  readonly selection: CanvasCardSelection;
  readonly locale: Locale;
  readonly messages: AppMessages;
  /** Receives the card as it was made, and as a canvas keeps it. */
  readonly onAdd: (
    metric: CompiledMetric,
    placed: { readonly card: DashboardCardV2; readonly size: CardSize },
  ) => void;
}) {
  const copy = messages.customAnalyses.metric;
  const status = useId();
  const [picked, setPicked] = useState("");
  const [metric, setMetric] = useState<Metric>(EMPTY_METRIC);
  const [typed, setTyped] = useState<readonly GuidedField[]>([]);
  const chosen = event ?? picked;
  const read = useQuery({
    ...guidedFieldsQuery(
      viewer,
      siteId,
      chosen,
      presetResourceWindow(selection),
    ),
    enabled: open && Boolean(chosen),
  });
  const fields = read.data && [...read.data.fields, ...typed];
  const compiled =
    fields &&
    compileMetric({
      siteId,
      eventKey: chosen,
      fields,
      metric,
      labels: metricLabels(metric, copy),
    });
  // A card that the contract refuses is told apart before it is added.
  const place = (card: CompiledMetric) => {
    const config = withMetricCards(siteId, null, [card]);
    return (
      config && { card: config.cards[0]!, size: config.layout.items[0]!.size }
    );
  };
  const card = compiled?.ok && place(compiled.card) ? compiled.card : null;
  const reset = () => {
    setMetric(EMPTY_METRIC);
    setTyped([]);
  };
  return (
    <ResponsiveDialog open={open} onOpenChange={onOpenChange}>
      <ResponsiveDialogContent desktopClassName="max-w-2xl">
        <ResponsiveDialogHeader>
          <ResponsiveDialogTitle icon={RiFunctionLine}>
            {copy.add}
          </ResponsiveDialogTitle>
          <ResponsiveDialogDescription>
            {copy.description}
          </ResponsiveDialogDescription>
        </ResponsiveDialogHeader>
        <ResponsiveDialogBody className="space-y-5">
          {event === undefined && (
            <div className="flex flex-wrap items-center gap-2">
              <EventPicker
                siteId={siteId}
                locale={locale}
                chosen={[]}
                onPick={(target) => {
                  setPicked(
                    parseEventKey(target) ? target : eventKey(target, false),
                  );
                  reset();
                }}
              />
              {picked && (
                <span className="min-w-0 truncate text-sm">
                  {parseEventKey(picked)?.name}
                </span>
              )}
            </div>
          )}
          {fields ? (
            <MetricForm
              key={chosen}
              eventKey={chosen}
              fields={fields}
              context={read.data.context}
              metric={metric}
              messages={messages}
              onChange={setMetric}
              onField={(field) => {
                // What was read of a field counts for more than what is typed.
                if (read.data.fields.some(({ path }) => path === field.path))
                  return;
                setTyped((current) => [
                  ...current.filter(({ path }) => path !== field.path),
                  field,
                ]);
              }}
            />
          ) : (
            chosen && (
              <div className="flex flex-wrap items-center gap-3">
                <p role="status" className="text-sm text-muted-foreground">
                  {read.isError
                    ? messages.customAnalyses.catalog.unavailable
                    : messages.common.loading}
                </p>
                {read.isError && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={read.isFetching}
                    onClick={() => void read.refetch()}
                  >
                    {messages.customDashboards.presets.retry}
                  </Button>
                )}
              </div>
            )
          )}
        </ResponsiveDialogBody>
        <ResponsiveDialogFooter>
          <p
            id={status}
            role="status"
            className="min-w-0 flex-1 text-xs wrap-break-word text-muted-foreground"
          >
            {card
              ? card.title
              : compiled
                ? compiled.ok
                  ? messages.customAnalyses.guided.failures.card
                  : metricProblemText(compiled.problem, copy)
                : ""}
          </p>
          <Button
            type="button"
            disabled={!card}
            aria-describedby={status}
            onClick={() => {
              if (!card) return;
              const added = { ...card, id: newEditorId("card_") };
              onAdd(added, place(added)!);
              reset();
              onOpenChange(false);
            }}
          >
            {copy.submit}
          </Button>
        </ResponsiveDialogFooter>
      </ResponsiveDialogContent>
    </ResponsiveDialog>
  );
}
