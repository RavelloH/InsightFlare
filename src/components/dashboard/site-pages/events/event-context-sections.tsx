import { memo, type ReactNode, useMemo } from "react";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Button } from "@insightflare/ui/button";
import { JsonTreePanel } from "@insightflare/ui/json-tree";
import { Separator } from "@insightflare/ui/separator";
import { Skeleton } from "@insightflare/ui/skeleton";
import { RiExternalLinkLine } from "@remixicon/react";

import {
  GeoPointsMapIsland,
  type GeoPointsMapPoint,
} from "@/components/dashboard/geo/geo-points-map-island";
import {
  BrowserMeta,
  CountryRegionMeta,
  DeviceMeta,
  formatDuration,
  OsMeta,
  ReferrerMeta,
} from "@/components/dashboard/journeys/journey-display";
import { numberFormat } from "@/lib/dashboard/format";
import type { EventRecordDetailContext } from "@/lib/dashboard-api/contract/types/events";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { cn } from "@/lib/utils";

import {
  formatEventDetailBoolean,
  formatEventDetailCity,
  formatEventDetailDateTime,
  formatEventDetailDateTimeOrAbsent,
  formatEventDetailPath,
  formatEventDetailPerformance,
  formatEventDetailScreen,
  formatEventDetailStatus,
  formatEventDetailText,
  hasValidEventCoordinate,
} from "./event-detail-utils";

export const DetailItem = memo(function DetailItem({
  label,
  value,
  loading = false,
  wide = false,
}: {
  label: string;
  value: ReactNode;
  loading?: boolean;
  wide?: boolean;
}) {
  const skeletonClassName = wide
    ? "my-1 h-3 w-[min(20rem,88%)]"
    : "my-1 h-3 w-[min(11rem,78%)]";

  return (
    <div className={cn("space-y-1", wide && "sm:col-span-2")}>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0">
        <AutoResizer className="min-w-0" duration={0.2}>
          <AutoTransition
            initial={false}
            transitionKey={loading ? "loading" : "ready"}
            duration={0.18}
            type="fade"
            presenceMode="wait"
            className="flex min-h-5 min-w-0 items-center"
          >
            {loading ? (
              <Skeleton key="loading" className={skeletonClassName} />
            ) : (
              <div key="ready" className="min-h-5 min-w-0 leading-5">
                {value}
              </div>
            )}
          </AutoTransition>
        </AutoResizer>
      </dd>
    </div>
  );
});
export const EventRecordPayloadState = memo(function EventRecordPayloadState({
  value,
  labels,
  loading,
}: {
  value: unknown;
  labels: AppMessages["events"];
  loading: boolean;
}) {
  return (
    <AutoResizer className="w-full" duration={0.24}>
      <AutoTransition
        initial={false}
        transitionKey={loading ? "loading" : "ready"}
        duration={0.22}
        type="fade"
        presenceMode="wait"
        className="w-full"
      >
        {loading ? (
          <div
            key="loading"
            className="space-y-3 border border-border/70 bg-muted/20 p-4"
          >
            <Skeleton className="h-4 w-40" />
            <Skeleton className="h-4 w-[78%]" />
            <Skeleton className="h-4 w-[62%]" />
            <Skeleton className="h-4 w-[70%]" />
            <Skeleton className="h-4 w-[48%]" />
          </div>
        ) : (
          <div key="ready" className="w-full">
            <JsonTreePanel value={value ?? {}} labels={labels} />
          </div>
        )}
      </AutoTransition>
    </AutoResizer>
  );
});
const EventRecordLocationMap = memo(function EventRecordLocationMap({
  locale,
  messages,
  context,
  loading,
}: {
  locale: Locale;
  messages: AppMessages;
  context: EventRecordDetailContext;
  loading: boolean;
}) {
  const hasLocation = hasValidEventCoordinate(
    context.latitude,
    context.longitude,
  );
  const points = useMemo<GeoPointsMapPoint[]>(
    () =>
      hasLocation
        ? [
            {
              latitude: Number(context.latitude),
              longitude: Number(context.longitude),
              country: String(context.country ?? ""),
            },
          ]
        : [],
    [context.country, context.latitude, context.longitude, hasLocation],
  );

  return (
    <AutoResizer className="w-full" duration={0.24}>
      <AutoTransition
        initial={false}
        transitionKey={loading ? "loading" : "ready"}
        duration={0.22}
        type="fade"
        presenceMode="wait"
        className="w-full"
      >
        {loading ? (
          <Skeleton key="loading" className="h-[11rem] w-full sm:h-[13rem]" />
        ) : (
          <div key="ready" className="w-full">
            <GeoPointsMapIsland
              locale={locale}
              messages={messages}
              points={points}
              emptyLabel={messages.realtime.visitorMapUnavailable}
              heightClassName="h-[11rem] sm:h-[13rem]"
              initialZoom={0.3}
              countryHoverEnabled={false}
              reuseMaps
            />
          </div>
        )}
      </AutoTransition>
    </AutoResizer>
  );
});
/** The visit of an event: page, visitor, session, place, source and speed. */
export const EventContextSections = memo(function EventContextSections({
  locale,
  messages,
  context,
  loading,
  onOpenVisitor,
  onOpenSession,
}: {
  locale: Locale;
  messages: AppMessages;
  context: EventRecordDetailContext;
  loading: boolean;
  onOpenVisitor: (visitorId: string) => void;
  onOpenSession: (sessionId: string) => void;
}) {
  const labels = messages.events;
  const visitorId = (context.visitorId ?? "").trim();
  const sessionId = (context.sessionId ?? "").trim();
  const missingDetailLabel = messages.common.noData;
  const unknownDetailLabel = messages.common.unknown;
  return (
    <>
      <section className="space-y-3">
        <h3 className="text-sm font-medium">
          {messages.realtime.browsingSection}
        </h3>
        <dl className="grid gap-3 sm:grid-cols-2">
          <DetailItem
            loading={loading}
            label={messages.common.title}
            value={
              <span className="break-words text-[11px]">
                {formatEventDetailText(
                  context.title,
                  missingDetailLabel,
                  unknownDetailLabel,
                )}
              </span>
            }
          />
          <DetailItem
            loading={loading}
            label={messages.common.hostname}
            value={
              <span className="break-all font-mono text-[11px]">
                {formatEventDetailText(
                  context.hostname,
                  missingDetailLabel,
                  unknownDetailLabel,
                )}
              </span>
            }
          />
          <DetailItem
            loading={loading}
            label={messages.common.path}
            wide
            value={
              <span className="break-all font-mono text-[11px]">
                {formatEventDetailPath(
                  context.pathname,
                  missingDetailLabel,
                  unknownDetailLabel,
                )}
              </span>
            }
          />
          <DetailItem
            loading={loading}
            label={messages.realtime.queryString}
            wide
            value={
              <span className="break-all font-mono text-[11px]">
                {formatEventDetailText(
                  context.queryString,
                  messages.pages.noQuery,
                  unknownDetailLabel,
                )}
              </span>
            }
          />
          <DetailItem
            loading={loading}
            label={messages.pages.hashTab}
            wide
            value={
              <span className="break-all font-mono text-[11px]">
                {formatEventDetailText(
                  context.hash,
                  messages.pages.noHash,
                  unknownDetailLabel,
                )}
              </span>
            }
          />
        </dl>
      </section>

      <Separator />

      <section className="space-y-3">
        <h3 className="text-sm font-medium">{messages.navigation.visitors}</h3>
        <dl className="grid gap-3 sm:grid-cols-2">
          <DetailItem
            loading={loading}
            label={messages.realtime.visitorId}
            wide
            value={
              <span className="break-all font-mono text-[11px]">
                {formatEventDetailText(
                  visitorId,
                  missingDetailLabel,
                  unknownDetailLabel,
                )}
              </span>
            }
          />
          <DetailItem
            loading={loading}
            label={messages.realtime.userName}
            value={formatEventDetailText(
              context.userName,
              messages.campaigns.notSet,
              unknownDetailLabel,
            )}
          />
          {loading || context.userId?.trim() ? (
            <DetailItem
              loading={loading}
              label={messages.realtime.userId}
              value={
                <span className="break-all font-mono text-[11px]">
                  {context.userId}
                </span>
              }
            />
          ) : null}
          <DetailItem
            loading={loading}
            label={labels.browser}
            value={
              <BrowserMeta
                browser={context.browser || ""}
                version={context.browserVersion}
                unknownLabel={unknownDetailLabel}
                missingLabel={missingDetailLabel}
              />
            }
          />
          <DetailItem
            loading={loading}
            label={labels.os}
            value={
              <OsMeta
                os={context.os || ""}
                version={context.osVersion}
                unknownLabel={unknownDetailLabel}
                missingLabel={missingDetailLabel}
              />
            }
          />
          <DetailItem
            loading={loading}
            label={labels.device}
            value={
              <DeviceMeta
                deviceType={context.deviceType || ""}
                deviceLabels={messages.common.deviceLabels}
                unknownLabel={unknownDetailLabel}
                missingLabel={missingDetailLabel}
              />
            }
          />
          <DetailItem
            loading={loading}
            label={messages.realtime.userAgent}
            wide
            value={
              <span className="break-all font-mono text-[11px]">
                {formatEventDetailText(
                  context.userAgent,
                  missingDetailLabel,
                  unknownDetailLabel,
                )}
              </span>
            }
          />
          <DetailItem
            loading={loading}
            label={messages.realtime.isEU}
            value={formatEventDetailBoolean(context.isEU, messages)}
          />
          <DetailItem
            loading={loading}
            label={messages.common.screenSize}
            value={formatEventDetailScreen(
              context.screenWidth,
              context.screenHeight,
              unknownDetailLabel,
              missingDetailLabel,
            )}
          />
          <DetailItem
            loading={loading}
            label={messages.common.language}
            value={formatEventDetailText(
              context.language,
              missingDetailLabel,
              unknownDetailLabel,
            )}
          />
          <DetailItem
            loading={loading}
            label={messages.common.organization}
            wide
            value={formatEventDetailText(
              context.organization,
              missingDetailLabel,
              unknownDetailLabel,
            )}
          />
        </dl>
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            variant="outline"
            className="w-full"
            disabled={!visitorId}
            onClick={() => onOpenVisitor(visitorId)}
          >
            <RiExternalLinkLine data-icon="inline-start" />
            {labels.openVisitor}
          </Button>
        </div>
      </section>

      <Separator />

      <section className="space-y-3">
        <h3 className="text-sm font-medium">{messages.navigation.sessions}</h3>
        <dl className="grid gap-3 sm:grid-cols-2">
          <DetailItem
            loading={loading}
            label={messages.realtime.sessionId}
            wide
            value={
              <span className="break-all font-mono text-[11px]">
                {formatEventDetailText(
                  sessionId,
                  missingDetailLabel,
                  unknownDetailLabel,
                )}
              </span>
            }
          />
          <DetailItem
            loading={loading}
            label={messages.realtime.visitId}
            wide
            value={
              <span className="break-all font-mono text-[11px]">
                {formatEventDetailText(
                  context.visitId,
                  missingDetailLabel,
                  unknownDetailLabel,
                )}
              </span>
            }
          />
          <DetailItem
            loading={loading}
            label={messages.realtime.status}
            value={formatEventDetailStatus(context.status, messages)}
          />
          <DetailItem
            loading={loading}
            label={messages.realtime.startedAt}
            value={formatEventDetailDateTime(
              locale,
              context.startedAt,
              unknownDetailLabel,
              missingDetailLabel,
            )}
          />
          <DetailItem
            loading={loading}
            label={messages.realtime.previousVisitStartedAt}
            value={formatEventDetailDateTimeOrAbsent(
              locale,
              context.previousVisitStartedAt,
              Boolean(context.previousVisitId?.trim()),
              messages.common.unknown,
              messages.campaigns.notSet,
            )}
          />
          <DetailItem
            loading={loading}
            label={messages.realtime.endedAt}
            value={formatEventDetailDateTime(
              locale,
              context.endedAt,
              unknownDetailLabel,
              missingDetailLabel,
            )}
          />
          <DetailItem
            loading={loading}
            label={messages.realtime.duration}
            value={
              context.durationMs === null || context.durationMs === undefined
                ? missingDetailLabel
                : typeof context.durationMs !== "number" ||
                    !Number.isFinite(context.durationMs)
                  ? unknownDetailLabel
                  : formatDuration(locale, context.durationMs)
            }
          />
          <DetailItem
            loading={loading}
            label={messages.realtime.durationSource}
            value={formatEventDetailText(
              context.durationSource,
              missingDetailLabel,
              unknownDetailLabel,
            )}
          />
          <DetailItem
            loading={loading}
            label={messages.realtime.exitReason}
            value={formatEventDetailText(
              context.exitReason,
              missingDetailLabel,
              unknownDetailLabel,
            )}
          />
        </dl>
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            variant="outline"
            className="w-full"
            disabled={!sessionId}
            onClick={() => onOpenSession(sessionId)}
          >
            <RiExternalLinkLine data-icon="inline-start" />
            {labels.openSession}
          </Button>
        </div>
      </section>

      <Separator />

      <section className="space-y-3">
        <h3 className="text-sm font-medium">
          {messages.realtime.geographySection}
        </h3>
        <dl className="grid gap-3 sm:grid-cols-2">
          <DetailItem
            loading={loading}
            label={labels.location}
            wide
            value={
              <CountryRegionMeta
                locale={locale}
                messages={messages}
                country={context.country || ""}
                region={context.region}
                city={context.city}
                missingLabel={missingDetailLabel}
              />
            }
          />
          <DetailItem
            loading={loading}
            label={messages.common.regionCode}
            value={formatEventDetailText(
              context.regionCode,
              missingDetailLabel,
              unknownDetailLabel,
            )}
          />
          <DetailItem
            loading={loading}
            label={messages.common.city}
            value={formatEventDetailCity(
              context.city,
              missingDetailLabel,
              unknownDetailLabel,
            )}
          />
          <DetailItem
            loading={loading}
            label={messages.common.continent}
            value={formatEventDetailText(
              context.continent,
              missingDetailLabel,
              unknownDetailLabel,
            )}
          />
          <DetailItem
            loading={loading}
            label={messages.common.timezone}
            value={formatEventDetailText(
              context.timezone,
              missingDetailLabel,
              unknownDetailLabel,
            )}
          />
          <DetailItem
            loading={loading}
            label={messages.realtime.postalCode}
            value={formatEventDetailText(
              context.postalCode,
              missingDetailLabel,
              unknownDetailLabel,
            )}
          />
          <DetailItem
            loading={loading}
            label={messages.realtime.metroCode}
            value={formatEventDetailText(
              context.metroCode,
              missingDetailLabel,
              unknownDetailLabel,
            )}
          />
          <DetailItem
            loading={loading}
            label={messages.common.latitude}
            value={
              context.latitude === null || context.latitude === undefined
                ? missingDetailLabel
                : typeof context.latitude !== "number" ||
                    !Number.isFinite(context.latitude)
                  ? unknownDetailLabel
                  : numberFormat(locale, context.latitude)
            }
          />
          <DetailItem
            loading={loading}
            label={messages.common.longitude}
            value={
              context.longitude === null || context.longitude === undefined
                ? missingDetailLabel
                : typeof context.longitude !== "number" ||
                    !Number.isFinite(context.longitude)
                  ? unknownDetailLabel
                  : numberFormat(locale, context.longitude)
            }
          />
        </dl>
      </section>

      <EventRecordLocationMap
        locale={locale}
        messages={messages}
        context={context}
        loading={loading}
      />

      <Separator />

      <section className="space-y-3">
        <h3 className="text-sm font-medium">
          {messages.realtime.sourceSection}
        </h3>
        <dl className="grid gap-3 sm:grid-cols-2">
          <DetailItem
            loading={loading}
            label={labels.referrer}
            value={
              <ReferrerMeta
                referrerHost={context.referrerHost || ""}
                referrerUrl={context.referrerUrl}
                directLabel={messages.overview.direct}
              />
            }
          />
          <DetailItem
            loading={loading}
            label={messages.sessionDetail.referrerUrl}
            wide
            value={
              <span className="break-all font-mono text-[11px]">
                {formatEventDetailText(
                  context.referrerUrl,
                  missingDetailLabel,
                  unknownDetailLabel,
                )}
              </span>
            }
          />
          <DetailItem
            loading={loading}
            label={messages.realtime.utmSource}
            value={formatEventDetailText(
              context.utmSource,
              messages.campaigns.notSet,
              unknownDetailLabel,
            )}
          />
          <DetailItem
            loading={loading}
            label={messages.realtime.utmMedium}
            value={formatEventDetailText(
              context.utmMedium,
              messages.campaigns.notSet,
              unknownDetailLabel,
            )}
          />
          <DetailItem
            loading={loading}
            label={messages.realtime.utmCampaign}
            value={formatEventDetailText(
              context.utmCampaign,
              messages.campaigns.notSet,
              unknownDetailLabel,
            )}
          />
          <DetailItem
            loading={loading}
            label={messages.realtime.utmTerm}
            value={formatEventDetailText(
              context.utmTerm,
              messages.campaigns.notSet,
              unknownDetailLabel,
            )}
          />
          <DetailItem
            loading={loading}
            label={messages.realtime.utmContent}
            value={formatEventDetailText(
              context.utmContent,
              messages.campaigns.notSet,
              unknownDetailLabel,
            )}
          />
        </dl>
      </section>

      <Separator />

      <section className="space-y-3">
        <h3 className="text-sm font-medium">
          {messages.sessionDetail.performanceTitle}
        </h3>
        <dl className="grid gap-3 sm:grid-cols-2">
          <DetailItem
            loading={loading}
            label={messages.performance.ttfb}
            value={formatEventDetailPerformance(
              locale,
              context.performance?.ttfb,
              "ttfb",
              unknownDetailLabel,
              missingDetailLabel,
            )}
          />
          <DetailItem
            loading={loading}
            label={messages.performance.fcp}
            value={formatEventDetailPerformance(
              locale,
              context.performance?.fcp,
              "fcp",
              unknownDetailLabel,
              missingDetailLabel,
            )}
          />
          <DetailItem
            loading={loading}
            label={messages.performance.lcp}
            value={formatEventDetailPerformance(
              locale,
              context.performance?.lcp,
              "lcp",
              unknownDetailLabel,
              missingDetailLabel,
            )}
          />
          <DetailItem
            loading={loading}
            label={messages.performance.cls}
            value={formatEventDetailPerformance(
              locale,
              context.performance?.cls,
              "cls",
              unknownDetailLabel,
              missingDetailLabel,
            )}
          />
          <DetailItem
            loading={loading}
            label={messages.performance.inp}
            value={formatEventDetailPerformance(
              locale,
              context.performance?.inp,
              "inp",
              unknownDetailLabel,
              missingDetailLabel,
            )}
          />
        </dl>
      </section>
    </>
  );
});
