import { memo, useMemo, useState } from "react";
import {
  RealtimeRelativeTime,
  useRealtimeClock,
} from "@insightflare/product-ui/realtime";
import { Button } from "@insightflare/ui/button";

import {
  BrowserMeta,
  CountryRegionMeta,
  DeviceMeta,
  formatPathWithHash,
  OsMeta,
  ReferrerMeta,
  resolveVisitorAvatarSeed,
  VisitorAvatar,
  visitorDisplayName,
} from "@/components/dashboard/journeys/journey-display";
import { RealtimeLogEventDetailsDrawer } from "@/components/dashboard/realtime/log-stream-event-details";
import { useDashboardTimeZone } from "@/components/dashboard/shell/dashboard-query-provider";
import { DETAIL_QUERY_PARAM } from "@/components/dashboard/site-pages/common/detail-query-param";
import { intlLocale } from "@/lib/dashboard/format";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";
import type {
  RealtimeEvent,
  RealtimeEventCollection,
} from "@/lib/realtime/types";
import { useRouter } from "@/lib/router";

import {
  type ActivePageRow,
  buildActivePages,
  buildLiveSessionRows,
  type LiveSessionRow,
} from "./realtime-panel-data";

const PAGE_SIZE = 20;
const ACTIVE_PAGE_LIMIT = 5;
const RECOMPUTE_MS = 5_000;

export function useLiveSessionRows(
  events: RealtimeEventCollection,
  enabled: boolean,
): LiveSessionRow[] {
  const now = useRealtimeClock(enabled);
  const bucket = Math.floor(now / RECOMPUTE_MS);
  return useMemo(
    () => (enabled ? buildLiveSessionRows(events, bucket * RECOMPUTE_MS) : []),
    [events, bucket, enabled],
  );
}

export const RealtimeActivePages = memo(function RealtimeActivePages({
  rows,
  messages,
  locale,
}: {
  rows: readonly LiveSessionRow[];
  messages: AppMessages;
  locale: Locale;
}) {
  const pages: ActivePageRow[] = useMemo(
    () => buildActivePages(rows, ACTIVE_PAGE_LIMIT),
    [rows],
  );
  const format = useMemo(
    () => new Intl.NumberFormat(intlLocale(locale)),
    [locale],
  );
  if (pages.length === 0) return null;
  const max = pages[0]!.visitors;
  return (
    <section className="space-y-2" data-realtime-active-pages>
      <h3 className="text-xs text-muted-foreground">
        {messages.realtime.panelActivePages}
      </h3>
      <ul className="space-y-1">
        {pages.map((page) => (
          <li
            key={page.pathname}
            className="relative flex items-center justify-between gap-3 px-2 py-1 text-xs"
          >
            <span
              aria-hidden="true"
              className="absolute inset-y-0 left-0 bg-muted"
              style={{ width: `${(page.visitors / max) * 100}%` }}
            />
            <span
              className="relative min-w-0 truncate font-mono"
              title={page.pathname}
            >
              {formatPathWithHash(page.pathname, "")}
            </span>
            <span className="relative shrink-0 font-mono tabular-nums">
              {format.format(page.visitors)}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
});

const LiveSessionItem = memo(function LiveSessionItem({
  row,
  messages,
  locale,
  onSelect,
}: {
  row: LiveSessionRow;
  messages: AppMessages;
  locale: Locale;
  onSelect: (event: RealtimeEvent) => void;
}) {
  const { latest } = row;
  const page = row.current ?? latest;
  const currentPath = formatPathWithHash(page.pathname, page.hash);
  const entryPath = row.entry
    ? formatPathWithHash(row.entry.pathname, row.entry.hash)
    : null;
  const source = row.entry ?? page;
  const name = visitorDisplayName(
    latest.userName,
    latest.userId,
    messages.sessions.anonymous,
  );
  const labels = messages.realtime;
  return (
    <li>
      <button
        type="button"
        onClick={() => onSelect(latest)}
        className="flex w-full items-start gap-3 rounded-none px-3 py-2.5 text-left hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        data-realtime-live-session={row.key}
      >
        <VisitorAvatar
          seed={resolveVisitorAvatarSeed(latest.userId, latest.visitorId)}
          className="mt-0.5 size-8"
        />
        <span className="min-w-0 flex-1 space-y-1">
          <span className="flex items-baseline justify-between gap-2">
            <span className="truncate text-sm font-medium">{name}</span>
            <span className="shrink-0 text-xs text-muted-foreground">
              <RealtimeRelativeTime
                locale={intlLocale(locale)}
                timestamp={latest.eventAt}
              />
            </span>
          </span>
          <span
            className="block truncate font-mono text-xs"
            title={page.title || currentPath}
          >
            {currentPath}
          </span>
          {entryPath && entryPath !== currentPath ? (
            <span className="block truncate text-xs text-muted-foreground">
              {labels.panelEntry} <span className="font-mono">{entryPath}</span>
            </span>
          ) : null}
          <span className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
            <CountryRegionMeta
              locale={locale}
              messages={messages}
              country={latest.country}
              region={latest.region}
              regionCode={latest.regionCode}
              city={latest.city}
            />
            <BrowserMeta
              browser={latest.browser}
              version={latest.browserVersion}
              unknownLabel={messages.common.unknown}
            />
            <OsMeta
              os={latest.os ?? ""}
              version={latest.osVersion}
              unknownLabel={messages.common.unknown}
            />
            <DeviceMeta
              deviceType={latest.deviceType}
              deviceLabels={messages.common.deviceLabels}
              unknownLabel={messages.common.unknown}
            />
            <ReferrerMeta
              referrerHost={source.referrerHost}
              referrerUrl={source.referrerUrl}
              directLabel={messages.overview.direct}
            />
          </span>
          <span className="block text-xs text-muted-foreground tabular-nums">
            {formatI18nTemplate(labels.panelSessionViews, { count: row.views })}
            {row.customEvents > 0
              ? ` · ${formatI18nTemplate(labels.panelSessionEvents, {
                  count: row.customEvents,
                })}`
              : null}
          </span>
        </span>
      </button>
    </li>
  );
});

export function RealtimeLiveSessions({
  rows,
  events,
  messages,
  locale,
  siteBase,
  onNavigate,
}: {
  rows: readonly LiveSessionRow[];
  events: RealtimeEventCollection;
  messages: AppMessages;
  locale: Locale;
  siteBase?: string;
  onNavigate?: () => void;
}) {
  const timeZone = useDashboardTimeZone();
  const router = useRouter();
  const [visible, setVisible] = useState(PAGE_SIZE);
  const [selected, setSelected] = useState<RealtimeEvent | null>(null);
  const [detailOpen, setDetailOpen] = useState(false);
  const labels = messages.realtime;
  const select = (event: RealtimeEvent) => {
    setSelected(event);
    setDetailOpen(true);
  };
  const openDetail = (section: "visitors" | "sessions", id: string) => {
    if (!siteBase || !id) return;
    const params = new URLSearchParams({ [DETAIL_QUERY_PARAM]: id });
    setDetailOpen(false);
    onNavigate?.();
    router.push(`${siteBase}/${section}?${params.toString()}`);
  };

  return (
    <section className="space-y-2" data-realtime-live-sessions>
      <h3 className="text-sm font-medium">{labels.panelOnlineVisitors}</h3>
      {rows.length === 0 ? (
        <p className="border px-3 py-6 text-center text-sm text-muted-foreground">
          {labels.panelOnlineEmpty}
        </p>
      ) : (
        <ul className="divide-y border">
          {rows.slice(0, visible).map((row) => (
            <LiveSessionItem
              key={row.key}
              row={row}
              messages={messages}
              locale={locale}
              onSelect={select}
            />
          ))}
        </ul>
      )}
      {rows.length > visible ? (
        <Button
          variant="ghost"
          className="w-full"
          onClick={() => setVisible((count) => count + PAGE_SIZE)}
        >
          {labels.panelShowMore}
        </Button>
      ) : null}
      <RealtimeLogEventDetailsDrawer
        event={selected}
        locale={locale}
        messages={messages}
        timeZone={timeZone}
        events={events}
        onSelect={setSelected}
        onOpenVisitor={
          siteBase ? (id) => openDetail("visitors", id) : undefined
        }
        onOpenSession={
          siteBase ? (id) => openDetail("sessions", id) : undefined
        }
        open={detailOpen}
        onOpenChange={setDetailOpen}
      />
    </section>
  );
}
