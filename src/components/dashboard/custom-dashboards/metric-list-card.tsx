import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Spinner } from "@insightflare/ui/spinner";
import { RiArrowDownLine, RiArrowUpLine } from "@remixicon/react";

import { CALCULATED_DEFINITION_ID } from "@/lib/custom-dashboards/calc/formula";
import type {
  DashboardCard,
  Slot,
} from "@/lib/custom-dashboards/contract/config";
import {
  changeTone,
  isFlatChange,
  relativeChange,
} from "@/lib/custom-dashboards/contract/definitions";
import type { CardSize } from "@/lib/custom-dashboards/contract/sizes";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { cn } from "@/lib/utils";

import { useCalculatedSeries } from "./calc-data";
import { useGoalName, withGoalName } from "./card-data";
import { CardShell } from "./card-shell";
import { definitionLabel } from "./format";
import { useHeaderComparison } from "./header-comparison";
import { HoverHint } from "./hover-hint";
import { formatSignedChange } from "./metric-card";
import { useValuePresentation } from "./metric-card";
import { useScalarSeries } from "./scalar-data";
import { bindingSourcesInScope, type SourceCatalog } from "./source-catalog";

/** metric-list keeps independent repeatable slots: metric-1 … metric-6. */
export function metricListSlots(card: DashboardCard): [string, Slot][] {
  return Object.entries(card.slots)
    .filter(([key]) => key.startsWith("metric-"))
    .sort(
      ([a], [b]) =>
        Number(a.slice("metric-".length)) - Number(b.slice("metric-".length)),
    );
}

function MetricRow({
  useData,
  slot,
  locale,
  messages,
  showComparison,
  showSource,
  stacked,
  catalog,
}: {
  readonly slot: Slot;
  /** One column wide: the label gets its own line above the value. */
  readonly stacked: boolean;
  readonly locale: Locale;
  readonly messages: AppMessages;
  readonly showComparison: boolean;
  readonly showSource: boolean;
  readonly catalog: SourceCatalog;
  readonly useData: typeof useScalarSeries;
}) {
  const copy = messages.customDashboards;
  const binding = slot.bindings[0];
  const definitionId = slot.type?.definitionId ?? "";
  const { definition, formatValue } = useValuePresentation(
    definitionId,
    slot.type,
    locale,
  );
  // The header Compare control shows changes against its own reference.
  const headerComparison = useHeaderComparison(messages);
  const withReference = showComparison || headerComparison.active;
  const { status, series } = useData(binding, slot.type, {
    withSeries: false,
    withReference,
  });
  const change =
    withReference && series
      ? relativeChange(series.value, series.reference)
      : null;
  const tone = changeTone(change, definition?.polarity ?? "neutral");
  const goalName = useGoalName(binding, definitionId);
  const label =
    binding?.label ||
    withGoalName(
      definitionLabel(copy.definitions as Record<string, string>, definitionId),
      goalName,
    );
  return (
    <li
      className={cn(
        "flex min-h-0 flex-1 border-b border-border/60 last:border-0",
        stacked
          ? "flex-col justify-center gap-0.5"
          : "items-center justify-between gap-2",
      )}
    >
      <span className="min-w-0 truncate text-xs text-muted-foreground">
        {label}
        {showSource && binding ? (
          <span className="ml-1 text-muted-foreground/70">
            · {catalog.label(binding.source)}
          </span>
        ) : null}
      </span>
      {/* Loading, value and failure cross-fade like the metric tiles. */}
      <AutoTransition
        as="span"
        transitionKey={status}
        type="fade"
        duration={0.18}
        initial={false}
        className="flex shrink-0 items-baseline gap-1.5"
      >
        {status === "realtime-limited" ? (
          <HoverHint content={messages.realtime.presenceUnavailable}>
            <span className="text-xs text-muted-foreground">—</span>
          </HoverHint>
        ) : status === "error" || status === "unsupported" ? (
          <span className="text-xs text-muted-foreground">—</span>
        ) : status === "loading" ? (
          <Spinner className="size-3.5" />
        ) : (
          <>
            <span
              className={cn(
                "font-mono font-semibold leading-none tracking-tight tabular-nums",
                stacked ? "text-lg" : "text-base",
              )}
            >
              {series?.value == null ? "—" : formatValue(series.value)}
            </span>
            {change !== null ? (
              <span
                className={cn(
                  "inline-flex items-center font-mono text-[11px] tabular-nums",
                  tone === "positive" && "text-metric-positive",
                  tone === "negative" && "text-metric-negative",
                  tone === "neutral" && "text-muted-foreground",
                )}
              >
                {isFlatChange(change) ? null : change > 0 ? (
                  <RiArrowUpLine className="size-3" aria-hidden />
                ) : (
                  <RiArrowDownLine className="size-3" aria-hidden />
                )}
                {formatSignedChange(change)}
              </span>
            ) : null}
          </>
        )}
      </AutoTransition>
    </li>
  );
}

export function MetricListCard({
  card,
  size,
  locale,
  messages,
  showComparison,
  catalog,
}: {
  readonly card: DashboardCard;
  readonly size: CardSize;
  readonly locale: Locale;
  readonly messages: AppMessages;
  readonly showComparison: boolean;
  readonly catalog: SourceCatalog;
}) {
  const slots = metricListSlots(card);
  const sources = new Set(
    slots.map(([, slot]) => JSON.stringify(slot.bindings[0]?.source ?? null)),
  );
  return (
    <CardShell
      title={card.title}
      status={slots.length ? "ready" : "empty"}
      messages={messages}
      note={
        slots.some(([, slot]) =>
          slot.bindings.some(
            (binding) => !bindingSourcesInScope(binding, slot, catalog),
          ),
        )
          ? messages.customDashboards.card.unavailable
          : undefined
      }
    >
      <ul className="flex h-full min-h-0 flex-col px-4 pb-1">
        {slots.map(([key, slot]) =>
          slot.bindings.some(
            (binding) => !bindingSourcesInScope(binding, slot, catalog),
          ) ? (
            <li
              key={key}
              className="flex min-h-0 flex-1 items-center justify-between gap-2 border-b border-border/60 last:border-0"
            >
              <span className="min-w-0 truncate text-xs text-muted-foreground">
                {slot.bindings[0]?.label ||
                  definitionLabel(
                    messages.customDashboards.definitions as Record<
                      string,
                      string
                    >,
                    slot.type?.definitionId ?? "",
                  )}
              </span>
              <HoverHint content={messages.customDashboards.card.unavailable}>
                <span
                  className="shrink-0 text-xs text-muted-foreground"
                  aria-label={messages.customDashboards.card.unavailable}
                >
                  {"\u2014"}
                </span>
              </HoverHint>
            </li>
          ) : (
            <MetricRow
              key={`${key}:${slot.type?.definitionId === CALCULATED_DEFINITION_ID}`}
              useData={
                slot.type?.definitionId === CALCULATED_DEFINITION_ID
                  ? useCalculatedSeries
                  : useScalarSeries
              }
              slot={slot}
              locale={locale}
              messages={messages}
              showComparison={showComparison}
              showSource={sources.size > 1}
              stacked={size !== "fat"}
              catalog={catalog}
            />
          ),
        )}
      </ul>
    </CardShell>
  );
}
