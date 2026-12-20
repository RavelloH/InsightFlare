import { SITE_SEARCH_REPORT_KEY } from "@/lib/dashboard/site-search-report-key";
import type { AnalyticsProviderRegistry } from "@/lib/edge/analytics/application/provider-registry";
import { typedQueryProviderFor } from "@/lib/edge/analytics/application/provider-registry";
import { EMPTY_FILTER_DOCUMENT } from "@/lib/edge/analytics/contract";
import {
  eventTargetKey,
  eventTargetName,
  FILE_DOWNLOAD_EVENT_KEY,
  FORM_FIELD_EVENT_KEY,
  NOT_FOUND_EVENT_KEY,
} from "@/lib/edge/analytics/contract/event-identity";
import { supplementalReportKind } from "@/lib/edge/analytics/contract/supplemental-event-report";
import {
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
  queryEventsTrendFromD1,
  queryEventTypeTrendFromD1,
} from "@/lib/edge/analytics/providers/d1/internal/events-trend";
import { readFileDownloadReport } from "@/lib/edge/analytics/providers/d1/internal/file-download-report";
import { readFormFieldReport } from "@/lib/edge/analytics/providers/d1/internal/form-field-report";
import { readNotFoundReport } from "@/lib/edge/analytics/providers/d1/internal/not-found-report";
import { readSiteSearchReport } from "@/lib/edge/analytics/providers/d1/internal/site-search-report";
import { readSupplementalEventReport } from "@/lib/edge/analytics/providers/d1/internal/supplemental-report";
import { readWebMcpReport } from "@/lib/edge/analytics/providers/d1/internal/webmcp-report";
import { readSiteEventRecords } from "@/lib/edge/analytics/providers/d1/operations/site-event-records";
import { WEBMCP_EVENT_KEY } from "@/lib/events/webmcp";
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
        const data = await queryEventsSummaryFromD1(
          options.env,
          options.siteId,
          timeWindow(request.time),
          request.filters ?? EMPTY_FILTER_DOCUMENT,
        );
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
        const reportKind =
          request.context.policy.audience === "private-dashboard"
            ? supplementalReportKind(eventTargetKey(eventName))
            : undefined;
        const includeContext = !reportKind && request.includeContext !== false;
        const includeBreakdowns =
          !reportKind && request.includeBreakdowns !== false;
        const showFormField =
          request.context.policy.audience === "private-dashboard" &&
          eventTargetKey(eventName) === FORM_FIELD_EVENT_KEY;
        const showNotFound =
          request.context.policy.audience === "private-dashboard" &&
          eventTargetKey(eventName) === NOT_FOUND_EVENT_KEY;
        const showDownloads =
          request.context.policy.audience === "private-dashboard" &&
          eventTargetKey(eventName) === FILE_DOWNLOAD_EVENT_KEY;
        const showSiteSearch =
          request.context.policy.audience === "private-dashboard" &&
          eventTargetKey(eventName) === SITE_SEARCH_REPORT_KEY;
        const showWebMcp =
          request.context.policy.audience === "private-dashboard" &&
          eventTargetKey(eventName) === WEBMCP_EVENT_KEY;
        const [
          overview,
          trend,
          cards,
          fileDownloadReport,
          notFoundReport,
          siteSearchReport,
          webMcpReport,
          formFieldReport,
          supplementalReport,
        ] = await Promise.all([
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
          showDownloads
            ? measured("event_type_detail.download_report", () =>
                readFileDownloadReport(
                  options.env,
                  options.siteId,
                  timeWindow(request.time),
                  request.filters ?? EMPTY_FILTER_DOCUMENT,
                ),
              )
            : undefined,
          showNotFound
            ? measured("event_type_detail.not_found_report", () =>
                readNotFoundReport(
                  options.env,
                  options.siteId,
                  timeWindow(request.time),
                  request.filters ?? EMPTY_FILTER_DOCUMENT,
                ),
              )
            : undefined,
          showSiteSearch
            ? measured("event_type_detail.site_search_report", () =>
                readSiteSearchReport(
                  options.env,
                  options.siteId,
                  timeWindow(request.time),
                  request.filters ?? EMPTY_FILTER_DOCUMENT,
                ),
              )
            : undefined,
          showWebMcp
            ? measured("event_type_detail.webmcp_report", () =>
                readWebMcpReport(
                  options.env,
                  options.siteId,
                  timeWindow(request.time),
                  request.filters ?? EMPTY_FILTER_DOCUMENT,
                ),
              )
            : undefined,
          showFormField
            ? measured("event_type_detail.form_field_report", () =>
                readFormFieldReport(
                  options.env,
                  options.siteId,
                  timeWindow(request.time),
                  request.filters ?? EMPTY_FILTER_DOCUMENT,
                ),
              )
            : undefined,
          reportKind
            ? measured("event_type_detail.supplemental_report", () =>
                readSupplementalEventReport(
                  options.env,
                  options.siteId,
                  timeWindow(request.time),
                  request.filters ?? EMPTY_FILTER_DOCUMENT,
                  reportKind,
                ),
              )
            : undefined,
        ]);
        return {
          value: {
            ...(showSiteSearch ? { siteSearchReport } : {}),
            ...(showFormField ? { formFieldReport } : {}),
            ...(reportKind ? { supplementalReport } : {}),
            ...(showWebMcp ? { webMcpReport } : {}),
            ...(showNotFound ? { notFoundReport } : {}),
            ...(showDownloads ? { fileDownloadReport } : {}),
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
        return {
          value: await queryEventRecordDetailFromD1(
            options.env,
            options.siteId,
            stringField(request, "eventId"),
            timeWindow(request.time),
          ),
        };
      }),
    );
}
