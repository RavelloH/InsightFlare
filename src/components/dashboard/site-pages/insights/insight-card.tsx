import { type ReactNode, useMemo, useState } from "react";
import { ChangeBarChart } from "@insightflare/product-ui/charts";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Badge } from "@insightflare/ui/badge";
import { Card, CardHeader, CardTitle } from "@insightflare/ui/card";
import { Disclosure } from "@insightflare/ui/disclosure";
import { Skeleton } from "@insightflare/ui/skeleton";
import { Spinner } from "@insightflare/ui/spinner";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@insightflare/ui/table";
import { TableActionButton } from "@insightflare/ui/table-action-button";
import {
  type RemixiconComponentType,
  RiArrowDownLine,
  RiArrowRightUpLine,
  RiArrowUpLine,
  RiCursorLine,
  RiErrorWarningLine,
  RiFocus2Line,
  RiGlobalLine,
  RiLinksLine,
  RiLogoutBoxRLine,
  RiMegaphoneLine,
  RiPagesLine,
  RiQuestionLine,
  RiTimerLine,
  RiUserLine,
} from "@remixicon/react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";

import {
  useSiteAnnotationAccess,
  useSiteChartAnnotations,
} from "@/components/dashboard/annotations/site-annotations-context";
import {
  fetchInsightDetail,
  insightKeys,
} from "@/lib/dashboard/client/data/insights";
import { shortDateTime } from "@/lib/dashboard/format";
import { formatI18nTemplate } from "@/lib/i18n/template";
import type { InsightDetail, InsightItem } from "@/lib/insights/api";
import { insightDayStartMs } from "@/lib/insights/calendar";
import type { InsightMetric } from "@/lib/insights/detect";
import type { InsightEvidence } from "@/lib/insights/lifecycle";
import {
  insightChange,
  insightDayLabel,
  insightDayRange,
  insightMainSource,
  insightName,
  insightNumbers,
  insightSubject,
  type InsightTextContext,
  insightTitle,
  insightValue,
  isInsightShare,
} from "@/lib/insights/text";
import { cn } from "@/lib/utils";

import { InsightDecision, InsightReason } from "./insight-actions";

const METRIC_ICONS: Record<InsightMetric, RemixiconComponentType> = {
  visitors: RiUserLine,
  source: RiLinksLine,
  page: RiPagesLine,
  country: RiGlobalLine,
  campaign: RiMegaphoneLine,
  event: RiCursorLine,
  goal: RiFocus2Line,
  bounceRate: RiLogoutBoxRLine,
  duration: RiTimerLine,
  unknownCountry: RiQuestionLine,
  stopped: RiErrorWarningLine,
};
const WINDOW_DAYS = { day: 1, week: 7, month: 28 } as const;

interface InsightCardProps {
  readonly siteId: string;
  readonly item: InsightItem;
  readonly isNew: boolean;
  readonly canManage: boolean;
  /** Where several sites are listed together. */
  readonly siteName?: string;
  readonly text: InsightTextContext;
  readonly onView: (signal: InsightEvidence, timeZone: string) => void;
}

/** One change with its size and course; opening it shows how it was found. */
export function InsightCard({
  siteId,
  item,
  isNew,
  canManage,
  siteName,
  text,
  onView,
}: InsightCardProps) {
  const [open, setOpen] = useState(false);
  const { locale, messages } = text;
  const copy = messages.insights;
  const lead = item.signals[0]!;
  const source = insightMainSource(item);
  const days = item.lastDay - item.startDay + 1;
  const isPressing = item.important && !item.handling;
  const Icon = METRIC_ICONS[lead.metric];
  const Arrow = lead.value > lead.expected ? RiArrowUpLine : RiArrowDownLine;
  const title = insightTitle(item, text);
  const status = item.handling
    ? copy.handling[item.handling]
    : item.status === "trend"
      ? null
      : item.family === "stopped" && item.status === "level"
        ? copy.status.stopped
        : copy.status[item.status];
  const badges = [
    isNew && <Badge key="new">{copy.new}</Badge>,
    isPressing && (
      // Red is for bad news only.
      <Badge
        key="important"
        variant={item.direction === "up" ? "outline" : "destructive"}
        className={
          item.direction === "up"
            ? "border-success-border bg-success-surface text-success-text"
            : undefined
        }
      >
        {copy.important}
      </Badge>
    ),
    status && (
      <Badge key="status" variant="secondary">
        {status}
      </Badge>
    ),
    item.automated && (
      <Badge key="automated" variant="outline">
        {copy.automated}
      </Badge>
    ),
  ].filter(Boolean);
  const inWindow = (label: string) =>
    lead.window === "day"
      ? label
      : formatI18nTemplate(copy.detail.inWindow, {
          label,
          window: copy.windows[lead.window],
        });

  return (
    <Card
      role="group"
      aria-label={[siteName, title].filter(Boolean).join(" · ")}
      className="h-full min-w-0 gap-0 pb-0"
    >
      <CardHeader className="gap-4 pb-4">
        <div className="flex items-start justify-between gap-3">
          <div className="flex min-w-0 items-start gap-3">
            <span
              aria-hidden
              className={cn(
                "grid size-9 shrink-0 place-items-center",
                !isPressing
                  ? "bg-muted text-foreground"
                  : item.direction === "up"
                    ? "bg-success-surface text-success-text"
                    : "bg-danger-surface text-danger-text",
              )}
            >
              <Icon className="size-5" />
            </span>
            <div className="min-w-0 space-y-1">
              <CardTitle className="text-sm leading-snug break-words">
                {title}
              </CardTitle>
              <p className="text-xs break-words text-muted-foreground">
                {[siteName, insightDayRange(locale, item)]
                  .filter(Boolean)
                  .join(" · ")}
              </p>
            </div>
          </div>
          <p
            className={cn(
              "flex shrink-0 items-center gap-1 text-xl leading-tight font-medium tabular-nums",
              item.direction === "up"
                ? "text-metric-positive"
                : "text-metric-negative",
            )}
          >
            <Arrow aria-hidden className="size-4" />
            {insightChange(lead, text)}
          </p>
        </div>
        {badges.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1.5">{badges}</div>
        ) : null}
        <InsightChart item={item} text={text} />
        <dl className="grid grid-cols-1 gap-x-6 gap-y-2 border-t pt-3 text-xs sm:grid-cols-2">
          <Fact label={inWindow(copy.detail.value)}>
            {insightValue(lead.metric, lead.value, locale)}
          </Fact>
          <Fact
            label={
              lead.window === "month"
                ? copy.detail.before
                : inWindow(copy.detail.expected)
            }
          >
            {insightValue(lead.metric, lead.expected, locale)}
          </Fact>
          {source ? (
            <Fact label={copy.mainSource}>{insightName(source, text)}</Fact>
          ) : null}
          {/* Sums of 7 days do not tell how long it lasted. */}
          {!item.weekly && item.status !== "trend" && days > 1 ? (
            <Fact label={copy.lasted}>
              {formatI18nTemplate(copy.days, { count: days })}
            </Fact>
          ) : null}
        </dl>
      </CardHeader>
      <Disclosure
        title={
          <>
            <AutoTransition
              as="span"
              initial={false}
              transitionKey={open ? "open" : "closed"}
              type="fade"
              duration={0.14}
              className="inline-block"
            >
              {open ? copy.detail.hide : copy.detail.show}
            </AutoTransition>
            <span className="sr-only">
              {[siteName, title].filter(Boolean).join(" · ")}
            </span>
          </>
        }
        open={open}
        onOpenChange={setOpen}
        className="mt-auto"
        triggerClassName="px-4"
        contentClassName="space-y-5 px-4"
      >
        <InsightDetails
          siteId={siteId}
          item={item}
          canManage={canManage}
          text={text}
          onView={onView}
        />
      </Disclosure>
    </Card>
  );
}

/** Bars as high as those of an ordinary week. */
const SKELETON_BARS = [52, 60, 57, 64, 55, 38, 41];

/** Takes the place of a card that is being read. */
export function InsightCardSkeleton() {
  return (
    <Card aria-hidden className="h-full min-w-0 gap-0 pb-0">
      <CardHeader className="gap-4 pb-4">
        <div className="flex items-start justify-between gap-3">
          <div className="flex min-w-0 flex-1 items-start gap-3">
            <Skeleton className="size-9 shrink-0" />
            <div className="min-w-0 flex-1 space-y-2">
              <Skeleton className="h-4 w-3/5" />
              <Skeleton className="h-3 w-2/5" />
            </div>
          </div>
          <Skeleton className="h-6 w-20 shrink-0" />
        </div>
        <Skeleton className="h-5 w-16" />
        <div className="flex h-28 items-end gap-1 pb-5">
          {Array.from({ length: 28 }, (_, index) => (
            <Skeleton
              key={index}
              className="min-w-0 flex-1"
              style={{ height: `${SKELETON_BARS[index % 7]}%` }}
            />
          ))}
        </div>
        <div className="grid grid-cols-1 gap-x-6 gap-y-2 border-t pt-3 sm:grid-cols-2">
          <Skeleton className="h-4 w-full" />
          <Skeleton className="h-4 w-full" />
        </div>
      </CardHeader>
      <div className="mt-auto flex min-h-11 items-center border-t border-foreground/10 px-4">
        <Skeleton className="h-3 w-16" />
      </div>
    </Card>
  );
}

function Fact({
  label,
  children,
}: {
  readonly label: string;
  readonly children: ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 font-medium break-all tabular-nums">{children}</dd>
    </div>
  );
}

function InsightChart({
  item,
  text,
}: {
  readonly item: InsightItem;
  readonly text: InsightTextContext;
}) {
  const { locale, messages } = text;
  const copy = messages.insights.detail;
  const { series, timeZone, startDay, lastDay } = item;
  const lead = item.signals[0]!;
  const length = WINDOW_DAYS[lead.window];
  const isRate = isInsightShare(lead.metric) || lead.metric === "duration";
  const expected = lead.expected / (isRate ? 1 : length);
  const change = lead.value / (isRate ? 1 : length) - expected;
  // A sum of several days is named after its last one.
  const firstDay = startDay - length + 1;
  const points = useMemo(
    () =>
      series?.values.map((value, index) => {
        const day = series.first + index;
        return {
          timestampMs: insightDayStartMs(day, timeZone),
          value,
          // Usual days between two unusual ones are not part of the change.
          changed:
            day >= firstDay &&
            day <= lastDay &&
            value !== null &&
            (value - expected) / change >= 0.25,
        };
      }),
    [series, timeZone, firstDay, lastDay, expected, change],
  );
  const range = useMemo(
    () =>
      [
        insightDayStartMs(Math.max(firstDay, series?.first ?? 0), timeZone),
        insightDayStartMs(lastDay, timeZone),
      ] as const,
    [firstDay, lastDay, series, timeZone],
  );
  return (
    <div className="h-28 min-w-0">
      {points && points.length > 1 ? (
        <ChangeBarChart
          points={points}
          expected={expected}
          range={range}
          color={
            item.direction === "up"
              ? "var(--color-metric-positive)"
              : "var(--color-metric-negative)"
          }
          label={insightSubject(lead, text)}
          expectedLabel={lead.window === "month" ? copy.before : copy.expected}
          locale={locale}
          timeZone={timeZone}
          formatValue={(value) => insightValue(lead.metric, value, locale)}
        />
      ) : (
        <p className="flex h-full items-center justify-center bg-muted/40 px-4 text-center text-xs text-muted-foreground">
          {copy.noChart}
        </p>
      )}
    </div>
  );
}

function InsightDetails({
  siteId,
  item,
  canManage,
  text,
  onView,
}: Omit<InsightCardProps, "isNew" | "siteName">) {
  const { locale, messages } = text;
  const copy = messages.insights.detail;
  const { timeZone } = item;
  const detail = useQuery({
    queryKey: insightKeys.detail(siteId, item),
    queryFn: ({ signal }) => fetchInsightDetail(siteId, item.id, signal),
    placeholderData: keepPreviousData,
    enabled: item.status !== "trend",
  });
  const canAnnotate = useSiteAnnotationAccess()?.siteId === siteId;
  const { annotations } = useSiteChartAnnotations(siteId, {
    from: insightDayStartMs(item.startDay - 1, timeZone),
    to: insightDayStartMs(item.lastDay + 2, timeZone),
  });

  return (
    <>
      <DetailSection title={copy.signals}>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{copy.what}</TableHead>
              <TableHead>{copy.day}</TableHead>
              <TableHead className="text-right">{copy.value}</TableHead>
              <TableHead className="text-right">{copy.expected}</TableHead>
              <TableHead className="text-right">{copy.change}</TableHead>
              <TableHead className="w-10">
                <span className="sr-only">{copy.view}</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {item.signals.map((signal) => (
              <TableRow key={`${signal.metric}:${signal.name}`}>
                <TableCell className="min-w-36 break-all whitespace-normal text-foreground">
                  {insightSubject(signal, text)}
                </TableCell>
                <TableCell className="whitespace-nowrap">
                  {insightDayLabel(locale, signal.day)}
                  {signal.window === "day"
                    ? null
                    : ` · ${messages.insights.windows[signal.window]}`}
                </TableCell>
                <TableCell className="text-right tabular-nums text-foreground">
                  {insightValue(signal.metric, signal.value, locale)}
                </TableCell>
                <TableCell className="text-right tabular-nums">
                  {insightValue(signal.metric, signal.expected, locale)}
                </TableCell>
                <TableCell className="text-right whitespace-nowrap tabular-nums">
                  {insightChange(signal, text)}
                </TableCell>
                <TableCell>
                  <TableActionButton
                    label={copy.view}
                    onClick={() => onView(signal, timeZone)}
                  >
                    <RiArrowRightUpLine className="size-4" />
                  </TableActionButton>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </DetailSection>
      {item.status === "trend" ? null : (
        <DetailSection title={copy.course}>
          {detail.isPending ? (
            <Spinner className="size-4" aria-label={messages.common.loading} />
          ) : detail.isError ? (
            <p role="alert">{copy.loadFailed}</p>
          ) : (
            <InsightCourse
              isStopped={item.family === "stopped"}
              changes={detail.data.changes}
              text={text}
            />
          )}
        </DetailSection>
      )}
      {annotations.length > 0 ? (
        <DetailSection title={copy.annotations}>
          <ul className="space-y-1.5">
            {annotations.map((annotation) => (
              <li key={annotation.id} className="flex gap-3">
                <span className="shrink-0 tabular-nums">
                  {shortDateTime(locale, annotation.occurredAt, timeZone)}
                </span>
                <span className="min-w-0 break-words text-foreground">
                  {annotation.title}
                </span>
              </li>
            ))}
          </ul>
        </DetailSection>
      ) : null}
      {canManage && canAnnotate ? (
        <InsightReason siteId={siteId} item={item} text={text} />
      ) : null}
      <InsightDecision
        siteId={siteId}
        item={item}
        text={text}
        canManage={canManage}
      />
    </>
  );
}

function DetailSection({
  title,
  children,
}: {
  readonly title: string;
  readonly children: ReactNode;
}) {
  return (
    <section className="space-y-2">
      <h3 className="font-medium text-foreground">{title}</h3>
      {children}
    </section>
  );
}

function InsightCourse({
  isStopped,
  changes,
  text,
}: {
  readonly isStopped: boolean;
  readonly changes: InsightDetail["changes"];
  readonly text: InsightTextContext;
}) {
  const { locale, messages } = text;
  const copy = messages.insights.changes;
  return (
    <ol className="space-y-1.5">
      {changes.map(({ kind, day, lead }, index) => (
        <li key={index} className="flex gap-3">
          <span className="w-16 shrink-0 tabular-nums">
            {insightDayLabel(locale, day)}
          </span>
          <span className="min-w-0 break-words">
            <span className="text-foreground">
              {isStopped && kind === "level" ? copy.stopped : copy[kind]}
            </span>
            {lead
              ? ` · ${insightSubject(lead, text)} ${insightNumbers(lead, text)}`
              : null}
          </span>
        </li>
      ))}
    </ol>
  );
}
