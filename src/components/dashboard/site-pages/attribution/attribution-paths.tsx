import { memo, type ReactNode, useCallback, useMemo } from "react";
import { SankeyChart } from "@insightflare/product-ui/charts";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@insightflare/ui/card";
import { RiFootprintLine, RiRouteLine, RiTimeLine } from "@remixicon/react";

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

function DistributionCard({
  icon,
  title,
  description,
  buckets,
  label,
  total,
  locale,
}: {
  readonly icon: ReactNode;
  readonly title: string;
  readonly description: string;
  readonly buckets: readonly PathBucket[];
  readonly label: (bucket: PathBucket) => string;
  readonly total: number;
  readonly locale: Locale;
}) {
  const largest = Math.max(1, ...buckets.map((item) => item.conversions));
  return (
    <Card>
      <CardHeader className="space-y-1">
        <CardTitle className="inline-flex items-center gap-2">
          {icon}
          {title}
        </CardTitle>
        <p className="text-xs text-muted-foreground">{description}</p>
      </CardHeader>
      <CardContent>
        <dl className="grid grid-cols-[auto_minmax(0,1fr)_auto_auto] items-center gap-x-3 gap-y-2 text-xs">
          {buckets.map((bucket) => (
            <div key={bucket.from} className="contents">
              <dt className="text-muted-foreground">{label(bucket)}</dt>
              <dd aria-hidden className="h-3 min-w-0">
                <div
                  className="h-full bg-[var(--color-chart-3)] transition-[width] duration-300"
                  style={{ width: `${(bucket.conversions / largest) * 100}%` }}
                />
              </dd>
              <dd className="text-right tabular-nums">
                {numberFormat(locale, bucket.conversions)}
              </dd>
              <dd className="text-right tabular-nums text-muted-foreground">
                {formatRatio(total ? bucket.conversions / total : 0, locale)}
              </dd>
            </div>
          ))}
        </dl>
      </CardContent>
    </Card>
  );
}

/** What visitors did before they converted: the way, its length and time. */
export const AttributionPaths = memo(function AttributionPaths({
  locale,
  messages,
  report,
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
        other: messages.revenue.otherSeries,
        earlier,
        conversion: labels.conversion,
        position: (position) =>
          [last, second, third, fourth, earlier][position - 1] ?? "",
      },
      (conversions, gross) => [
        {
          label: labels.share,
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

  const sessionsLabel = ({ from, to }: PathBucket) =>
    to === null ? `${from}+` : to - from > 1 ? `${from}–${to - 1}` : `${from}`;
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
  const shareIn = (buckets: readonly PathBucket[] | undefined) =>
    formatRatio(
      attributed ? (buckets?.[0]?.conversions ?? 0) / attributed : 0,
      locale,
    );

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
              {group ? (
                <div className="grid gap-6 xl:grid-cols-2">
                  <DistributionCard
                    icon={<RiFootprintLine className="size-4" />}
                    title={labels.sessionsTitle}
                    description={formatI18nTemplate(
                      labels.sessionsDescription,
                      { share: shareIn(group.sessions) },
                    )}
                    buckets={group.sessions}
                    label={sessionsLabel}
                    total={attributed}
                    locale={locale}
                  />
                  <DistributionCard
                    icon={<RiTimeLine className="size-4" />}
                    title={labels.delaysTitle}
                    description={formatI18nTemplate(labels.delaysDescription, {
                      share: shareIn(group.delays),
                    })}
                    buckets={group.delays}
                    label={delayLabel}
                    total={attributed}
                    locale={locale}
                  />
                </div>
              ) : null}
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
