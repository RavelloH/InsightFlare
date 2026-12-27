import { useMemo } from "react";
import {
  ChangeBarChart,
  MetricAreaChart,
} from "@insightflare/product-ui/charts";
import { RiCheckLine, RiCloseLine, RiSparkling2Line } from "@remixicon/react";

import type { Locale } from "@/lib/i18n/config";
import type { NotificationTone } from "@/lib/notifications/chart-image";
import type {
  NotificationDetail,
  NotificationDirection,
  NotificationFigure,
  NotificationInsightDetail,
  NotificationPicture,
  NotificationRanking,
} from "@/lib/notifications/detail";
import { NOTIFICATION_EMAIL_MESSAGES } from "@/lib/notifications/email-i18n";
import { cn } from "@/lib/utils";

const TONE_COLORS: Record<NotificationTone, string> = {
  neutral: "var(--color-primary)",
  positive: "var(--color-metric-positive)",
  negative: "var(--color-metric-negative)",
  warning: "var(--color-warning-indicator)",
};
const DIRECTION_CLASSES: Record<NotificationDirection, string> = {
  positive: "text-metric-positive",
  negative: "text-metric-negative",
  neutral: "text-muted-foreground",
};

/** What a message says, laid out for its kind. */
export function NotificationDetailView({
  detail,
  locale,
}: {
  readonly detail: NotificationDetail;
  readonly locale: Locale;
}) {
  const { content, lead, figures, note, picture, conditions } = detail;
  const { overview, rankings, insights, more } = detail;
  const { common, report } = NOTIFICATION_EMAIL_MESSAGES[locale];
  return (
    <div className="space-y-5">
      {/* The summary is in the row already. */}
      {lead && !content.summary.startsWith(lead) ? (
        <p className="break-words whitespace-pre-line">{lead}</p>
      ) : null}
      {overview.length > 0 ? (
        <section className="space-y-2">
          <h3 className="flex items-center gap-1.5 font-medium text-foreground">
            <RiSparkling2Line aria-hidden className="size-3.5" />
            {report.overview}
          </h3>
          <ul className="space-y-1 text-sm text-foreground">
            {overview.map((sentence) => (
              <li key={sentence} className="break-words">
                {sentence}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {figures.length > 0 || picture ? (
        <div
          className={cn(
            "grid gap-x-10 gap-y-5",
            figures.length > 0 &&
              picture &&
              "lg:grid-cols-[minmax(9rem,13rem)_minmax(0,1fr)]",
          )}
        >
          {figures.length > 0 ? (
            <div className="space-y-3">
              <dl
                className={cn(
                  "flex flex-wrap gap-x-10 gap-y-3",
                  picture && "lg:flex-col",
                )}
              >
                {figures.map((figure) => (
                  <Figure key={figure.label} {...figure} />
                ))}
              </dl>
              {note ? <p>{note}</p> : null}
            </div>
          ) : null}
          {picture ? <Picture picture={picture} locale={locale} /> : null}
        </div>
      ) : null}
      {conditions.length > 0 ? (
        <section className="space-y-2">
          <h3 className="font-medium text-foreground">{common.conditions}</h3>
          <ul className="space-y-1.5">
            {conditions.map(({ text, met }) => {
              const Icon = met ? RiCheckLine : RiCloseLine;
              return (
                <li key={text} className="flex items-start gap-2">
                  <Icon
                    role="img"
                    aria-label={met ? common.met : common.notMet}
                    className={cn("mt-0.5 size-3.5", met && "text-foreground")}
                  />
                  <span
                    className={cn(
                      "min-w-0 break-words",
                      met && "text-foreground",
                    )}
                  >
                    {text}
                  </span>
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}
      {rankings.length > 0 ? (
        <div className="grid gap-5 md:grid-cols-2">
          {rankings.map((ranking) => (
            <Ranking key={ranking.title} {...ranking} />
          ))}
        </div>
      ) : null}
      {insights.length > 0 ? (
        <div className="grid gap-x-8 gap-y-5 md:grid-cols-2">
          {insights.flatMap(({ siteId, site, items }) =>
            items.map((item) => (
              <Insight
                key={`${siteId}:${item.key}`}
                item={item}
                locale={locale}
                site={site}
              />
            )),
          )}
        </div>
      ) : null}
      {more ? <p>{more}</p> : null}
    </div>
  );
}

function Figure({ label, value, change }: NotificationFigure) {
  return (
    <div className="min-w-0">
      <dt>{label}</dt>
      <dd className="flex flex-wrap items-baseline gap-x-2">
        <span className="text-xl font-medium break-words text-foreground tabular-nums">
          {value}
        </span>
        {change ? (
          <span
            className={cn(
              "text-sm font-medium tabular-nums",
              DIRECTION_CLASSES[change.direction],
            )}
          >
            {change.text}
          </span>
        ) : null}
      </dd>
    </div>
  );
}

function Ranking({ title, empty, items }: NotificationRanking) {
  return (
    <section className="min-w-0 space-y-2">
      <h3 className="font-medium text-foreground">{title}</h3>
      {items.length === 0 ? (
        <p>{empty}</p>
      ) : (
        <ol className="space-y-2">
          {items.map(({ name, value, percent, size }, index) => (
            <li key={index} className="space-y-1">
              <div className="flex justify-between gap-3">
                <span className="min-w-0 truncate text-foreground" title={name}>
                  {name}
                </span>
                <span className="shrink-0 tabular-nums">
                  <span className="text-foreground">{value}</span>
                  {percent ? ` · ${percent}` : null}
                </span>
              </div>
              <div aria-hidden className="h-1 bg-muted">
                <div
                  className="h-full bg-primary/50"
                  style={{ width: `${Math.max(1, size * 100)}%` }}
                />
              </div>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

function Insight({
  item,
  site,
  locale,
}: {
  readonly item: NotificationInsightDetail;
  readonly site: string | null;
  readonly locale: Locale;
}) {
  return (
    <article className="min-w-0 space-y-2 border-t border-foreground/10 pt-3">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 space-y-0.5">
          {site ? <p className="break-all">{site}</p> : null}
          <h4 className="text-sm font-medium break-words text-foreground">
            {item.title}
          </h4>
          <p className="break-words text-foreground">{item.numbers}</p>
          <p className="break-words">
            {[...item.labels, ...item.details].join(" · ")}
          </p>
        </div>
        <p
          className={cn(
            "shrink-0 text-lg leading-tight font-medium tabular-nums",
            DIRECTION_CLASSES[item.direction],
          )}
        >
          {item.change}
        </p>
      </div>
      {item.picture ? <Picture picture={item.picture} locale={locale} /> : null}
    </article>
  );
}

function Picture({
  picture,
  locale,
}: {
  readonly picture: NotificationPicture;
  readonly locale: Locale;
}) {
  const { chart, tone, label, caption, dashed, formatValue } = picture;
  const { kind, interval, times, values, previous, level } = chart;
  const color = TONE_COLORS[tone];
  const timeZone = chart.timeZone ?? "UTC";
  const points = useMemo(
    () =>
      times.map((time, index) => ({
        timestampMs: time * 1000,
        value: values[index] ?? null,
        changed: chart.marks?.includes(index) ?? false,
      })),
    [chart.marks, times, values],
  );
  // A line has no place for a level of its own, so it is a second line.
  const comparison = useMemo(
    () =>
      previous || level !== undefined
        ? times.map((time, index) => ({
            timestampMs: time * 1000,
            value: previous ? (previous[index] ?? null) : (level ?? null),
          }))
        : undefined,
    [level, previous, times],
  );
  const range = useMemo(
    () =>
      chart.range
        ? ([
            times[chart.range[0]]! * 1000,
            times[chart.range[1]]! * 1000,
          ] as const)
        : undefined,
    [chart.range, times],
  );
  return (
    <figure className="flex min-w-0 flex-col gap-2">
      <figcaption className="flex flex-wrap items-center gap-x-4 gap-y-1">
        <span>{caption}</span>
        {dashed ? (
          <span className="inline-flex items-center gap-1.5">
            <span
              aria-hidden
              className={cn(
                "w-4 border-t border-muted-foreground",
                kind === "bars" && "border-dashed",
              )}
            />
            {dashed}
          </span>
        ) : null}
      </figcaption>
      {/* As high as the numbers next to it, if they need more. */}
      <div className="relative min-h-32 min-w-0 flex-1">
        <div className="absolute inset-0">
          {kind === "bars" ? (
            <ChangeBarChart
              points={points}
              interval={interval}
              range={range}
              color={color}
              label={label}
              {...(level === undefined
                ? {}
                : { expected: level, expectedLabel: dashed })}
              locale={locale}
              timeZone={timeZone}
              formatValue={formatValue}
            />
          ) : (
            <MetricAreaChart
              points={points}
              {...(comparison
                ? {
                    comparisonPoints: comparison,
                    comparisonColor: "var(--color-muted-foreground)",
                    comparisonLabel: dashed,
                  }
                : {})}
              color={color}
              label={label}
              locale={locale}
              timeZone={timeZone}
              interval={interval}
              formatValue={formatValue}
              animationKey={caption}
              valueDomain={chart.total ? "data" : "zero"}
              showAxes={!chart.total}
              edgeFade={false}
            />
          )}
        </div>
      </div>
    </figure>
  );
}
