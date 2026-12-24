import { memo, useCallback, useMemo } from "react";
import { SankeyChart } from "@insightflare/product-ui/charts";
import { ShareBreakdownView } from "@insightflare/product-ui/sharing";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@insightflare/ui/card";
import { RiRouteLine } from "@remixicon/react";

import type {
  AttributionPathGroup,
  AttributionPathReport,
  PathBucket,
} from "@/lib/attribution/paths";
import type { AttributionDimension } from "@/lib/attribution/report";
import { numberFormat } from "@/lib/dashboard/format";
import {
  formatMinorAmount,
  formatRatio,
} from "@/lib/dashboard-api/client/revenue-format";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";

import { useValuePresentation } from "./attribution-values";
import { createPathDiagram } from "./path-diagram";
import { PathTable } from "./path-table";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** Without a second session there is no way from one to the next. */
const hasJourneys = (group: AttributionPathGroup | undefined) =>
  Boolean(
    group?.sessions.some(({ from, conversions }) => from > 1 && conversions),
  );

/** Light to deep, because the groups have an order. */
const rampColor = (index: number, count: number) =>
  `color-mix(in oklab, var(--color-chart-5) ${Math.round((index / Math.max(1, count - 1)) * 100)}%, var(--color-chart-1))`;

/** What visitors did before they converted: the way, its length and time. */
export const AttributionPaths = memo(function AttributionPaths({
  locale,
  messages,
  report,
  previousReport,
  comparisonLabel,
  loading,
  failed,
  colors,
  load,
  requestKey,
  currency,
  exponent,
  enabled,
}: {
  readonly locale: Locale;
  readonly messages: AppMessages;
  /** By channel. */
  readonly report: AttributionPathReport | undefined;
  /** Of the comparison period, if there is a comparable one. */
  readonly previousReport: AttributionPathReport | undefined;
  readonly comparisonLabel: string;
  readonly loading: boolean;
  readonly failed: boolean;
  /** The channels of the trend chart, in its order. */
  readonly colors: ReadonlyMap<string, string>;
  readonly load: (
    dimension: AttributionDimension,
  ) => Promise<AttributionPathReport>;
  readonly requestKey: string;
  /** Null for conversions without an amount. */
  readonly currency: string | null;
  readonly exponent: number;
  readonly enabled: boolean;
}) {
  const labels = messages.attribution;
  const purchases = currency !== null;
  const conversionsLabel = purchases
    ? messages.revenue.orders
    : labels.conversions;
  const attributedLabel = purchases
    ? labels.attributedOrders
    : labels.attributedConversions;
  const present = useValuePresentation("channel", locale, messages);
  const group = report?.groups.find((item) => item.currency === currency);
  const attributed = group?.attributed ?? 0;

  const diagram = useMemo(() => {
    const { last, second, third, fourth, earlier } = labels.pathSteps;
    return createPathDiagram(
      group?.flows ?? [],
      colors,
      {
        channel: (value) => present(value).label,
        other: labels.otherChannels,
        earlier,
        conversion: labels.conversion,
        position: (position) =>
          [last, second, third, fourth, earlier][position - 1] ?? "",
      },
      (conversions, gross) => [
        {
          label: formatI18nTemplate(labels.shareOf, { total: attributedLabel }),
          value: formatRatio(attributed ? conversions / attributed : 0, locale),
        },
        ...(purchases
          ? [
              {
                label: messages.revenue.gross,
                value: formatMinorAmount(String(gross), exponent, locale),
              },
            ]
          : []),
      ],
    );
  }, [
    attributed,
    attributedLabel,
    colors,
    exponent,
    group,
    labels,
    locale,
    messages,
    present,
    purchases,
  ]);
  const formatValue = useCallback(
    (value: number) => numberFormat(locale, value),
    [locale],
  );

  const sessionsLabel = ({ from, to }: PathBucket) => {
    if (to === null)
      return formatI18nTemplate(labels.sessionCount, { count: `${from}+` });
    if (from === 1) return labels.oneSession;
    return formatI18nTemplate(labels.sessionCount, {
      count: to - from > 1 ? `${from}–${to - 1}` : from,
    });
  };
  const delayLabel = ({ from, to }: PathBucket) => {
    if (to === null)
      return formatI18nTemplate(labels.daysOrMore, { days: from / DAY_MS });
    if (from === 0) return labels.withinHour;
    if (from === HOUR_MS) return labels.withinDay;
    return formatI18nTemplate(labels.daysRange, {
      from: from / DAY_MS,
      to: to / DAY_MS,
    });
  };
  const previousGroup = previousReport?.groups.find(
    (item) => item.currency === currency,
  );
  const distributions = [
    { key: "sessions", title: labels.sessionsTitle, label: sessionsLabel },
    { key: "delays", title: labels.delaysTitle, label: delayLabel },
  ] as const;

  // Known to have nothing to show; until then, the chart shows its state.
  const single = report !== undefined && !hasJourneys(group);
  return (
    <div>
      <AutoResizer initial={false} duration={0.2}>
        <AutoTransition
          initial={false}
          duration={0.15}
          transitionKey={single ? "single" : group ? "journeys" : "pending"}
        >
          {single ? null : (
            <div className="space-y-6 pb-6">
              <Card>
                <CardHeader className="space-y-1">
                  <CardTitle className="inline-flex items-center gap-2">
                    <RiRouteLine className="size-4" />
                    {labels.pathsTitle}
                  </CardTitle>
                  <p className="text-xs text-muted-foreground">
                    {labels.pathsDescription}
                  </p>
                </CardHeader>
                <CardContent>
                  <SankeyChart
                    {...diagram}
                    ariaLabel={labels.pathsTitle}
                    valueLabel={conversionsLabel}
                    formatValue={formatValue}
                    loading={loading}
                    loadingLabel={messages.common.loading}
                    emptyLabel={
                      failed ? labels.loadFailed : messages.common.noData
                    }
                  />
                </CardContent>
              </Card>
              {failed && !group ? null : (
                <div className="grid gap-4">
                  {distributions.map(({ key, title, label }) => {
                    const itemsOf = (from: AttributionPathGroup | undefined) =>
                      (from?.[key] ?? []).map((bucket, index, all) => ({
                        key: String(bucket.from),
                        label: label(bucket),
                        value: bucket.conversions,
                        color: rampColor(index, all.length),
                      }));
                    return (
                      <ShareBreakdownView
                        key={key}
                        title={title}
                        items={itemsOf(group)}
                        comparisonItems={
                          previousReport && itemsOf(previousGroup)
                        }
                        comparisonLabel={comparisonLabel}
                        maxItems={6}
                        locale={locale}
                        valueLabel={attributedLabel}
                        loading={!group}
                        emptyLabel={messages.common.noData}
                      />
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </AutoTransition>
      </AutoResizer>
      <section className="space-y-3">
        <div className="space-y-1">
          <h2 className="text-sm font-medium tracking-tight">
            {labels.commonPathsTitle}
          </h2>
          <AutoTransition
            initial={false}
            duration={0.15}
            transitionKey={single && attributed ? "single" : "journeys"}
          >
            <p className="text-xs text-muted-foreground">
              {single && attributed
                ? labels.singleSession
                : labels.commonPathsDescription}
            </p>
          </AutoTransition>
        </div>
        <PathTable
          locale={locale}
          messages={messages}
          load={load}
          requestKey={requestKey}
          currency={currency}
          exponent={exponent}
          enabled={enabled}
        />
      </section>
    </div>
  );
});
