import { useMemo } from "react";
import { Spinner } from "@insightflare/ui/spinner";
import { RiArrowDownLine, RiArrowUpLine } from "@remixicon/react";
import { useQuery } from "@tanstack/react-query";

import type {
  DashboardCard,
  Slot,
} from "@/lib/custom-dashboards/contract/config";
import {
  changeTone,
  dataDefinition,
  relativeChange,
} from "@/lib/custom-dashboards/contract/definitions";
import type { CardSize } from "@/lib/custom-dashboards/contract/sizes";
import {
  isTrafficDefinition,
  projectTraffic,
} from "@/lib/custom-dashboards/query/traffic";
import { FILTER_DOCUMENT_VERSION } from "@/lib/filter-contract";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { cn } from "@/lib/utils";

import { siteOverviewQueryOptions, useBindingContext } from "./card-data";
import { CardShell } from "./card-shell";
import { definitionLabel, formatDefinitionValue } from "./format";
import type { SourceCatalog } from "./source-catalog";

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
  slot,
  locale,
  messages,
  showComparison,
  showSource,
  catalog,
}: {
  readonly slot: Slot;
  readonly locale: Locale;
  readonly messages: AppMessages;
  readonly showComparison: boolean;
  readonly showSource: boolean;
  readonly catalog: SourceCatalog;
}) {
  const copy = messages.customDashboards;
  const binding = slot.bindings[0];
  const definitionId = slot.type?.definitionId ?? "";
  const definition = dataDefinition(definitionId);
  const context = useBindingContext(binding)();
  const supported = Boolean(
    context.siteId && isTrafficDefinition(definitionId),
  );
  const query = useQuery(
    siteOverviewQueryOptions(
      context.siteId ?? "",
      context.window,
      context.effective.ok
        ? context.effective.filters
        : { version: FILTER_DOCUMENT_VERSION, root: null },
      context.queryReady && supported && context.effective.ok,
    ),
  );
  const series = useMemo(
    () => (query.data ? projectTraffic(definitionId, query.data) : null),
    [definitionId, query.data],
  );
  const change =
    showComparison && series
      ? relativeChange(series.value, series.reference)
      : null;
  const tone = changeTone(change, definition?.polarity ?? "neutral");
  const label =
    binding?.label ||
    definitionLabel(copy.definitions as Record<string, string>, definitionId);
  return (
    <li className="flex min-h-0 flex-1 items-center justify-between gap-2 border-b border-border/60 last:border-0">
      <span className="min-w-0 truncate text-xs text-muted-foreground">
        {label}
        {showSource && binding ? (
          <span className="ml-1 text-muted-foreground/70">
            · {catalog.label(binding.source)}
          </span>
        ) : null}
      </span>
      <span className="flex shrink-0 items-baseline gap-1.5">
        {!supported || query.isError || !context.effective.ok ? (
          <span className="text-xs text-muted-foreground">—</span>
        ) : query.isPending ? (
          <Spinner className="size-3.5" />
        ) : (
          <>
            <span className="font-mono text-sm font-semibold tabular-nums">
              {series?.value == null
                ? "—"
                : formatDefinitionValue(locale, definition, series.value)}
            </span>
            {change !== null ? (
              <span
                className={cn(
                  "inline-flex items-center font-mono text-[11px] tabular-nums",
                  tone === "positive" && "text-emerald-600",
                  tone === "negative" && "text-rose-600",
                  tone === "neutral" && "text-muted-foreground",
                )}
              >
                {change >= 0 ? (
                  <RiArrowUpLine className="size-3" aria-hidden />
                ) : (
                  <RiArrowDownLine className="size-3" aria-hidden />
                )}
                {`${Math.abs(change * 100).toFixed(1)}%`}
              </span>
            ) : null}
          </>
        )}
      </span>
    </li>
  );
}

export function MetricListCard({
  card,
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
    >
      <ul className="flex h-full min-h-0 flex-col px-3 pb-1">
        {slots.map(([key, slot]) => (
          <MetricRow
            key={key}
            slot={slot}
            locale={locale}
            messages={messages}
            showComparison={showComparison}
            showSource={sources.size > 1}
            catalog={catalog}
          />
        ))}
      </ul>
    </CardShell>
  );
}
