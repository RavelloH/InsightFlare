import {
  averageNumbers,
  calculateArithmetic,
  countDistinctBy,
  scalarExtremum,
  sumNumbers,
} from "@/lib/analytics/calculation";
import type { ExploreStatisticSample } from "@/lib/analytics/explore-statistic-values";
import {
  type buildDemoTimeBuckets,
  findDemoTimeBucketIndex,
} from "@/lib/demo/realtime/shared";
import type { DemoVisitFact } from "@/lib/demo/realtime/types";
import type {
  EntityExploreQuery,
  ExploreRow,
} from "@/lib/edge/analytics/contract/operations/explore";

import {
  demoNumericStatisticSample,
  demoStatisticCellBudget,
  demoStatistics,
  resolveDemoStatisticEdges,
} from "./explore-statistics";

export type DemoEntityQuery = Pick<
  EntityExploreQuery,
  "source" | "dimensions" | "measures" | "statistics" | "interval"
>;
type EntityDimension = NonNullable<
  DemoEntityQuery["dimensions"]
>[number]["field"]["field"];
/** One whole Session or site-local Visitor, before any grouping. */
interface DemoEntity {
  readonly siteId: string;
  readonly first: DemoVisitFact;
  readonly last: DemoVisitFact;
  readonly values: {
    readonly views: number;
    readonly sessions: number;
    readonly events: number;
    readonly durationMs: number | null;
    readonly activeSpanMs: number;
  };
}

const byTime = (a: DemoVisitFact, b: DemoVisitFact) =>
  a.startedAt - b.startedAt ||
  (a.visitId < b.visitId ? -1 : a.visitId > b.visitId ? 1 : 0);

/** The Demo counterpart of the D1 Session and Visitor reader. Null means the
 * query is over its budget. */
export function demoEntityRows(
  query: DemoEntityQuery,
  facts: readonly {
    readonly siteId: string;
    readonly visits: readonly DemoVisitFact[];
    /** The Visit each qualifying Event belongs to; absent when standalone. */
    readonly eventVisits: readonly (DemoVisitFact | undefined)[];
  }[],
  buckets: ReturnType<typeof buildDemoTimeBuckets> | undefined,
): ExploreRow[] | null {
  const idOf = (visit: DemoVisitFact) =>
    query.source === "session" ? visit.sessionId : visit.visitorId;
  const entities = facts.flatMap(({ siteId, visits, eventVisits }) => {
    const members = new Map<string, DemoVisitFact[]>();
    for (const visit of [...visits].sort(byTime)) {
      const id = idOf(visit);
      if (!id.trim()) continue;
      const own = members.get(id);
      if (own) own.push(visit);
      else members.set(id, [visit]);
    }
    const events = new Map<string, number>();
    for (const visit of eventVisits)
      if (visit) events.set(idOf(visit), (events.get(idOf(visit)) ?? 0) + 1);
    return [...members].map(([id, own]): DemoEntity => {
      const first = own[0]!;
      const last = own.at(-1)!;
      return {
        siteId,
        first,
        last,
        values: {
          views: own.length,
          sessions: countDistinctBy(
            own,
            (visit) => visit.sessionId.trim() || undefined,
          ),
          events: events.get(id) ?? 0,
          durationMs: sumNumbers(
            own
              .map((visit) => visit.durationMs)
              .filter((value) => Number.isFinite(value) && value >= 0),
            "null",
          ),
          activeSpanMs: last.startedAt - first.startedAt,
        },
      };
    });
  });

  const dimension = (
    { siteId, first, last }: DemoEntity,
    field: EntityDimension,
  ): ExploreRow["dimensions"][string] => {
    const read = () => {
      switch (field) {
        case "site":
          return siteId;
        case "entryPage":
          return first.pathname;
        case "exitPage":
          return last.pathname;
        case "os":
          return first.osVersion;
        case "startedAt":
        case "firstSeenAt":
        case "lastSeenAt": {
          const at = field === "lastSeenAt" ? last.startedAt : first.startedAt;
          const index = buckets && findDemoTimeBucketIndex(buckets, at);
          return index == null ? undefined : buckets![index]?.timestampMs;
        }
        default:
          return first[field];
      }
    };
    const value = read();
    return value === undefined ? { kind: "null" } : { kind: "value", value };
  };

  const dimensions = query.dimensions ?? [];
  const groups = new Map<
    string,
    { dimensions: ExploreRow["dimensions"]; members: DemoEntity[] }
  >();
  if (!dimensions.length) groups.set("[]", { dimensions: {}, members: [] });
  for (const entity of entities) {
    const cells = dimensions.map(
      ({ id, field }) => [id, dimension(entity, field.field)] as const,
    );
    const key = JSON.stringify(cells.map(([, cell]) => cell));
    const group = groups.get(key);
    if (group) group.members.push(entity);
    else if (groups.size >= 1000) return null;
    else
      groups.set(key, {
        dimensions: Object.fromEntries(cells),
        members: [entity],
      });
  }
  if (!demoStatisticCellBudget(query.statistics ?? [], groups.size))
    return null;

  type NumericField = { readonly field: keyof DemoEntity["values"] };
  const sample = (
    entity: DemoEntity,
    { field }: NumericField,
  ): ExploreStatisticSample => {
    const value = entity.values[field];
    return value === null
      ? { kind: "null" }
      : demoNumericStatisticSample({ kind: "value", value });
  };
  const statistics = resolveDemoStatisticEdges<NumericField, DemoEntity>(
    query.statistics,
    entities,
    sample,
  );
  return [...groups].map(([key, { dimensions: cells, members }]) => {
    const total = (field: keyof DemoEntity["values"]) =>
      members.reduce((sum, { values }) => sum + (values[field] ?? 0), 0);
    const bounces = members.filter(({ values }) => values.views === 1).length;
    const ratio = (numerator: number) =>
      members.length
        ? calculateArithmetic("div", numerator, members.length)
        : null;
    const measures = Object.fromEntries(
      query.measures.map((measure): [string, number | null] => {
        if (measure.operation === "metric")
          switch (measure.metric) {
            case "bounces":
              return [measure.id, bounces];
            case "bounceRate":
              return [measure.id, ratio(bounces)];
            case "viewsPerSession":
              return [measure.id, ratio(total("views"))];
            case "views":
              return [measure.id, total("views")];
            case "visitors":
              return [measure.id, members.length];
            default:
              return [
                measure.id,
                query.source === "session" ? members.length : total("sessions"),
              ];
          }
        const values = members.flatMap((entity) => {
          const value = entity.values[measure.field.field];
          return value === null ? [] : [value];
        });
        if (measure.operation === "count_present")
          return [measure.id, values.length];
        return [
          measure.id,
          measure.operation === "sum"
            ? sumNumbers(values, "null")
            : measure.operation === "avg"
              ? averageNumbers(values)
              : scalarExtremum(values, measure.operation, (a, b) => a - b),
        ];
      }),
    );
    const stats = demoStatistics<NumericField, DemoEntity>(
      statistics,
      [...members].sort((a, b) => byTime(a.first, b.first)),
      sample,
    );
    return {
      key,
      dimensions: cells,
      measures: { ...measures, ...stats.measures },
      ...(stats.statistics ? { statistics: stats.statistics } : {}),
    };
  });
}
