import { memo, type ReactNode, useMemo, useState } from "react";
import {
  RealtimeRelativeTime,
  useRealtimeClock,
} from "@insightflare/product-ui/realtime";
import { AnimatedNumber } from "@insightflare/ui/animated-number";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Button } from "@insightflare/ui/button";
import { Card, CardContent } from "@insightflare/ui/card";
import { Clickable } from "@insightflare/ui/clickable";
import {
  type TabbedDataTableColumn,
  type TabbedDataTableTab,
  TabbedDataTableView,
} from "@insightflare/ui/tabbed-table";
import { RiUserLocationLine } from "@remixicon/react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";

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
  buildLiveSessionRows,
  buildOnlineBreakdown,
  type LiveSessionRow,
  type OnlineBreakdownDimension,
  type OnlineBreakdownRow,
} from "./realtime-panel-data";

const PAGE_SIZE = 20;
const RECOMPUTE_MS = 5_000;
const EASE_OUT = [0.22, 1, 0.36, 1] as const;
// Same motion language as the realtime log stream.
const ITEM_TRANSITION = {
  layout: { duration: 0.34, ease: EASE_OUT },
  opacity: { duration: 0.18, ease: EASE_OUT },
  y: { duration: 0.34, ease: EASE_OUT },
} as const;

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

function SectionTitle({
  icon,
  title,
  count,
}: {
  icon: ReactNode;
  title: string;
  count?: number;
}) {
  return (
    <div className="flex items-center justify-between gap-3">
      <h3 className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground [&>svg]:size-3.5">
        {icon}
        {title}
      </h3>
      {count === undefined ? null : (
        <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
          <AnimatedNumber value={count} continuous />
        </span>
      )}
    </div>
  );
}

const BREAKDOWN_DIMENSIONS = [
  "pages",
  "sources",
  "countries",
  "devices",
] as const satisfies readonly OnlineBreakdownDimension[];

export const RealtimeOnlineBreakdown = memo(function RealtimeOnlineBreakdown({
  rows,
  messages,
  locale,
}: {
  rows: readonly LiveSessionRow[];
  messages: AppMessages;
  locale: Locale;
}) {
  const labels = messages.realtime;
  const [tab, setTab] = useState<OnlineBreakdownDimension>("pages");
  const tabs = useMemo(
    () =>
      [
        { value: "pages", label: labels.panelBreakdownPages },
        { value: "sources", label: labels.panelBreakdownSources },
        { value: "countries", label: labels.panelBreakdownCountries },
        { value: "devices", label: labels.panelBreakdownDevices },
      ] as const satisfies readonly TabbedDataTableTab<OnlineBreakdownDimension>[],
    [labels],
  );
  const rowsByTab = useMemo(
    () =>
      Object.fromEntries(
        BREAKDOWN_DIMENSIONS.map((dimension) => [
          dimension,
          buildOnlineBreakdown(rows, dimension),
        ]),
      ) as Record<OnlineBreakdownDimension, OnlineBreakdownRow[]>,
    [rows],
  );
  const columns = useMemo(
    () =>
      [
        {
          key: "visitors",
          label: labels.panelBreakdownVisitors,
          getValue: (row) => row.visitors,
          format: (value) => <AnimatedNumber value={value} continuous />,
          className: "font-mono tabular-nums",
        },
      ] satisfies TabbedDataTableColumn<
        OnlineBreakdownRow,
        "visitors",
        OnlineBreakdownDimension
      >[],
    [labels],
  );
  const renderLabel = (
    row: OnlineBreakdownRow,
    { tab: dimension }: { tab: OnlineBreakdownDimension },
  ) => {
    switch (dimension) {
      case "pages":
        return (
          <span className="block truncate font-mono text-xs" title={row.value}>
            {formatPathWithHash(row.value, "")}
          </span>
        );
      case "sources":
        return (
          <ReferrerMeta
            referrerHost={row.value}
            directLabel={messages.overview.direct}
            className="text-xs"
          />
        );
      case "countries":
        return (
          <CountryRegionMeta
            locale={locale}
            messages={messages}
            country={row.value}
            className="text-xs"
          />
        );
      case "devices":
        return (
          <DeviceMeta
            deviceType={row.value}
            deviceLabels={messages.common.deviceLabels}
            unknownLabel={messages.common.unknown}
            className="text-xs"
          />
        );
    }
  };
  const activeRows = rowsByTab[tab];

  return (
    <section data-realtime-online-breakdown>
      <TabbedDataTableView
        tabs={tabs}
        columns={columns}
        rows={activeRows}
        rowsByTab={rowsByTab}
        value={tab}
        onValueChange={setTab}
        state={activeRows.length > 0 ? "ready" : "empty"}
        labelColumnLabel={(current) => current.label}
        loadingLabel={messages.common.loading}
        emptyLabel={labels.panelOnlineEmpty}
        className="[&_table]:table-fixed"
        viewportClassName="max-h-60"
        getRowKey={(row) => row.key || "(none)"}
        renderLabel={renderLabel}
      />
    </section>
  );
});

function sameRow(left: LiveSessionRow, right: LiveSessionRow): boolean {
  return (
    left.key === right.key &&
    left.latest === right.latest &&
    left.current === right.current &&
    left.entry === right.entry &&
    left.views === right.views &&
    left.customEvents === right.customEvents
  );
}

const LiveSessionCard = memo(
  function LiveSessionCard({
    row,
    messages,
    locale,
  }: {
    row: LiveSessionRow;
    messages: AppMessages;
    locale: Locale;
  }) {
    const { latest } = row;
    const page = row.current ?? latest;
    const currentPath = formatPathWithHash(page.pathname, page.hash);
    const entryPath = row.entry
      ? formatPathWithHash(row.entry.pathname, row.entry.hash)
      : null;
    const source = row.entry ?? page;
    const labels = messages.realtime;
    // Translated place names can wrap the meta row; animate the height.
    return (
      <AutoResizer duration={0.24}>
        <Card size="sm" className="w-full gap-0 py-2.5">
          <CardContent className="px-3">
            <div className="flex items-start gap-3">
              <VisitorAvatar
                seed={resolveVisitorAvatarSeed(latest.userId, latest.visitorId)}
                className="mt-0.5 size-[30px]"
              />
              <div className="min-w-0 flex-1 space-y-1.5">
                <div className="flex items-baseline justify-between gap-3">
                  <p className="min-w-0 truncate text-sm font-medium text-foreground">
                    {visitorDisplayName(
                      latest.userName,
                      latest.userId,
                      messages.sessions.anonymous,
                    )}
                  </p>
                  <p className="shrink-0 font-mono text-[11px] text-foreground">
                    <RealtimeRelativeTime
                      locale={intlLocale(locale)}
                      timestamp={latest.eventAt}
                    />
                  </p>
                </div>
                <div className="flex items-baseline justify-between gap-3">
                  <p
                    className="min-w-0 truncate font-mono text-xs text-foreground"
                    title={page.title || currentPath}
                  >
                    {currentPath}
                  </p>
                  <p className="shrink-0 font-mono text-[11px] text-muted-foreground tabular-nums">
                    {formatI18nTemplate(labels.panelSessionViews, {
                      count: row.views,
                    })}
                    {row.customEvents > 0
                      ? ` · ${formatI18nTemplate(labels.panelSessionEvents, {
                          count: row.customEvents,
                        })}`
                      : null}
                  </p>
                </div>
                {entryPath && entryPath !== currentPath ? (
                  <p className="truncate text-[11px] text-muted-foreground">
                    {labels.panelEntry}{" "}
                    <span className="font-mono">{entryPath}</span>
                  </p>
                ) : null}
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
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
                  {/* Last on purpose: translated place names change width, so
                    nothing sits to its right and the width change animates. */}
                  <AutoResizer
                    animateWidth
                    animateHeight={false}
                    duration={0.24}
                    className="min-w-0 max-w-full"
                  >
                    <CountryRegionMeta
                      locale={locale}
                      messages={messages}
                      country={latest.country}
                      region={latest.region}
                      regionCode={latest.regionCode}
                      city={latest.city}
                      className="whitespace-nowrap"
                    />
                  </AutoResizer>
                </div>
              </div>
            </div>
          </CardContent>
        </Card>
      </AutoResizer>
    );
  },
  (previous, next) =>
    previous.locale === next.locale &&
    previous.messages === next.messages &&
    sameRow(previous.row, next.row),
);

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
  const reduceMotion = useReducedMotion() ?? false;
  const [visible, setVisible] = useState(PAGE_SIZE);
  const [selected, setSelected] = useState<RealtimeEvent | null>(null);
  const [detailOpen, setDetailOpen] = useState(false);
  const labels = messages.realtime;
  const openDetail = (section: "visitors" | "sessions", id: string) => {
    if (!siteBase || !id) return;
    const params = new URLSearchParams({ [DETAIL_QUERY_PARAM]: id });
    setDetailOpen(false);
    onNavigate?.();
    router.push(`${siteBase}/${section}?${params.toString()}`);
  };

  return (
    <section className="space-y-2" data-realtime-live-sessions>
      <SectionTitle
        icon={<RiUserLocationLine />}
        title={labels.panelOnlineVisitors}
        count={rows.length}
      />
      <AutoTransition type="fade" duration={0.18} initial={false}>
        {rows.length === 0 ? (
          <p
            key="empty"
            className="border border-dashed px-3 py-8 text-center text-xs text-muted-foreground"
          >
            {labels.panelOnlineEmpty}
          </p>
        ) : (
          <ul key="list" className="m-0 list-none space-y-2 p-0">
            <AnimatePresence initial={false} mode="popLayout">
              {rows.slice(0, visible).map((row) => (
                <motion.li
                  key={row.key}
                  layout={reduceMotion ? false : "position"}
                  initial={reduceMotion ? false : { opacity: 0, y: 12 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={reduceMotion ? { opacity: 0 } : { opacity: 0, y: -10 }}
                  transition={ITEM_TRANSITION}
                  className="list-none"
                >
                  <Clickable
                    className="block w-full rounded-none text-left focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={() => {
                      setSelected(row.latest);
                      setDetailOpen(true);
                    }}
                    enableHoverScale={false}
                    tapScale={0.985}
                    duration={0.14}
                    data-realtime-live-session={row.key}
                  >
                    <LiveSessionCard
                      row={row}
                      messages={messages}
                      locale={locale}
                    />
                  </Clickable>
                </motion.li>
              ))}
            </AnimatePresence>
          </ul>
        )}
      </AutoTransition>
      <AutoResizer duration={0.2}>
        {rows.length > visible ? (
          <Button
            variant="ghost"
            className="w-full"
            onClick={() => setVisible((count) => count + PAGE_SIZE)}
          >
            {labels.panelShowMore}
          </Button>
        ) : null}
      </AutoResizer>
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
