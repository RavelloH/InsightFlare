import type { Metric } from "./metrics";

/** The cards made of one event's suggestions at the most. */
export const MAX_SUGGESTED_CARDS = 12;

/** The same figure, a day at a time. */
export const daily = (metric: Metric): Metric => ({
  ...metric,
  groups: [{ kind: "time", interval: "day" }, ...metric.groups.slice(0, 1)],
});
