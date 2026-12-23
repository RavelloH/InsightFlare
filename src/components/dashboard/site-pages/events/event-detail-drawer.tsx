import { memo, useEffect, useRef, useState } from "react";
import { DetailDrawer } from "@insightflare/product-ui/detail-drawer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerHeader,
  DrawerScrollArea,
  DrawerTitle,
} from "@insightflare/ui/drawer";
import { Separator } from "@insightflare/ui/separator";
import { Skeleton } from "@insightflare/ui/skeleton";

import { SessionDetailClientPage } from "@/components/dashboard/site-pages/sessions/session-detail-client-page";
import { VisitorDetailClientPage } from "@/components/dashboard/site-pages/visitors/visitor-detail-client-page";
import { numberFormat } from "@/lib/dashboard/format";
import type { EventRecordDetailData } from "@/lib/dashboard-api/client/edge";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";

import {
  DetailItem,
  EventContextSections,
  EventRecordPayloadState,
} from "./event-context-sections";
import {
  formatEventDetailDateTime,
  formatEventDetailText,
  isInsideDetailDrawer,
} from "./event-detail-utils";
import { OrderEventContent } from "./order-event-content";
/** Whether an event is a purchase or refund, going by its reserved name. */
export const isOrderEventName = (name: string | undefined) =>
  name === "@purchase" || name === "@refund";
export type EventDetailDrawerKind =
  "session_start" | "pageview" | "leave" | "custom";
export type EventDetailDrawerLabels = AppMessages["events"];
type EventPageCopy = EventDetailDrawerLabels;
export type EventDetailDrawerData = Omit<
  NonNullable<EventRecordDetailData["data"]>,
  "eventData"
> & {
  eventData?: unknown;
};
type EventRecordDetail = EventDetailDrawerData;
const EVENT_DETAIL_SKELETON_DATA: EventRecordDetail = {
  event: {
    eventId: "",
    eventName: "",
    occurredAt: 0,
    receivedAt: 0,
    sequence: 0,
    visitId: "",
    sessionId: "",
    visitorId: "",
    pathname: "",
    title: "",
    hostname: "",
    referrerHost: "",
    country: "",
    region: "",
    city: "",
    browser: "",
    browserVersion: "",
    os: "",
    osVersion: "",
    deviceType: "",
    nodeCount: 0,
    valueCount: 0,
  },
  context: {
    visitId: "",
    sessionId: "",
    visitorId: "",
    pathname: "",
    title: "",
    hostname: "",
    referrerHost: "",
    country: "",
    region: "",
    os: "",
    browser: "",
    browserVersion: "",
    osVersion: "",
    deviceType: "",
    performance: {
      ttfb: null,
      fcp: null,
      lcp: null,
      cls: null,
      inp: null,
    },
  },
  eventData: null,
};
export interface EventContentProps {
  locale: Locale;
  messages: AppMessages;
  labels: EventPageCopy;
  detail: EventRecordDetail;
  loading: boolean;
  showPayload: boolean;
  onOpenVisitor: (visitorId: string) => void;
  onOpenSession: (sessionId: string) => void;
}
function GenericEventContent({
  locale,
  messages,
  labels,
  detail,
  loading,
  showPayload,
  onOpenVisitor,
  onOpenSession,
}: EventContentProps) {
  const missingDetailLabel = messages.common.noData;
  const unknownDetailLabel = messages.common.unknown;
  return (
    <div className="space-y-5">
      <section className="space-y-3">
        <h3 className="text-sm font-medium">{labels.detailTitle}</h3>
        <dl className="grid gap-3 sm:grid-cols-2">
          <DetailItem
            loading={loading}
            label={labels.eventId}
            wide
            value={
              <span className="break-all font-mono text-[11px]">
                {formatEventDetailText(
                  detail.event.eventId,
                  missingDetailLabel,
                  unknownDetailLabel,
                )}
              </span>
            }
          />
          <DetailItem
            loading={loading}
            label={labels.eventName}
            value={
              <span className="break-words text-[11px]">
                {formatEventDetailText(
                  detail.event.eventName,
                  labels.noEventName,
                  unknownDetailLabel,
                )}
              </span>
            }
          />
          <DetailItem
            loading={loading}
            label={labels.occurredAt}
            value={formatEventDetailDateTime(
              locale,
              detail.event.occurredAt,
              unknownDetailLabel,
              missingDetailLabel,
            )}
          />
          <DetailItem
            loading={loading}
            label={labels.receivedAt}
            value={formatEventDetailDateTime(
              locale,
              detail.event.receivedAt,
              unknownDetailLabel,
              missingDetailLabel,
            )}
          />
          {showPayload ? (
            <DetailItem
              loading={loading}
              label={labels.payloadFields}
              value={
                <span className="text-[11px]">
                  {numberFormat(locale, detail.event.nodeCount)} {labels.nodes}{" "}
                  / {numberFormat(locale, detail.event.valueCount)}{" "}
                  {labels.values}
                </span>
              }
            />
          ) : null}
        </dl>
      </section>

      {showPayload ? (
        <>
          <Separator />

          <section className="space-y-3">
            <h3 className="text-sm font-medium">{labels.payload}</h3>
            <EventRecordPayloadState
              value={detail.eventData}
              labels={labels}
              loading={loading}
            />
          </section>

          <Separator />
        </>
      ) : null}

      <EventContextSections
        locale={locale}
        messages={messages}
        context={detail.context}
        loading={loading}
        onOpenVisitor={onOpenVisitor}
        onOpenSession={onOpenSession}
      />
    </div>
  );
}
type EventRecordNestedDetail = {
  kind: "visitor" | "session";
  id: string;
  stackKey: string;
};
export interface EventDetailDrawerProps {
  locale: Locale;
  messages: AppMessages;
  labels: EventDetailDrawerLabels;
  siteId: string;
  pathname: string;
  siteBasePath?: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  detail: EventDetailDrawerData | null;
  loading: boolean;
  error: boolean;
  eventKind?: EventDetailDrawerKind;
  /** Load as an order; see `isOrderEventName`. */
  expectsOrder?: boolean;
}
export const EventDetailDrawer = memo(function EventDetailDrawer({
  locale,
  messages,
  labels,
  siteId,
  pathname,
  siteBasePath: siteBasePathOverride,
  open,
  onOpenChange,
  detail: detailData,
  loading,
  error,
  eventKind = "custom",
  expectsOrder = false,
}: EventDetailDrawerProps) {
  const detail = detailData ?? EVENT_DETAIL_SKELETON_DATA;
  const [nestedDetails, setNestedDetails] = useState<EventRecordNestedDetail[]>(
    [],
  );
  const nestedDetailKeyRef = useRef(0);
  const basePath =
    siteBasePathOverride ??
    pathname.replace(
      /\/(?:events|sessions|visitors|revenue)(?:\/detail)?$/,
      "",
    );
  const visitorPathname = `${basePath}/visitors`;
  const sessionPathname = `${basePath}/sessions`;
  const nestedDetailOpen = nestedDetails.length > 0;
  const showPayload =
    eventKind === "custom" || detailData?.event.eventKind === "custom_event";
  // The answer decides; until then the caller knows the name of the event.
  const isOrder = detailData
    ? Boolean(detailData.order)
    : loading && expectsOrder;
  const Content = isOrder ? OrderEventContent : GenericEventContent;

  useEffect(() => {
    if (!open) setNestedDetails([]);
  }, [open]);

  const openNestedDetail = (kind: "visitor" | "session", id: string) => {
    const normalizedId = id.trim();
    if (!normalizedId) return;

    setNestedDetails((current) => {
      const topDetail = current.at(-1);
      if (topDetail?.kind === kind && topDetail.id === normalizedId) {
        return current;
      }

      nestedDetailKeyRef.current += 1;
      return [
        ...current,
        {
          kind,
          id: normalizedId,
          stackKey: `${kind}:${normalizedId}:${nestedDetailKeyRef.current}`,
        },
      ];
    });
  };

  const closeNestedDetail = (stackKey: string) => {
    setNestedDetails((current) => {
      const index = current.findIndex((item) => item.stackKey === stackKey);
      if (index < 0) return current;
      return current.slice(0, index);
    });
  };

  const openVisitorDetail = (nextVisitorId: string) => {
    openNestedDetail("visitor", nextVisitorId);
  };

  const openSessionDetail = (nextSessionId: string) => {
    openNestedDetail("session", nextSessionId);
  };

  return (
    <>
      <Drawer open={open} onOpenChange={onOpenChange} direction="right">
        <DrawerContent
          data-dashboard-floating-layer="event-record-drawer"
          className="!w-full !max-w-none sm:!w-[min(58vw,34rem)]"
          onEscapeKeyDown={(event) => {
            if (nestedDetailOpen) event.preventDefault();
          }}
          onFocusOutside={(event) => {
            if (isInsideDetailDrawer(event.detail.originalEvent.target)) {
              event.preventDefault();
            }
          }}
          onInteractOutside={(event) => {
            if (isInsideDetailDrawer(event.detail.originalEvent.target)) {
              event.preventDefault();
            }
          }}
          onPointerDownOutside={(event) => {
            if (isInsideDetailDrawer(event.detail.originalEvent.target)) {
              event.preventDefault();
            }
          }}
        >
          <DrawerHeader className="border-b">
            <DrawerTitle>
              {isOrder ? messages.revenue.orderDetails : labels.detailTitle}
            </DrawerTitle>
            <AutoTransition
              initial={false}
              transitionKey={loading ? "loading" : detailData?.event.eventName}
              duration={0.18}
              type="fade"
              presenceMode="wait"
              className="h-5"
            >
              {loading ? (
                <Skeleton key="loading" className="h-4 w-44" />
              ) : (
                <DrawerDescription key="ready">
                  {detailData?.order?.orderId ||
                    detailData?.event.eventName ||
                    labels.detailSubtitle}
                </DrawerDescription>
              )}
            </AutoTransition>
          </DrawerHeader>
          <DrawerScrollArea contentClassName="p-4">
            {error ? (
              <div className="flex h-64 items-center justify-center text-muted-foreground">
                {labels.loadError}
              </div>
            ) : !detailData && !loading ? (
              <div className="flex h-64 items-center justify-center text-muted-foreground">
                {labels.detailNotFound}
              </div>
            ) : (
              <Content
                locale={locale}
                messages={messages}
                labels={labels}
                detail={detail}
                loading={loading}
                showPayload={showPayload}
                onOpenVisitor={openVisitorDetail}
                onOpenSession={openSessionDetail}
              />
            )}
          </DrawerScrollArea>
        </DrawerContent>
      </Drawer>

      {nestedDetails.map((nestedDetail) => (
        <DetailDrawer
          key={nestedDetail.stackKey}
          ariaLabel={
            nestedDetail.kind === "visitor"
              ? messages.visitors.title
              : messages.sessionDetail.visitDetailsTitle
          }
          drawerKey={nestedDetail.stackKey}
          open
          onOpenChange={(nextOpen) => {
            if (!nextOpen) closeNestedDetail(nestedDetail.stackKey);
          }}
        >
          {nestedDetail.kind === "visitor" ? (
            <VisitorDetailClientPage
              locale={locale}
              messages={messages}
              siteId={siteId}
              pathname={visitorPathname}
              visitorId={nestedDetail.id}
              onOpenSession={openSessionDetail}
            />
          ) : (
            <SessionDetailClientPage
              locale={locale}
              messages={messages}
              siteId={siteId}
              pathname={sessionPathname}
              sessionId={nestedDetail.id}
              onOpenVisitor={openVisitorDetail}
            />
          )}
        </DetailDrawer>
      ))}
    </>
  );
});
/** Backwards-compatible name used by the events analytics page. */
export const EventRecordDetailDrawer = EventDetailDrawer;
