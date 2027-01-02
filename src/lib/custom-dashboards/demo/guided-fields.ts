import type { CanvasCardSelection } from "@/lib/custom-dashboards/contract/canvas-http";
import type { AnalysisCard } from "@/lib/custom-dashboards/presets/analyses";
import {
  assembleAnalysis,
  eventQuery,
  propertyField,
} from "@/lib/custom-dashboards/presets/analyses";
import {
  EXAMPLE_LIMITS,
  maskedExamples,
  personalPaths,
} from "@/lib/custom-dashboards/presets/examples";
import {
  answerable,
  coverage,
  eventFields,
  type GuidedField,
  type GuidedFields,
  pairCandidates,
  sensitiveField,
  withheldField,
} from "@/lib/custom-dashboards/presets/guided";
import { countOf } from "@/lib/custom-dashboards/presets/recipes";
import {
  fetchEventRecordDetail,
  fetchEventsRecords,
  fetchEventTypeFields,
  fetchEventTypeFieldValues,
} from "@/lib/dashboard/client/data/events";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import { parseEventKey } from "@/lib/edge/analytics/contract/event-identity";

import { readDemoAnalysisCards } from "./custom-analyses";
import { readDemoEventMeaning } from "./event-meaning";

const grouped = (field: GuidedField) =>
  propertyField(field.path, field.valueType as "string" | "number");

/** One row of a probe: its groups and figures by name. */
type ProbeRow = Readonly<Record<string, string | null>>;

/** Whether each value of one field always comes with the same one of the other. */
function oneToOne(rows: readonly ProbeRow[]) {
  const distinct = (key: string) => new Set(rows.map((row) => row[key])).size;
  return (
    rows.length > 0 &&
    distinct("first") === rows.length &&
    distinct("second") === rows.length
  );
}

/** The reads that show what an event carries and which fields repeat. */
function guidedProbes(
  siteId: string,
  eventKey: string,
  pairs: ReturnType<typeof pairCandidates>,
) {
  const source = { type: "site" as const, siteId };
  const probe = (
    id: string,
    dimensions: Record<string, object>,
    measures: Record<string, ReturnType<typeof countOf>>,
  ): AnalysisCard => ({
    id,
    title: id,
    size: "fat",
    recipe: {
      chart: "category-bar",
      queries: [
        eventQuery("rows", source, [eventKey], {
          dimensions,
          measures,
          top: Object.keys(measures)[0]!,
        }),
      ],
      bind: {
        category: [Object.keys(dimensions)[0]!],
        ...(Object.keys(dimensions)[1]
          ? { series: [Object.keys(dimensions)[1]!] }
          : {}),
        value: ["events"],
      },
    },
  });
  const events = { events: countOf("event") };
  return assembleAnalysis(
    source,
    [
      probe(
        "sources",
        { source: { kind: "event", field: "source" } },
        {
          ...events,
          visitors: countOf("visitor"),
          sessions: countOf("session"),
        },
      ),
      probe("pages", { page: { kind: "visit", field: "pathname" } }, events),
      ...pairs.map(([first, second], index) =>
        probe(
          `pair-${index}`,
          { first: grouped(first), second: grouped(second) },
          events,
        ),
      ),
    ],
    undefined,
  );
}

/** The latest records, put through what the server puts them through. */
async function readExamples(
  siteId: string,
  eventKey: string,
  eventName: string | undefined,
  window: TimeWindow,
  signal: AbortSignal,
) {
  try {
    const { data } = await fetchEventsRecords(siteId, window, undefined, {
      eventName,
      limit: EXAMPLE_LIMITS.examples,
      signal,
      strict: true,
    });
    const details = await Promise.all(
      data.items.map(({ eventId }) =>
        fetchEventRecordDetail(siteId, eventId, window, { signal }),
      ),
    );
    const payloads = details.map(({ data: detail }) =>
      JSON.stringify(detail?.eventData ?? null),
    );
    return {
      personal: personalPaths(payloads),
      examples: maskedExamples(payloads, (path, value) =>
        sensitiveField(eventKey, path, typeof value === "number"),
      ),
    };
  } catch {
    signal.throwIfAborted();
    return { personal: new Set<string>(), examples: [] };
  }
}

/** What the Worker reads at once, asked of the browser's demo data. */
export async function readDemoGuidedFields(
  siteId: string,
  eventKey: string,
  window: TimeWindow,
  signal: AbortSignal,
): Promise<GuidedFields> {
  const read = { eventKey, signal, strict: true } as const;
  const { data } = await fetchEventTypeFields(
    siteId,
    window,
    undefined,
    undefined,
    { ...read, limit: 200 },
  );
  const parsed = parseEventKey(eventKey);
  const eventName = parsed?.system ? eventKey : parsed?.name;
  const { personal, examples } = await readExamples(
    siteId,
    eventKey,
    eventName,
    window,
    signal,
  );
  const fields = await Promise.all(
    eventFields(
      data.items.map(({ path, valueType, events }) => ({
        path,
        valueType,
        events,
        values: [],
        moreValues: false,
      })),
    ).map(async (field) => {
      // As on the server: a list or two types make no one set of values.
      if (
        !answerable(field) ||
        sensitiveField(eventKey, field.path, field.valueType === "number")
      )
        return field;
      const { data: values } = await fetchEventTypeFieldValues(
        siteId,
        window,
        eventName,
        field.path,
        field.valueType,
        undefined,
        { limit: 20, signal, strict: true },
      );
      return withheldField(
        eventKey,
        {
          ...field,
          values: values.items,
          moreValues: values.pagination.hasMore,
        },
        personal.has(field.path),
      );
    }),
  );
  const pairs = pairCandidates(eventKey, fields);
  const probes = guidedProbes(siteId, eventKey, pairs);
  if (!probes.ok) throw new Error("invalid_request");
  const selection: CanvasCardSelection = {
    timeRange: {
      kind: "absolute",
      from: new Date(window.from).toISOString(),
      to: new Date(window.to).toISOString(),
      timeZone: window.timeZone,
    },
    interval: "day",
    comparison: "off",
  };
  const [sources, pages, ...paired] = await Promise.all(
    probes.config.cards.map(async (card) => {
      const [item] = (
        await readDemoAnalysisCards(
          siteId,
          [card.id],
          selection,
          probes.config,
          signal,
        )
      ).cards;
      const query = item && "data" in item ? item.data.queries[0] : undefined;
      if (!query || query.status === "error") throw new Error("request_failed");
      return query.current.rows.map(({ values }) =>
        Object.fromEntries(
          Object.entries(values).map(([id, cell]) => [
            id,
            cell.kind === "value" && cell.value !== ""
              ? String(cell.value)
              : null,
          ]),
        ),
      );
    }),
  );
  return {
    fields,
    context: {
      visitors: coverage(sources!, "visitors"),
      sessions: coverage(sources!, "sessions"),
      pages: !pages!.length || pages!.some((row) => row.page !== null),
      distinct: {
        visitors: sources!.reduce((sum, row) => sum + Number(row.visitors), 0),
        sessions: sources!.reduce((sum, row) => sum + Number(row.sessions), 0),
      },
      records: sources!.reduce((sum, row) => sum + Number(row.events), 0),
      twins: pairs.flatMap(([first, second], index) =>
        oneToOne(paired[index]!) ? [[first.path, second.path]] : [],
      ),
    },
    examples,
    meaning: readDemoEventMeaning(siteId, eventKey),
    open: data.pagination.hasMore,
  };
}
