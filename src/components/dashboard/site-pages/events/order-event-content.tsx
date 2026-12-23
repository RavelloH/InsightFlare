import { type ReactNode, useState } from "react";
import { Clickable } from "@insightflare/ui/clickable";
import { Disclosure } from "@insightflare/ui/disclosure";
import { JsonTreePanel } from "@insightflare/ui/json-tree";
import { Separator } from "@insightflare/ui/separator";
import { Skeleton } from "@insightflare/ui/skeleton";
import { RiInformationLine } from "@remixicon/react";

import { revenueKindLabel } from "@/components/dashboard/site-pages/revenue/revenue-kinds";
import { numberFormat } from "@/lib/dashboard/format";
import { formatMinorAmount } from "@/lib/dashboard-api/client/revenue-format";
import { formatI18nTemplate } from "@/lib/i18n/template";
import {
  extraProperties,
  orderTotals,
  type OrderTransaction,
} from "@/lib/revenue/order";
import { cn } from "@/lib/utils";

import {
  DetailItem,
  EventContextSections,
  EventRecordPayloadState,
} from "./event-context-sections";
import type { EventContentProps } from "./event-detail-drawer";
import { formatEventDetailDateTime } from "./event-detail-utils";

const Section = ({
  title,
  children,
}: {
  readonly title: string;
  readonly children: ReactNode;
}) => (
  <section className="space-y-3">
    <h3 className="text-sm font-medium">{title}</h3>
    {children}
  </section>
);

const Notice = ({ children }: { readonly children: ReactNode }) => (
  <p className="flex items-start gap-1.5 text-muted-foreground">
    <RiInformationLine className="mt-0.5 size-3.5 shrink-0" />
    <span>{children}</span>
  </p>
);

const mono = (value: ReactNode) => (
  <span className="break-all font-mono text-[11px]">{value}</span>
);

/** A confirmed purchase or refund, shown as the order it belongs to. */
export function OrderEventContent({
  locale,
  messages,
  labels,
  detail,
  loading,
  onOpenVisitor,
  onOpenSession,
}: EventContentProps) {
  const text = messages.revenue;
  const { order, context, event } = detail;
  // The transaction whose data is shown; the opened event at first.
  const [chosen, setChosen] = useState({ event: "", shown: "" });
  const shownId = chosen.event === event.eventId ? chosen.shown : event.eventId;
  const purchase = order?.purchase ?? null;
  const transactions = [
    ...(purchase ? [purchase] : []),
    ...(order?.refunds ?? []),
  ];
  const shown =
    transactions.find(({ eventId }) => eventId === shownId) ?? transactions[0];
  const totals = order ? orderTotals(order) : null;
  const refundCount =
    order?.refundTotals.reduce((sum, { refunds }) => sum + refunds, 0) ?? 0;
  const extra = shown ? extraProperties(shown) : [];
  const flat = extra.filter(([, value]) => typeof value !== "object");
  const nested = extra.filter(([, value]) => typeof value === "object");
  const linked = Boolean(
    context.sessionId || context.visitorId || context.userId,
  );

  const time = (value: number) =>
    formatEventDetailDateTime(locale, value, messages.common.unknown);
  const money = (
    { exponent, currency }: OrderTransaction,
    amountMinor: string,
  ) => `${formatMinorAmount(amountMinor, exponent, locale)} ${currency}`;
  const amount = (minor: string | undefined) => (
    <span className="font-mono tabular-nums">
      {purchase && minor !== undefined
        ? money(purchase, minor)
        : messages.common.noData}
    </span>
  );
  const kind = purchase?.properties.kind;

  return (
    <div className="space-y-5">
      <Section title={text.amount}>
        <dl className="grid gap-3 sm:grid-cols-2">
          <DetailItem
            loading={loading}
            label={text.orderId}
            wide
            value={mono(order?.orderId)}
          />
          <DetailItem
            loading={loading}
            label={text.paid}
            value={amount(purchase?.amountMinor)}
          />
          <DetailItem
            loading={loading}
            label={text.refunds}
            value={amount(totals?.refundedMinor)}
          />
          <DetailItem
            loading={loading}
            label={text.net}
            value={amount(totals?.netMinor)}
          />
          <DetailItem
            loading={loading}
            label={text.refundStatus}
            value={
              totals
                ? {
                    none: text.refundNone,
                    partial: text.refundPartial,
                    full: text.refundFull,
                  }[totals.state]
                : messages.common.noData
            }
          />
          <DetailItem
            loading={loading}
            label={text.kind}
            value={
              purchase
                ? revenueKindLabel(text, typeof kind === "string" ? kind : "")
                : messages.common.noData
            }
          />
        </dl>
        {order && !purchase ? <Notice>{text.orderNoPurchase}</Notice> : null}
        {totals?.currencyMismatch ? (
          <Notice>{text.orderOtherCurrency}</Notice>
        ) : null}
        {totals?.overRefunded ? (
          <Notice>{text.orderOverRefunded}</Notice>
        ) : null}
      </Section>

      <Separator />

      <Section title={text.transactions}>
        {loading ? (
          <Skeleton className="h-14 w-full" />
        ) : (
          <ul className="divide-y border">
            {transactions.map((item) => (
              <li key={item.eventId}>
                <Clickable
                  enableHoverScale={false}
                  tapScale={1}
                  aria-pressed={item === shown}
                  className={cn(
                    "flex h-auto w-full items-start justify-between gap-3 px-3 py-2.5 text-left hover:bg-muted/50",
                    item === shown && "bg-muted",
                  )}
                  onClick={() =>
                    setChosen({ event: event.eventId, shown: item.eventId })
                  }
                >
                  <span className="min-w-0 space-y-1">
                    <span className="block font-medium">
                      {item.fact === "purchase" ? text.purchase : text.refunds}
                    </span>
                    <span className="block text-muted-foreground">
                      {time(item.occurredAt)}
                    </span>
                    {item.fact === "refund" ? (
                      <span className="block text-muted-foreground">
                        {text.refundId}:{" "}
                        {mono(String(item.properties.refundId))}
                      </span>
                    ) : null}
                  </span>
                  <span className="shrink-0 font-mono tabular-nums">
                    {item.fact === "refund" ? "−" : ""}
                    {money(item, item.amountMinor)}
                  </span>
                </Clickable>
              </li>
            ))}
          </ul>
        )}
        {order && refundCount > order.refunds.length ? (
          <Notice>
            {formatI18nTemplate(text.orderRefundsLimited, {
              shown: numberFormat(locale, order.refunds.length),
              total: numberFormat(locale, refundCount),
            })}
          </Notice>
        ) : null}
      </Section>

      <Separator />

      <Section title={text.extraData}>
        {loading ? (
          <Skeleton className="h-10 w-full" />
        ) : (
          <>
            {flat.length ? (
              <dl className="grid gap-3 sm:grid-cols-2">
                {flat.map(([key, value]) => (
                  <DetailItem
                    key={key}
                    label={key}
                    value={<span className="break-words">{String(value)}</span>}
                  />
                ))}
              </dl>
            ) : null}
            {nested.length ? (
              <JsonTreePanel
                value={Object.fromEntries(nested)}
                labels={labels}
              />
            ) : null}
            {extra.length ? null : (
              <p className="text-muted-foreground">{text.noExtraData}</p>
            )}
          </>
        )}
      </Section>

      <Separator />

      {loading || linked ? (
        <EventContextSections
          locale={locale}
          messages={messages}
          context={context}
          loading={loading}
          onOpenVisitor={onOpenVisitor}
          onOpenSession={onOpenSession}
        />
      ) : (
        <Notice>{text.orderUnlinked}</Notice>
      )}

      {shown ? (
        <Disclosure title={text.technicalDetails}>
          <dl className="grid gap-3 text-foreground sm:grid-cols-2">
            <DetailItem
              label={labels.eventId}
              wide
              value={mono(shown.eventId)}
            />
            <DetailItem
              label={labels.eventName}
              value={mono(`@${shown.fact}`)}
            />
            <DetailItem
              label={labels.receivedAt}
              value={time(shown.receivedAt)}
            />
          </dl>
          <EventRecordPayloadState
            value={shown.properties}
            labels={labels}
            loading={false}
          />
        </Disclosure>
      ) : null}
    </div>
  );
}
