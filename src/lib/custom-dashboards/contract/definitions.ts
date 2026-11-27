import type { DataShape } from "./config";

export type DataUnit = "count" | "ratio" | "duration-ms" | "decimal";
/** Which direction of change is good; drives delta colouring. */
export type DataPolarity = "higher-better" | "lower-better" | "neutral";
export type DataSourceKind = "site" | "team" | "sites";

export interface DataDefinition {
  readonly id: string;
  readonly unit: DataUnit;
  readonly polarity: DataPolarity;
  readonly shapes: readonly DataShape[];
  readonly sources: readonly DataSourceKind[];
}

/**
 * Data the dashboard can bind today. Only entries with a working adapter are
 * listed: an unlisted definition renders "unsupported" instead of a guess.
 */
export const DATA_DEFINITIONS: Readonly<Record<string, DataDefinition>> = {
  "traffic.visitors": {
    id: "traffic.visitors",
    unit: "count",
    polarity: "higher-better",
    shapes: ["scalar", "time-series", "category-series"],
    sources: ["site"],
  },
  "traffic.views": {
    id: "traffic.views",
    unit: "count",
    polarity: "higher-better",
    shapes: ["scalar", "time-series", "category-series"],
    sources: ["site"],
  },
  "traffic.sessions": {
    id: "traffic.sessions",
    unit: "count",
    polarity: "higher-better",
    shapes: ["scalar", "time-series", "category-series"],
    sources: ["site"],
  },
  "traffic.bounces": {
    id: "traffic.bounces",
    unit: "count",
    polarity: "lower-better",
    shapes: ["scalar", "time-series"],
    sources: ["site"],
  },
  "traffic.bounce-rate": {
    id: "traffic.bounce-rate",
    unit: "ratio",
    polarity: "lower-better",
    shapes: ["scalar", "time-series"],
    sources: ["site"],
  },
  "traffic.avg-duration": {
    id: "traffic.avg-duration",
    unit: "duration-ms",
    polarity: "higher-better",
    shapes: ["scalar", "time-series"],
    sources: ["site"],
  },
  "traffic.views-per-session": {
    id: "traffic.views-per-session",
    unit: "decimal",
    polarity: "higher-better",
    shapes: ["scalar", "time-series"],
    sources: ["site"],
  },
};

export function dataDefinition(id: string): DataDefinition | undefined {
  return Object.hasOwn(DATA_DEFINITIONS, id) ? DATA_DEFINITIONS[id] : undefined;
}

/** Relative change; null when the reference is missing or zero. */
export function relativeChange(
  current: number | null,
  reference: number | null,
): number | null {
  if (current === null || reference === null || reference === 0) return null;
  return (current - reference) / Math.abs(reference);
}

export type ChangeTone = "positive" | "negative" | "neutral";

export function changeTone(
  change: number | null,
  polarity: DataPolarity,
): ChangeTone {
  if (change === null || change === 0 || polarity === "neutral")
    return "neutral";
  const up = change > 0;
  return up === (polarity === "higher-better") ? "positive" : "negative";
}
