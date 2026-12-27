import { useEffect, useMemo, useState } from "react";
import { Badge } from "@insightflare/ui/badge";
import { Button } from "@insightflare/ui/button";
import { Card } from "@insightflare/ui/card";
import { Disclosure } from "@insightflare/ui/disclosure";
import {
  type RemixiconComponentType,
  RiArrowRightUpLine,
  RiExchangeLine,
  RiFileList3Line,
  RiFlagLine,
  RiLightbulbLine,
  RiMailCloseLine,
  RiNotification3Line,
  RiPulseLine,
  RiSendPlaneLine,
  RiSettings3Line,
  RiSpeedUpLine,
} from "@remixicon/react";

import { useReportingTimeZone } from "@/components/time-zone-provider";
import { intlLocale } from "@/lib/dashboard/format";
import type { NotificationMessageData } from "@/lib/dashboard-api/client/edge";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";
import { buildNotificationContent } from "@/lib/notifications/content";
import { notificationDetail } from "@/lib/notifications/detail";
import {
  notificationLinks,
  type NotificationPlaces,
} from "@/lib/notifications/links";
import {
  normalizeNotificationMessageType,
  normalizeNotificationSeverity,
  type NotificationMessageType,
  type NotificationSeverity,
} from "@/lib/notifications/message-types";
import Link from "@/lib/router";
import { cn } from "@/lib/utils";

import { NotificationDetailView } from "./notification-detail-view";

const TYPE_ICONS: Record<NotificationMessageType, RemixiconComponentType> = {
  report: RiFileList3Line,
  milestone: RiFlagLine,
  threshold: RiSpeedUpLine,
  change: RiExchangeLine,
  health: RiPulseLine,
  insight: RiLightbulbLine,
  system: RiNotification3Line,
  test: RiSendPlaneLine,
};
const SEVERITY_CLASSES: Record<NotificationSeverity, string> = {
  info: "bg-muted text-foreground",
  success: "bg-success-surface text-success-text",
  warning: "bg-warning-surface text-warning-text",
  critical: "bg-danger-surface text-danger-text",
};

interface NotificationListProps {
  readonly items: readonly NotificationMessageData[];
  readonly places: NotificationPlaces;
  readonly locale: Locale;
  readonly messages: AppMessages;
  readonly onOpen: (item: NotificationMessageData) => void;
}

const textOf = (value: unknown) =>
  typeof value === "string" ? value.trim() : "";
const statusOf = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" ? (value as Record<string, unknown>) : {};
const labelOf = (labels: Record<string, string>, value: string) =>
  labels[value] ?? value;

/** All messages by day, the latest first. */
export function NotificationList(props: NotificationListProps) {
  const { items, locale, messages } = props;
  const { timeZone } = useReportingTimeZone();
  const dayOf = useMemo(
    () =>
      new Intl.DateTimeFormat("en-CA", {
        timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }),
    [timeZone],
  );
  // The list can stay open past midnight.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  const today = dayOf.format(now);
  const days = useMemo(() => {
    const label = new Intl.DateTimeFormat(intlLocale(locale), {
      timeZone,
      month: "long",
      day: "numeric",
      weekday: "short",
    });
    // Days differ in length where clocks change, dates do not.
    const yesterday = new Date(Date.parse(today) - 86_400_000)
      .toISOString()
      .slice(0, 10);
    const groups = new Map<
      string,
      { label: string; items: NotificationMessageData[] }
    >();
    for (const item of items) {
      const createdAt = item.createdAt * 1000;
      const day = dayOf.format(createdAt);
      const group = groups.get(day) ?? {
        label:
          day === today
            ? messages.ranges.today
            : day === yesterday
              ? messages.ranges.yesterday
              : label.format(createdAt),
        items: [],
      };
      group.items.push(item);
      groups.set(day, group);
    }
    return [...groups];
  }, [dayOf, items, locale, messages, timeZone, today]);
  return (
    <div className="space-y-6">
      {days.map(([day, group]) => (
        <section key={day} className="space-y-2">
          <h2 className="text-xs font-medium text-muted-foreground">
            {group.label}
          </h2>
          <Card className="gap-0 divide-y divide-foreground/10 py-0">
            {group.items.map((item) => (
              <NotificationRow
                key={item.id}
                {...props}
                item={item}
                timeZone={timeZone}
              />
            ))}
          </Card>
        </section>
      ))}
    </div>
  );
}

function NotificationRow({
  item,
  places,
  locale,
  messages,
  onOpen,
  timeZone,
}: Omit<NotificationListProps, "items"> & {
  readonly item: NotificationMessageData;
  readonly timeZone: string;
}) {
  const [open, setOpen] = useState(false);
  const copy = messages.notificationCenter;
  const type = normalizeNotificationMessageType(item.type);
  const severity = normalizeNotificationSeverity(item.severity);
  const message = useMemo(
    () => ({ ...item, type, severity }),
    [item, severity, type],
  );
  // Written anew in the language and layout of today, whenever it was sent.
  const { title, summary } = useMemo(
    () =>
      buildNotificationContent({
        type,
        severity,
        data: message.data,
        fallbackTitle: message.title,
        fallbackSummary: message.summary,
        fallbackBodyText: message.bodyText,
        locale,
      }),
    [locale, message, severity, type],
  );
  const isUnread = item.readAt === null;
  const email = statusOf(item.deliveryResults.email);
  const Icon = TYPE_ICONS[type];
  const time = new Intl.DateTimeFormat(intlLocale(locale), {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
  }).format(item.createdAt * 1000);
  return (
    <Disclosure
      border={false}
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) onOpen(item);
      }}
      triggerClassName="px-4 font-normal"
      contentClassName="space-y-5 px-4 sm:pl-16"
      title={
        <span className="flex items-center gap-3">
          <span
            aria-hidden
            className={cn(
              "relative grid size-9 shrink-0 place-items-center",
              SEVERITY_CLASSES[severity],
            )}
          >
            <Icon className="size-4" />
            {isUnread ? (
              <span className="absolute -top-1 -right-1 size-2.5 rounded-full border-2 border-card bg-primary" />
            ) : null}
          </span>
          {/* One line each while closed, so that all rows are equally high. */}
          <span className="min-w-0 flex-1 space-y-0.5">
            <span className="flex min-h-5 items-center gap-2">
              <span
                className={cn(
                  "min-w-0 text-sm text-foreground",
                  open ? "break-words" : "truncate",
                  isUnread && "font-semibold",
                )}
              >
                {isUnread ? (
                  <span className="sr-only">{copy.tabs.unread}: </span>
                ) : null}
                {title}
              </span>
              {textOf(email.status) === "failed" ? (
                <Badge variant="destructive" className="shrink-0">
                  <RiMailCloseLine aria-hidden className="sm:hidden" />
                  <span className="sr-only sm:not-sr-only">
                    {copy.emailFailed}
                  </span>
                </Badge>
              ) : null}
            </span>
            <span
              className={cn(
                "block text-muted-foreground",
                open ? "break-words" : "truncate",
              )}
            >
              {summary}
            </span>
          </span>
          <time
            dateTime={new Date(item.createdAt * 1000).toISOString()}
            className="shrink-0 text-right text-muted-foreground tabular-nums"
          >
            {time}
          </time>
        </span>
      }
    >
      <NotificationBody
        item={item}
        message={message}
        places={places}
        locale={locale}
        messages={messages}
        timeZone={timeZone}
      />
    </Disclosure>
  );
}

function NotificationBody({
  item,
  message,
  places,
  locale,
  messages,
  timeZone,
}: Omit<NotificationListProps, "items" | "onOpen"> & {
  readonly item: NotificationMessageData;
  readonly message: Omit<NotificationMessageData, "type" | "severity"> & {
    readonly type: NotificationMessageType;
    readonly severity: NotificationSeverity;
  };
  readonly timeZone: string;
}) {
  const copy = messages.notificationCenter;
  const detail = useMemo(
    () => notificationDetail(message, { locale, timeZone }),
    [locale, message, timeZone],
  );
  const links = notificationLinks(message, locale, places);
  const openPath = message.type === "test" ? null : links.open;
  const delivery = (
    [
      "inApp",
      "email",
    ] as const satisfies readonly (keyof typeof copy.channels)[]
  ).flatMap((channel) => {
    const { status, reason } = statusOf(item.deliveryResults[channel]);
    if (!textOf(status)) return [];
    const why = textOf(reason);
    const channelLabel = copy.channels[channel];
    const statusLabel = labelOf(copy.channelStatuses, textOf(status));
    return [
      why
        ? formatI18nTemplate(copy.deliveryStatusWithReason, {
            channel: channelLabel,
            status: statusLabel,
            reason: labelOf(copy.emailSkipReasons, why),
          })
        : formatI18nTemplate(copy.deliveryStatus, {
            channel: channelLabel,
            status: statusLabel,
          }),
    ];
  });
  const small = [
    ...(detail.ruleName
      ? [formatI18nTemplate(copy.fromRule, { rule: detail.ruleName })]
      : []),
    ...delivery,
  ];
  return (
    <>
      <NotificationDetailView detail={detail} locale={locale} />
      {openPath || (item.ruleId && links.rules) ? (
        <div className="flex flex-wrap gap-2">
          {openPath ? (
            <Button asChild size="sm" variant="outline">
              <Link href={openPath}>
                <RiArrowRightUpLine data-icon="inline-start" />
                {message.type === "insight"
                  ? copy.viewInsights
                  : copy.openProject}
              </Link>
            </Button>
          ) : null}
          {item.ruleId && links.rules ? (
            <Button asChild size="sm" variant="outline">
              <Link href={links.rules}>
                <RiSettings3Line data-icon="inline-start" />
                {copy.manageRules}
              </Link>
            </Button>
          ) : null}
        </div>
      ) : null}
      {small.length > 0 ? (
        <p className="text-[11px] break-words">{small.join(" · ")}</p>
      ) : null}
    </>
  );
}
