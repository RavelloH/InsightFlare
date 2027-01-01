import {
  createDemoCustomEventFacts,
  type DemoCustomEventFact,
  demoEventFilterFields,
} from "@/lib/demo/realtime/events-facts";
import { demoEventRecordPayload } from "@/lib/demo/realtime/events-payload";
import {
  buildCanonicalDemoFacts,
  canonicalFieldValue,
} from "@/lib/demo/realtime/fact-filters";
import type {
  DemoFactDataset,
  DemoQueryFilters,
  DemoVisitFact,
} from "@/lib/demo/realtime/types";
import { analyticsFilterRegistry } from "@/lib/edge/analytics/contract";
import {
  type FilterDocument,
  type FilterExpression,
  FilterValidationError,
} from "@/lib/filter-contract";
import { evaluateFilterDocument } from "@/lib/filter-contract/filter-evaluator";

function filterDocumentFor(
  filters: DemoQueryFilters | FilterDocument,
): FilterDocument {
  return "version" in filters
    ? filters
    : (filters.filterDocument ?? { version: 1, root: null });
}

function hasPayloadOrEventIdentityCondition(
  expression: FilterExpression,
): boolean {
  if (expression.kind === "condition") {
    return (
      expression.target.kind === "event-payload" ||
      (expression.target.kind === "field" &&
        ["event.name", "event.key", "event.source"].includes(
          expression.target.field,
        ))
    );
  }
  if (expression.kind === "not") {
    return hasPayloadOrEventIdentityCondition(expression.child);
  }
  return expression.children.some(hasPayloadOrEventIdentityCondition);
}

export function filterDemoCustomEventsByPayload(
  events: DemoCustomEventFact[],
  filters: DemoQueryFilters | FilterDocument,
  options: {
    readonly allVisits?: readonly DemoVisitFact[];
    readonly matchingEventIds?: ReadonlySet<string>;
  } = {},
): DemoCustomEventFact[] {
  if (options.matchingEventIds)
    return events.filter(({ eventId }) =>
      options.matchingEventIds!.has(eventId),
    );
  const document = filterDocumentFor(filters);
  const root = document.root;
  if (!root) return events;
  if (!hasPayloadOrEventIdentityCondition(root)) return events;
  if (events.length === 0) return [];

  const visitsById = new Map<string, DemoVisitFact>();
  for (const visit of options.allVisits ?? []) {
    if (!visitsById.has(visit.visitId)) visitsById.set(visit.visitId, visit);
  }
  for (const event of events) {
    if (!visitsById.has(event.visit.visitId)) {
      visitsById.set(event.visit.visitId, event.visit);
    }
  }
  const uniqueVisits = [...visitsById.values()];
  const dataset = {
    from: 0,
    to: 0,
    viewWeight: 1,
    visits: uniqueVisits,
    sessions: new Map(),
    visitors: new Map(),
  } satisfies DemoFactDataset;
  const facts = buildCanonicalDemoFacts(dataset);
  const fieldsForVisit = (visit: DemoVisitFact) =>
    Object.fromEntries(
      [...analyticsFilterRegistry.keys()].flatMap((fieldId) => {
        const value = canonicalFieldValue(visit, fieldId, facts);
        return value === undefined ? [] : [[fieldId, value]];
      }),
    );

  const scope =
    "scope" in filters &&
    (filters.scope === "session" || filters.scope === "visitor")
      ? filters.scope
      : "event";

  const eventsById = new Map<string, DemoCustomEventFact>();
  for (const event of events) {
    eventsById.set(event.eventId, event);
  }
  if (scope !== "event") {
    for (const witness of createDemoCustomEventFacts(uniqueVisits)) {
      if (!eventsById.has(witness.eventId)) {
        eventsById.set(witness.eventId, witness);
      }
    }
  }

  const pages = uniqueVisits.map((visit) => ({
    kind: "page" as const,
    id: visit.visitId,
    visitId: visit.visitId,
    sessionId: visit.sessionId,
    visitorId: visit.visitorId,
    time: visit.startedAt,
    fields: fieldsForVisit(visit),
  }));
  const evaluatorEvents = [...eventsById.values()].map((event) => ({
    kind: "event" as const,
    id: event.eventId,
    visitId: event.visit.visitId,
    sessionId: event.visit.sessionId,
    visitorId: event.visit.visitorId,
    time: event.occurredAt,
    fields: {
      ...fieldsForVisit(event.visit),
      ...demoEventFilterFields(event),
    },
    payload: demoEventRecordPayload(event),
  }));

  let minTime = Infinity;
  let maxTime = -Infinity;
  for (const page of pages) {
    if (page.time < minTime) minTime = page.time;
    if (page.time > maxTime) maxTime = page.time;
  }
  for (const event of evaluatorEvents) {
    if (event.time < minTime) minTime = event.time;
    if (event.time > maxTime) maxTime = event.time;
  }
  const fallbackRange =
    Number.isFinite(minTime) && Number.isFinite(maxTime)
      ? {
          startMs: Math.floor(minTime),
          endExclusiveMs: Math.floor(maxTime) + 1,
        }
      : { startMs: 0, endExclusiveMs: 1 };
  const candidateRange =
    "candidateRange" in filters && filters.candidateRange
      ? filters.candidateRange
      : fallbackRange;
  const coverageRange = {
    startMs: Math.min(candidateRange.startMs, fallbackRange.startMs),
    endExclusiveMs: Math.max(
      candidateRange.endExclusiveMs,
      fallbackRange.endExclusiveMs,
    ),
  };
  const reportingTimeZone =
    "reportingTimeZone" in filters && filters.reportingTimeZone
      ? filters.reportingTimeZone
      : "UTC";
  const capturedAtMs =
    "capturedAtMs" in filters && filters.capturedAtMs !== undefined
      ? filters.capturedAtMs
      : candidateRange.endExclusiveMs - 1;

  try {
    const matching = evaluateFilterDocument(
      document,
      {
        pages,
        events: evaluatorEvents,
        coverageRange,
      },
      {
        scope,
        candidateRange,
        reportingTimeZone,
        capturedAtMs,
      },
    ).matchingEventIds;
    return events.filter((event) => matching.has(event.eventId));
  } catch (error) {
    if (error instanceof FilterValidationError) return [];
    throw error;
  }
}
