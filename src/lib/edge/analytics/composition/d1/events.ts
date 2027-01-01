import { AnalyticsProviderDomainError } from "@/lib/edge/analytics/application/errors";
import type { AnalyticsProviderRegistry } from "@/lib/edge/analytics/application/provider-registry";
import { typedQueryProviderFor } from "@/lib/edge/analytics/application/provider-registry";
import { EMPTY_FILTER_DOCUMENT } from "@/lib/edge/analytics/contract";
import { eventTargetName } from "@/lib/edge/analytics/contract/event-identity";
import {
  type EventSummaryCards,
  mapEventAnalyticsContextCards,
  mapEventField,
  mapEventFieldValue,
  mapEventSummaryCards,
  mapEventTabs,
  mapTabs,
} from "@/lib/edge/analytics/providers/d1/internal/core";
import {
  EVENT_CONTEXT_CARD_KEYS,
  queryEventAnalyticsContextCardsFromD1,
} from "@/lib/edge/analytics/providers/d1/internal/events-context";
import {
  queryEventFieldSamplesFromD1,
  queryEventFieldTwinsFromD1,
  queryEventPayloadsFromD1,
} from "@/lib/edge/analytics/providers/d1/internal/events-field-samples";
import {
  queryEventFieldsPageFromD1,
  queryEventFieldValuesPageFromD1,
} from "@/lib/edge/analytics/providers/d1/internal/events-fields";
import {
  decodeEventFieldCursor,
  decodeEventFieldValueCursor,
} from "@/lib/edge/analytics/providers/d1/internal/events-fields";
import { queryEventTypeOverviewFromD1 } from "@/lib/edge/analytics/providers/d1/internal/events-overview";
import { queryEventRecordDetailFromD1 } from "@/lib/edge/analytics/providers/d1/internal/events-records";
import {
  decodeEventTypeCursor,
  queryEventsSummaryFromD1,
  queryEventTypePageFromD1,
} from "@/lib/edge/analytics/providers/d1/internal/events-summary";
import {
  queryEventTotalsFromD1,
  queryEventTotalsTrendFromD1,
} from "@/lib/edge/analytics/providers/d1/internal/events-totals";
import {
  queryEventsTrendFromD1,
  queryEventTypeTrendFromD1,
} from "@/lib/edge/analytics/providers/d1/internal/events-trend";
import { withEventOrder } from "@/lib/edge/analytics/providers/d1/internal/revenue-order";
import { readSiteEventRecords } from "@/lib/edge/analytics/providers/d1/operations/site-event-records";
import { InvalidCursorError } from "@/lib/pagination";

import {
  arrayField,
  type D1SiteRuntimeBindings,
  emptyEventContextCards,
  eventTargetField,
  measured,
  numberField,
  stringField,
  timeWindow,
} from "./shared";

const NO_CARDS: EventSummaryCards = {
  event: { name: [] },
  page: { path: [], title: [], hostname: [] },
};

export function registerEventProviders(
  registry: AnalyticsProviderRegistry,
  options: D1SiteRuntimeBindings,
): void {
  registry
    .register(
      "event-types",
      typedQueryProviderFor("event-types", async (input) => {
        const request = input;
        const limit = request.page?.limit ?? numberField(request, "limit", 20);
        const search = stringField(request, "search") || undefined;
        const cursorText = request.page
          ? (request.page.cursor ?? null)
          : stringField(request, "cursor") || null;
        const window = timeWindow(request.time);
        const filters = request.filters ?? EMPTY_FILTER_DOCUMENT;
        // Public shares only ever listed ordinary names; system (business)
        // events would expose new facts such as order counts.
        const typeOptions = {
          ordinaryOnly: request.context.policy.audience === "public-share",
        };
        const cursor = await decodeEventTypeCursor(
          options.env,
          options.siteId,
          window,
          filters,
          search,
          cursorText,
          request.context.policy.audience,
          typeOptions,
        );
        if (cursorText && !cursor) throw new InvalidCursorError("event-types");
        const page = await queryEventTypePageFromD1(
          options.env,
          options.siteId,
          window,
          filters,
          limit,
          search,
          cursor,
          request.context.policy.audience,
          typeOptions,
        );
        return {
          value: {
            items: mapEventTabs([...page.items]),
            pagination: page.pagination,
          },
        };
      }),
    )
    .register(
      "event-summary",
      typedQueryProviderFor("event-summary", async (input) => {
        const request = input;
        const read = [
          options.env,
          options.siteId,
          timeWindow(request.time),
          request.filters ?? EMPTY_FILTER_DOCUMENT,
        ] as const;
        const data = request.totalsOnly
          ? { summary: await queryEventTotalsFromD1(...read), cards: NO_CARDS }
          : await queryEventsSummaryFromD1(...read);
        const events = Number(data.summary.events ?? 0);
        const sessions = Number(data.summary.sessions ?? 0);
        return {
          value: {
            summary: {
              events,
              eventTypes: Number(data.summary.eventTypes ?? 0),
              sessions,
              visitors: Number(data.summary.visitors ?? 0),
              avgEventsPerSession: sessions > 0 ? events / sessions : 0,
            },
            cards: mapEventSummaryCards(data.cards),
          },
        };
      }),
    )
    .register(
      "event-trend",
      typedQueryProviderFor("event-trend", async (input) => {
        const request = input;
        const interval = request.interval ?? "day";
        if (request.totalsOnly) {
          const points = await queryEventTotalsTrendFromD1(
            options.env,
            options.siteId,
            timeWindow(request.time),
            interval,
            request.filters ?? EMPTY_FILTER_DOCUMENT,
          );
          return {
            value: {
              interval,
              series: [],
              data: points.map((point) => ({ ...point, eventsBySeries: {} })),
            },
          };
        }
        return {
          value: {
            interval,
            ...(await queryEventsTrendFromD1(
              options.env,
              options.siteId,
              timeWindow(request.time),
              interval,
              request.filters ?? EMPTY_FILTER_DOCUMENT,
              numberField(request, "limit", 8),
              eventTargetField(request),
            )),
          },
        };
      }),
    )
    .register(
      "event-records",
      typedQueryProviderFor("event-records", async (input) => {
        const request = input;
        return {
          value: await readSiteEventRecords({
            env: options.env,
            siteId: options.siteId,
            window: timeWindow(request.time),
            filters: request.filters ?? EMPTY_FILTER_DOCUMENT,
            audience: request.context.policy.audience,
            sort: {
              field: "occurredAt",
              direction: request.sort?.direction ?? "desc",
            },
            search: stringField(request, "search") || undefined,
            eventName: eventTargetField(request),
            page: request.page ?? { limit: request.limit ?? 80, cursor: null },
          }),
        };
      }),
    )
    .register(
      "event-field-values",
      typedQueryProviderFor("event-field-values", async (input) => {
        const request = input;
        const eventName = eventTargetField(request);
        const fieldPath = stringField(request, "fieldPath");
        const fieldValueType = stringField(request, "fieldValueType");
        const limit = request.page?.limit ?? numberField(request, "limit", 25);
        const search = stringField(request, "search") || undefined;
        const window = timeWindow(request.time);
        const filters = request.filters ?? EMPTY_FILTER_DOCUMENT;
        const cursorText = request.page
          ? (request.page.cursor ?? null)
          : stringField(request, "cursor") || null;
        const cursor = await decodeEventFieldValueCursor(
          options.env,
          options.siteId,
          window,
          filters,
          eventName,
          fieldPath,
          fieldValueType,
          search,
          cursorText,
          request.context.policy.audience,
        );
        if (cursorText && !cursor)
          throw new InvalidCursorError("event-field-values");
        const page = await queryEventFieldValuesPageFromD1(
          options.env,
          options.siteId,
          window,
          filters,
          eventName,
          fieldPath,
          fieldValueType,
          limit,
          search,
          cursor,
          request.context.policy.audience,
        );
        return {
          value: {
            eventName: eventName ? eventTargetName(eventName) : undefined,
            fieldPath,
            fieldValueType,
            data: {
              items: page.items.map(mapEventFieldValue),
              pagination: page.pagination,
            },
          },
        };
      }),
    )
    .register(
      "event-fields",
      typedQueryProviderFor("event-fields", async (input) => {
        const request = input;
        const eventName = eventTargetField(request);
        const limit = request.page?.limit ?? numberField(request, "limit", 100);
        const window = timeWindow(request.time);
        const filters = request.filters ?? EMPTY_FILTER_DOCUMENT;
        const cursorText = request.page
          ? (request.page.cursor ?? null)
          : stringField(request, "cursor") || null;
        const bounded = request.catalogMode !== undefined;
        if (
          bounded &&
          (!eventName ||
            !request.eventKey ||
            filters.root ||
            cursorText ||
            !request.context.policy.allowedDetails.has("event.payload") ||
            !request.context.policy.allowedFilters.has("event.payload"))
        ) {
          throw new AnalyticsProviderDomainError({
            kind: "capability-denied",
            capability: "event.payload",
          });
        }
        if (
          eventName &&
          bounded &&
          request.catalogMode !== "analysis-generation"
        ) {
          const read = [
            options.env,
            options.siteId,
            window,
            eventName,
          ] as const;
          return {
            value: {
              eventName: eventTargetName(eventName),
              data: {
                items: [],
                pagination: {
                  limit,
                  returned: 0,
                  hasMore: false,
                  nextCursor: null,
                },
              },
              ...(request.catalogMode === "field-samples"
                ? { samples: await queryEventFieldSamplesFromD1(...read) }
                : request.catalogMode === "payloads"
                  ? { payloads: await queryEventPayloadsFromD1(...read) }
                  : {
                      twins: await queryEventFieldTwinsFromD1(
                        ...read,
                        request.fieldPairs ?? [],
                      ),
                    }),
            },
          };
        }
        const cursor = await decodeEventFieldCursor(
          options.env,
          options.siteId,
          window,
          filters,
          eventName,
          cursorText,
          request.context.policy.audience,
        );
        if (cursorText && !cursor) throw new InvalidCursorError("event-fields");
        const page = await queryEventFieldsPageFromD1(
          options.env,
          options.siteId,
          window,
          filters,
          eventName,
          limit,
          cursor,
          request.context.policy.audience,
        );
        return {
          value: {
            eventName: eventName ? eventTargetName(eventName) : undefined,
            data: {
              items: page.items.map(mapEventField),
              pagination: page.pagination,
            },
          },
        };
      }),
    )
    .register(
      "event-context",
      typedQueryProviderFor("event-context", async (input) => {
        const request = input;
        const eventName = eventTargetField(request) ?? "";
        const selectedKeys = arrayField(request, "selectedKeys").filter(
          (key): key is (typeof EVENT_CONTEXT_CARD_KEYS)[number] =>
            typeof key === "string" &&
            EVENT_CONTEXT_CARD_KEYS.includes(
              key as (typeof EVENT_CONTEXT_CARD_KEYS)[number],
            ),
        );
        return {
          value: {
            eventName: eventTargetName(eventName),
            cards: mapEventAnalyticsContextCards(
              await measured("event_type_context", () =>
                queryEventAnalyticsContextCardsFromD1(
                  options.env,
                  options.siteId,
                  timeWindow(request.time),
                  request.filters ?? EMPTY_FILTER_DOCUMENT,
                  numberField(request, "limit", 100),
                  eventName,
                  selectedKeys.length > 0 ? selectedKeys : undefined,
                ),
              ),
            ),
          },
        };
      }),
    )
    .register(
      "event-type-detail",
      typedQueryProviderFor("event-type-detail", async (input) => {
        const request = input;
        const eventName = eventTargetField(request) ?? "";
        const includeContext = request.includeContext !== false;
        const includeBreakdowns = request.includeBreakdowns !== false;
        const [overview, trend, cards] = await Promise.all([
          measured("event_type_detail.overview", () =>
            queryEventTypeOverviewFromD1(
              options.env,
              options.siteId,
              timeWindow(request.time),
              request.filters ?? EMPTY_FILTER_DOCUMENT,
              eventName,
              { includeBreakdowns },
            ),
          ),
          measured("event_type_detail.trend", () =>
            queryEventTypeTrendFromD1(
              options.env,
              options.siteId,
              timeWindow(request.time),
              request.interval ?? "day",
              request.filters ?? EMPTY_FILTER_DOCUMENT,
              eventName,
            ),
          ),
          includeContext
            ? measured("event_type_detail.context_cards", () =>
                queryEventAnalyticsContextCardsFromD1(
                  options.env,
                  options.siteId,
                  timeWindow(request.time),
                  request.filters ?? EMPTY_FILTER_DOCUMENT,
                  100,
                  eventName,
                ),
              )
            : Promise.resolve(null),
        ]);
        return {
          value: {
            eventName: eventTargetName(eventName),
            summary: overview.summary,
            trend,
            breakdowns: {
              pages: mapTabs(overview.breakdowns.pages),
              countries: mapTabs(overview.breakdowns.countries),
              devices: mapTabs(overview.breakdowns.devices),
              browsers: mapTabs(overview.breakdowns.browsers),
            },
            cards: cards
              ? mapEventAnalyticsContextCards(cards)
              : emptyEventContextCards(),
          },
        };
      }),
    )
    .register(
      "event-record-detail",
      typedQueryProviderFor("event-record-detail", async (input) => {
        const request = input;
        const { env, siteId } = options;
        const detail = await queryEventRecordDetailFromD1(
          env,
          siteId,
          stringField(request, "eventId"),
          timeWindow(request.time),
        );
        return {
          value: request.includeOrder
            ? await withEventOrder(env, siteId, detail)
            : detail,
        };
      }),
    );
}
