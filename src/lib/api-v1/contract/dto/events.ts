import {
  EVENT_IDENTIFIER_LIMITS,
  type EventRejection,
  SERVER_EVENT_LIMITS,
} from "@insightflare/sdk-core/protocol";
import { PURCHASE_KINDS } from "@insightflare/sdk-core/registry";
import { z } from "zod";

/**
 * Published contract of `POST /api/v1/events`. It documents the operation; the
 * handler validates each event with `validateServerEvent`, which also checks
 * the original number tokens and reports rejections per event. The tests keep
 * the two in step.
 */

const identifier = (max: number, description: string) =>
  z.string().min(1).max(max).describe(description);

const eventFields = {
  eventId: identifier(
    EVENT_IDENTIFIER_LIMITS.eventId,
    "Stable ID that you choose, unique in the site. Retries with the same ID are counted once.",
  ),
  occurredAt: z
    .string()
    .datetime({ offset: true })
    .optional()
    .describe(
      "When the event happened. At most 30 days in the past or 5 minutes in the future. Defaults to the receive time; send it when you may retry later.",
    ),
  visitId: identifier(
    EVENT_IDENTIFIER_LIMITS.visitId,
    "Page visit the event belongs to, from `insightflare.getVisitId()` in the browser. The session and visitor are taken from that visit, so do not combine it with sessionId, visitorId, or userId. An unknown visit is not an error, but the event then has no visitor. Omit it or send null when there is none.",
  )
    .nullable()
    .optional(),
  sessionId: identifier(
    EVENT_IDENTIFIER_LIMITS.sessionId,
    "Session ID, for events without a visitId.",
  )
    .nullable()
    .optional(),
  visitorId: identifier(
    EVENT_IDENTIFIER_LIMITS.visitorId,
    "Visitor ID, for events without a visitId.",
  )
    .nullable()
    .optional(),
  userId: identifier(
    EVENT_IDENTIFIER_LIMITS.userId,
    "Your own user ID, for events without a visitId.",
  )
    .nullable()
    .optional(),
};

const businessId = (description: string) =>
  identifier(EVENT_IDENTIFIER_LIMITS.businessId, description);
const currency = (description: string) =>
  z
    .string()
    .regex(/^[A-Z]{3}$/)
    .describe(description);
const amountMinor = (min: number, description: string) =>
  z.number().int().min(min).max(Number.MAX_SAFE_INTEGER).describe(description);

const PurchaseEventSchema = z
  .object({
    ...eventFields,
    name: z.literal("@purchase"),
    properties: z
      .looseObject({
        orderId: businessId(
          "Your order ID. A site counts one purchase per orderId.",
        ),
        amountMinor: amountMinor(
          0,
          "Total the customer paid, after discounts and including tax and shipping, as an integer in the currency's minor unit: 1999 is 19.99 USD, 1000 is 1000 JPY.",
        ),
        currency: currency(
          "Uppercase ISO 4217 code of a currency in use, such as USD.",
        ),
        kind: z
          .enum(PURCHASE_KINDS)
          .optional()
          .describe(
            "`one_time` for a single purchase, `initial` for the first payment of a subscription, `renewal` for later ones. Omit it if you do not distinguish them.",
          ),
      })
      .describe(
        "Other properties are stored with the event but not used for revenue.",
      ),
  })
  .describe(
    "A confirmed payment. Requires the `events:system:write` scope. If an orderId is sent again, only its first purchase is kept, including its visitId and kind.",
  );

const RefundEventSchema = z
  .object({
    ...eventFields,
    name: z.literal("@refund"),
    properties: z.looseObject({
      refundId: businessId(
        "Your refund ID. Use a new one for each partial refund.",
      ),
      orderId: businessId("orderId of the refunded purchase."),
      amountMinor: amountMinor(
        1,
        "Refunded amount as a positive integer in the currency's minor unit.",
      ),
      currency: currency("Currency of the refunded purchase."),
    }),
  })
  .describe(
    "A confirmed full or partial refund. Requires the `events:system:write` scope.",
  );

const OrdinaryEventSchema = z
  .object({
    ...eventFields,
    name: z
      .string()
      .max(EVENT_IDENTIFIER_LIMITS.name)
      .regex(/^[^@]/)
      .describe(
        "Event name. Names starting with @ or # are reserved for system events.",
      ),
    properties: z
      .record(z.string(), z.unknown())
      .optional()
      .describe("JSON object of at most 16 KiB, 500 values, and 8 levels."),
  })
  .describe("An event of your own. Requires the `events:write` scope.");

export const ServerEventInputSchema = z.union([
  PurchaseEventSchema,
  RefundEventSchema,
  OrdinaryEventSchema,
]);

export const ServerEventsRequestSchema = z.object({
  siteId: z.string().min(1).describe("Site that the events belong to."),
  version: z.literal(1).optional().describe("Protocol version."),
  events: z
    .array(ServerEventInputSchema)
    .min(1)
    .max(SERVER_EVENT_LIMITS.maxBatchEvents)
    .describe(
      "Events to store. A single event can instead be sent inline, with its fields next to siteId.",
    ),
});

const EVENT_REJECTIONS = [
  "invalid_event",
  "invalid_event_id",
  "invalid_event_name",
  "reserved_event_name",
  "event_write_forbidden",
  "system_event_forbidden",
  "system_event_source_forbidden",
  "invalid_identity",
  "invalid_occurred_at",
  "occurred_at_out_of_range",
  "invalid_properties",
  "properties_too_large",
  "invalid_system_properties",
  "duplicate_event_id",
] as const satisfies readonly (EventRejection | "duplicate_event_id")[];

export const ServerEventsResponseSchema = z
  .object({
    data: z
      .object({
        durability: z
          .literal("accepted")
          .describe(
            "Accepted events are stored durably but may not be in reports yet.",
          ),
        accepted: z.number().int().min(0),
        rejected: z.number().int().min(0),
        results: z.array(
          z
            .object({
              index: z.number().int().min(0),
              eventId: z.string().nullable(),
              status: z.enum(["accepted", "rejected"]),
              error: z.enum(EVENT_REJECTIONS).optional(),
            })
            .strict(),
        ),
      })
      .strict(),
    meta: z
      .object({
        requestId: z.string().min(1),
        generatedAt: z.string().datetime({ offset: true }),
      })
      .strict(),
  })
  .strict();
