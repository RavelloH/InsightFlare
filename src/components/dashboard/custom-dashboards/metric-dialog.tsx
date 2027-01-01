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
import { useQueries, useQuery } from "@tanstack/react-query";

import { readGuidedFields } from "@/lib/custom-dashboards/client/custom-analyses";
import type { CanvasCardSelection } from "@/lib/custom-dashboards/contract/canvas-http";
import type { DashboardCardV2 } from "@/lib/custom-dashboards/contract/config-v2";
import type { CardSize } from "@/lib/custom-dashboards/contract/sizes";
import { newEditorId } from "@/lib/custom-dashboards/editor/draft";
import { analysisOfCards } from "@/lib/custom-dashboards/editor/metric-cards";
import type {
  GuidedField,
  GuidedFields,
} from "@/lib/custom-dashboards/presets/guided";
import {
  cutText,
  metricLabels,
  metricProblemText,
} from "@/lib/custom-dashboards/presets/metric-text";
import {
  type CompiledMetric,
  compileMetric,
  type Metric,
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
import { MetricPreview } from "./metric-preview";

const DAY = 86_400_000;

/** What an event holds, of at most the last 30 days before the window ends. */
/** The latest part of a period, which is what an event is read for. */
export const guidedWindow = (window: TimeWindow): TimeWindow => ({
  ...window,
  from: Math.max(window.from, window.to - 30 * DAY),
});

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
    readGuidedFields(siteId, eventKey, guidedWindow(window), signal),
  enabled: Boolean(eventKey),
  staleTime: 60_000,
});

/** A figure with the fields that were typed for it. */
export interface WrittenMetric {
  readonly metric: Metric;
  readonly typed: readonly GuidedField[];
  /** The fields of the other events it is read from, by event. */
  readonly others?: Readonly<Record<string, readonly GuidedField[]>>;
}

/** What was read of a field counts for more than what is typed. */
const withTyped = (
  known: readonly GuidedField[],
  typed: readonly GuidedField[],
) => [
  ...known,
  ...typed.filter(({ path }) => !known.some((field) => field.path === path)),
];
/** One that is typed again takes the place of what it was. */
const withField = (typed: readonly GuidedField[], field: GuidedField) => [
  ...typed.filter(({ path }) => path !== field.path),
  field,
];

/** Writes out one figure and hands over the card made from it. */
export function MetricDialog({
  open,
  onOpenChange,
  viewer,
  siteId,
  event,
  initial,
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
  /** The figure to change; without one, a new figure is written. */
  readonly initial?: WrittenMetric;
  readonly selection: CanvasCardSelection;
  readonly locale: Locale;
  readonly messages: AppMessages;
  /** Receives the figure, and its card as a canvas keeps it. */
  readonly onAdd: (
    written: WrittenMetric,
    placed: { readonly card: DashboardCardV2; readonly size: CardSize },
  ) => void;
}) {
  const copy = messages.customAnalyses.metric;
  const status = useId();
  const [picked, setPicked] = useState("");
  const [metric, setMetric] = useState<Metric>(initial?.metric ?? EMPTY_METRIC);
  const [typed, setTyped] = useState<readonly GuidedField[]>(
    initial?.typed ?? [],
  );
  const [typedElsewhere, setTypedElsewhere] = useState(initial?.others ?? {});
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
  const fields = read.data && withTyped(read.data.fields, typed);
  const elsewhere = [
    ...new Set((metric.parts ?? []).flatMap((part) => part.event ?? [])),
  ];
  const otherReads = useQueries({
    queries: elsewhere.map((key) => ({
      ...guidedFieldsQuery(
        viewer,
        siteId,
        key,
        presetResourceWindow(selection),
      ),
      enabled: open,
    })),
  });
  const others = Object.fromEntries(
    elsewhere.flatMap((key, index) => {
      const known = otherReads[index]?.data?.fields;
      return known ? [[key, withTyped(known, typedElsewhere[key] ?? [])]] : [];
    }),
  );
  const complete = elsewhere.every((key) => others[key]);
  const compile = (counted: boolean) =>
    compileMetric({
      siteId,
      eventKey: chosen,
      fields: fields ?? [],
      metric,
      labels: metricLabels(metric, copy),
      others,
      counted,
    });
  const compiled = fields && complete && compile(false);
  // A card that the contract refuses is told apart before it is added.
  const place = (card: CompiledMetric) => {
    const config = analysisOfCards(siteId, [card]);
    return (
      config && { card: config.cards[0]!, size: config.layout.items[0]!.size }
    );
  };
  const card =
    compiled && compiled.ok && place(compiled.card) ? compiled.card : null;
  const counted = card && compile(true);
  const reset = () => {
    setMetric(EMPTY_METRIC);
    setTyped([]);
    setTypedElsewhere({});
  };
  return (
    <ResponsiveDialog open={open} onOpenChange={onOpenChange}>
      <ResponsiveDialogContent desktopClassName="max-w-2xl">
        <ResponsiveDialogHeader>
          <ResponsiveDialogTitle icon={RiFunctionLine}>
            {initial ? copy.change : copy.add}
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
          {read.data?.open && (
            <p className="text-xs text-muted-foreground">
              {messages.customAnalyses.metric.fieldsBeyond}
            </p>
          )}
          {fields ? (
            <MetricForm
              key={chosen}
              siteId={siteId}
              locale={locale}
              eventKey={chosen}
              fields={fields}
              others={others}
              context={read.data.context}
              metric={metric}
              messages={messages}
              onChange={setMetric}
              onField={(field, from) =>
                from
                  ? setTypedElsewhere((current) => ({
                      ...current,
                      [from]: withField(current[from] ?? [], field),
                    }))
                  : setTyped((current) => withField(current, field))
              }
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
          {otherReads.map(
            (other, index) =>
              other.isError && (
                <div
                  key={elsewhere[index]}
                  className="flex flex-wrap items-center gap-3"
                >
                  <p role="status" className="text-sm text-muted-foreground">
                    {messages.customAnalyses.catalog.unavailable}
                  </p>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={other.isFetching}
                    onClick={() => void other.refetch()}
                  >
                    {messages.customDashboards.presets.retry}
                  </Button>
                </div>
              ),
          )}
          {compiled && compiled.ok && compiled.cut && (
            <p role="note" className="text-xs text-muted-foreground">
              {cutText(compiled.cut, copy)}
            </p>
          )}
          {counted && counted.ok && (
            <MetricPreview
              siteId={siteId}
              viewer={viewer}
              card={counted.card}
              selection={selection}
              locale={locale}
              messages={messages}
            />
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
                  ? copy.problems.card
                  : metricProblemText(compiled.problem, copy)
                : ""}
          </p>
          <Button
            type="button"
            disabled={!card}
            aria-describedby={status}
            onClick={() => {
              if (!card) return;
              onAdd(
                {
                  metric,
                  typed,
                  ...(elsewhere.length ? { others } : {}),
                },
                place({ ...card, id: newEditorId("card_") })!,
              );
              if (!initial) reset();
              onOpenChange(false);
            }}
          >
            {initial ? messages.customDashboards.actions.save : copy.submit}
          </Button>
        </ResponsiveDialogFooter>
      </ResponsiveDialogContent>
    </ResponsiveDialog>
  );
}
