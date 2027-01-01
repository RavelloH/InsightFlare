import type { CanvasTransform } from "@/lib/analytics/canvas-transforms-schema";
import type { DashboardCardV2 } from "@/lib/custom-dashboards/contract/config-v2";
import { visualizationDatasets } from "@/lib/custom-dashboards/query/canvas-card-schema";

type ExploreQuery = Extract<
  DashboardCardV2["queries"][number],
  { kind: "explore" }
>;

/** Dimensions whose filter reads the very column they group by. All
 * session-entry-attributed acquisition dimensions (referrer and UTM fields)
 * are excluded because their filters read session entry rather than the raw
 * grouped visit column. */
export const VISIT_GROUP_FILTERS: Readonly<Record<string, string>> = {
  pathname: "page.path",
  title: "page.title",
  hostname: "page.hostname",
  country: "geo.country",
  region: "geo.region",
  city: "geo.city",
  browser: "client.browser",
  os: "client.os",
  deviceType: "client.deviceType",
};
/** Shortest period of each length, clock changes included. */
const SHORTEST_PERIOD_MS: Readonly<Record<string, number>> = {
  minute: 60_000,
  hour: 1_800_000,
  day: 82_800_000,
  week: 7 * 82_800_000,
  month: 28 * 82_800_000,
};
/** Printable ASCII without outer spaces: the database and the filter language
 * then agree on trimming and letter case, so no exact match can be lost. */
const PLAIN = /^[!-~](?:[ -~]*[!-~])?$/;

/**
 * The condition a query may read with instead of reading every further page,
 * when its result is only used by one filter step.
 *
 * The step still runs, so the condition only has to keep each matching group
 * whole. It is offered when every group left fits one page: all dimensions
 * except time are fixed to one value and the periods are few. One such read
 * then replaces at least one page, and never adds a read.
 */
export function pushedCanvasFilter(
  card: {
    readonly transforms: readonly CanvasTransform[];
    readonly visualization: unknown;
  },
  query: ExploreQuery,
  live: ReadonlySet<string> | undefined,
  window: { readonly from: number; readonly to: number },
  pageSize: number,
): string | undefined {
  const { definition } = query;
  if (
    !live ||
    query.source.type !== "site" ||
    "capability" in definition ||
    definition.source !== "visit" ||
    definition.statistics?.length ||
    // A bounce is a property of the whole Session, not of the rows kept.
    definition.measures.some(
      (measure) =>
        measure.operation === "metric" &&
        (measure.metric === "bounces" || measure.metric === "bounceRate"),
    ) ||
    visualizationDatasets(card.visualization).has(query.id)
  )
    return undefined;
  const readers = card.transforms.filter(
    ({ id, inputs }) => live.has(id) && inputs.includes(query.id),
  );
  const [step] = readers;
  if (readers.length !== 1 || step?.kind !== "filter") return undefined;
  const { mode, predicates } = step.params;
  if (mode !== "all" && predicates.length > 1) return undefined;

  const conditions: string[] = [];
  for (const { id, field } of definition.dimensions ?? []) {
    if (field.field === "visitedAt") {
      const shortest = SHORTEST_PERIOD_MS[definition.interval ?? ""];
      if (!shortest || (window.to - window.from) / shortest + 2 > pageSize)
        return undefined;
      continue;
    }
    const target = VISIT_GROUP_FILTERS[field.field];
    const fixed = predicates.find(
      (predicate) => predicate.fieldId === id && predicate.operator === "eq",
    );
    if (
      !target ||
      !fixed ||
      !("value" in fixed) ||
      typeof fixed.value !== "string" ||
      !PLAIN.test(fixed.value)
    )
      return undefined;
    conditions.push(`${target} eq ${JSON.stringify(fixed.value)}`);
  }
  return conditions.length ? conditions.join(" and ") : undefined;
}

/** Only the split consumes this input. Rank by the full window before
 * grouping by time, with no discarded rows needed for an Other series. */
export function pushedPageSeriesLimit(
  card: {
    readonly transforms: readonly CanvasTransform[];
    readonly visualization: unknown;
  },
  query: ExploreQuery,
) {
  const definition = query.definition;
  if (
    query.source.type !== "site" ||
    "capability" in definition ||
    definition.source !== "visit" ||
    !definition.interval ||
    visualizationDatasets(card.visualization).has(query.id)
  )
    return;
  const readers = card.transforms.filter((step) =>
    step.inputs.includes(query.id),
  );
  const [step] = readers;
  if (readers.length !== 1 || step?.kind !== "seriesSplit") return;
  const { other, ranking, seriesField, periodKeys, weightField, limit } =
    step.params;
  const [time, path] = definition.dimensions ?? [];
  if (
    other === "off" &&
    !ranking &&
    periodKeys.length === 1 &&
    time?.field.field === "visitedAt" &&
    time.id === periodKeys[0] &&
    path?.field.field === "pathname" &&
    path.id === seriesField &&
    definition.measures[0]?.id === weightField
  )
    return limit;
}
