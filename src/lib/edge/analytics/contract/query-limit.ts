/** How many visits, and how many events, Explore may read for one period, and
 * how much of the event properties. The SQL time grows with these, and each
 * kind of filter takes about the same time at its limit: up to a second. */
export const EXPLORE_READ_LIMITS = {
  /** No filter, or one that each visit or event meets by itself. */
  facts: {
    facts: 50_000,
    propertyValues: 500_000,
    propertyBytes: 20 * 1024 * 1024,
  },
  /** Conditions on whole sessions or visitors look for each of these first. */
  entities: {
    facts: 30_000,
    propertyValues: 300_000,
    propertyBytes: 12 * 1024 * 1024,
  },
  /** Sequences, windows and other functions compare the activities of a
   * visitor with each other: a few thousand of them can take seconds. */
  relations: {
    facts: 20_000,
    propertyValues: 200_000,
    propertyBytes: 8 * 1024 * 1024,
  },
} as const;

/** The limit that a refused query went over, for whoever has to narrow it. */
export interface QueryLimitExceeded {
  readonly resource: keyof typeof resources;
  readonly limit: number;
  /** The size of what was asked for. */
  readonly actual: number;
  /** Counting stopped there: the size is at least `actual`. */
  readonly atLeast?: true;
  /** The same query fits if its period starts here. */
  readonly fitsFromMs?: number;
  /** The filter looks at activity outside the period, which counts as well. */
  readonly beyondRange?: true;
  /** The period that the query is compared with is the one that went over. */
  readonly reference?: true;
}

/** What each limit counts, the parameter to change and how. */
const resources = {
  days: ["days", "timeRange", "Use a shorter time range."],
  visits: ["visits to read", "timeRange", "Use a shorter time range."],
  events: [
    "events to read",
    "timeRange",
    "Use a shorter time range. With source=event, eventTargets also narrows this, unless the filter has to look at whole sessions or visitors.",
  ],
  propertyValues: [
    "event property values to read",
    "timeRange",
    "Use a shorter time range, or leave out conditions and fields of event properties.",
  ],
  propertyBytes: [
    "bytes of event properties to read",
    "timeRange",
    "Use a shorter time range, or leave out conditions and fields of event properties.",
  ],
  buckets: [
    "time buckets",
    "interval",
    "Use a longer interval or a shorter time range.",
  ],
  groups: [
    "groups",
    "dimensions",
    "Remove a dimension, use one with fewer values, or add a filter.",
  ],
  comparedGroups: [
    "groups for a comparison, which has a single page",
    "page.limit",
    "Raise page.limit, use dimensions with fewer values, or add a filter.",
  ],
  samples: [
    "values for the statistics",
    "statistics",
    "Use a shorter time range, add a filter, or use measures instead of statistics.",
  ],
  sampleBytes: [
    "bytes of values for the statistics",
    "statistics",
    "Use a shorter time range, or fewer statistics or groups.",
  ],
  cells: ["distribution cells", "statistics", "Use fewer bins or groups."],
} as const;

const count = (value: number) => value.toLocaleString("en-US");

/** The limit and the size in one sentence, and what to change in the next. */
export function describeQueryLimit(exceeded: QueryLimitExceeded): {
  readonly path: string;
  readonly message: string;
  readonly recovery: string;
} {
  const { limit, actual, atLeast, fitsFromMs, beyondRange, reference } =
    exceeded;
  const [unit, path, advice] = resources[exceeded.resource];
  return {
    path:
      reference && path === "timeRange"
        ? "comparison.referenceTimeRange"
        : path,
    message: `${reference ? "The comparison period" : "The query"} has ${atLeast ? "at least " : ""}${count(actual)} ${unit}; the limit is ${count(limit)}.`,
    recovery: beyondRange
      ? "The filter also looks at activity outside the time range. To leave that out, set scope to session or visitor and put time gte @range.start AND before the filter, in parentheses."
      : fitsFromMs === undefined
        ? advice
        : `${advice} From ${new Date(fitsFromMs).toISOString()} on, the same query fits.`,
  };
}
