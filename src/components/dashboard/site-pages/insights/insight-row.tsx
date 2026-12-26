import { useState } from "react";
import { MetricAreaChart } from "@insightflare/product-ui/charts";
import { Badge } from "@insightflare/ui/badge";
import { Disclosure } from "@insightflare/ui/disclosure";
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
  RiArrowDownLine,
  RiArrowRightUpLine,
  RiArrowUpLine,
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
import type { InsightEvidence } from "@/lib/insights/lifecycle";

import { InsightDecision, InsightReason } from "./insight-actions";
import {
  insightChange,
  insightDayLabel,
  insightMainSource,
  insightName,
  insightNumbers,
  insightSubject,
  type InsightTextContext,
  insightTitle,
  insightValue,
  isInsightShare,
} from "./insight-text";

interface InsightRowProps {
  readonly siteId: string;
  readonly item: InsightItem;
  readonly isNew: boolean;
  readonly canManage: boolean;
  /** Where several sites are listed together. */
  readonly siteName?: string;
  readonly text: InsightTextContext;
  readonly onView: (signal: InsightEvidence, timeZone: string) => void;
}

/** One change in a line; opening it shows how it was found. */
export function InsightRow({
  siteId,
  item,
  isNew,
  canManage,
  siteName,
  text,
  onView,
}: InsightRowProps) {
  const [open, setOpen] = useState(false);
  const { messages } = text;
  const copy = messages.insights;
  const lead = item.signals[0]!;
  const source = insightMainSource(item);
  const days = item.lastDay - item.startDay + 1;
  const isMore = lead.value > lead.expected;
  const Icon = isMore ? RiArrowUpLine : RiArrowDownLine;
  const status = item.handling
    ? copy.handling[item.handling]
    : item.status === "trend"
      ? null
      : item.family === "stopped" && item.status === "level"
        ? copy.status.stopped
        : copy.status[item.status];
  const facts = [
    siteName,
    insightNumbers(lead, text),
    source &&
      formatI18nTemplate(copy.mainSource, { name: insightName(source, text) }),
    // Sums of 7 days do not tell how long it lasted.
    !item.weekly &&
      item.status !== "trend" &&
      days > 1 &&
      formatI18nTemplate(copy.lasted, { count: days }),
  ].filter(Boolean);

  return (
    <Disclosure
      border={false}
      open={open}
      onOpenChange={setOpen}
      className="border-t border-foreground/10 px-4 first:border-t-0"
      title={
        <span className="flex min-w-0 items-start gap-3">
          <Icon
            aria-hidden
            className={
              item.direction === "up"
                ? "mt-0.5 size-4 shrink-0 text-metric-positive"
                : "mt-0.5 size-4 shrink-0 text-metric-negative"
            }
          />
          <span className="min-w-0 flex-1 space-y-1">
            <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="min-w-0 break-words text-sm">
                {insightTitle(item, text)}
              </span>
              {isNew ? <Badge>{copy.new}</Badge> : null}
              {item.important && !item.handling ? (
                <Badge variant="destructive">{copy.important}</Badge>
              ) : null}
              {item.automated ? (
                <Badge variant="outline">{copy.automated}</Badge>
              ) : null}
              {status ? <Badge variant="secondary">{status}</Badge> : null}
            </span>
            <span className="block break-words font-normal text-muted-foreground">
              {facts.join(" · ")}
            </span>
          </span>
        </span>
      }
      contentClassName="space-y-6 pt-1 pb-6 sm:pl-7"
    >
      <InsightDetails
        siteId={siteId}
        item={item}
        canManage={canManage}
        text={text}
        onView={onView}
      />
    </Disclosure>
  );
}

function InsightDetails({
  siteId,
  item,
  canManage,
  text,
  onView,
}: Omit<InsightRowProps, "isNew" | "siteName">) {
  const { locale, messages } = text;
  const copy = messages.insights.detail;
  const { timeZone } = item;
  const detail = useQuery({
    queryKey: insightKeys.detail(siteId, item),
    queryFn: ({ signal }) => fetchInsightDetail(siteId, item.id, signal),
    placeholderData: keepPreviousData,
  });
  const canAnnotate = useSiteAnnotationAccess()?.siteId === siteId;
  const { annotations } = useSiteChartAnnotations(siteId, {
    from: insightDayStartMs(item.startDay - 1, timeZone),
    to: insightDayStartMs(item.lastDay + 2, timeZone),
  });

  return (
    <>
      {detail.isPending ? (
        <div className="flex h-40 items-center justify-center">
          <Spinner className="size-5" aria-label={messages.common.loading} />
        </div>
      ) : detail.isError ? (
        <p role="alert">{copy.loadFailed}</p>
      ) : (
        <InsightChart item={item} series={detail.data.series} text={text} />
      )}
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
                <TableCell className="min-w-48 break-all whitespace-normal text-foreground">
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
      {detail.data && item.status !== "trend" ? (
        <DetailSection title={copy.course}>
          <InsightCourse
            isStopped={item.family === "stopped"}
            changes={detail.data.changes}
            text={text}
          />
        </DetailSection>
      ) : null}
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
  readonly children: React.ReactNode;
}) {
  return (
    <section className="space-y-2">
      <h3 className="font-medium text-foreground">{title}</h3>
      {children}
    </section>
  );
}

function InsightChart({
  item,
  series,
  text,
}: {
  readonly item: InsightItem;
  readonly series: InsightDetail["series"];
  readonly text: InsightTextContext;
}) {
  const { locale, messages } = text;
  const copy = messages.insights.detail;
  const lead = item.signals[0]!;
  const subject = insightSubject(lead, text);
  const points = series.map(({ day, value }) => ({
    timestampMs: insightDayStartMs(day, item.timeZone),
    value,
  }));
  if (points.filter(({ value }) => value !== null).length < 2)
    return <p>{copy.noChart}</p>;
  return (
    <DetailSection title={formatI18nTemplate(copy.chart, { subject })}>
      <div className="h-40">
        <MetricAreaChart
          points={points}
          color="var(--color-chart-1)"
          locale={locale}
          timeZone={item.timeZone}
          interval="day"
          label={subject}
          formatValue={(value) => insightValue(lead.metric, value, locale)}
          animationKey={item.id}
          valueDomain={
            isInsightShare(lead.metric) || lead.metric === "duration"
              ? "data"
              : "zero"
          }
          edgeFade={false}
          showAxes
        />
      </div>
    </DetailSection>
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
