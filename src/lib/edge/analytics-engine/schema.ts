/**
 * Shared Analytics Engine contract primitives.
 *
 * Slot names are intentionally kept in the schema-specific modules. This
 * module only contains values that are common to every dataset.
 */

export const ANALYTICS_ENGINE_SCHEMA_VERSION = 2 as const;
export const ANALYTICS_ENGINE_MAX_BLOBS = 20 as const;
export const ANALYTICS_ENGINE_MAX_DOUBLES = 20 as const;
export const ANALYTICS_ENGINE_INDEXES = ["siteId"] as const;
export const ANALYTICS_ENGINE_INDEX_COUNT =
  ANALYTICS_ENGINE_INDEXES.length as 1;

export const REQUEST_ANALYTICS_DATASET = "insightflare_request_events" as const;

export type AnalyticsEngineDatasetName = typeof REQUEST_ANALYTICS_DATASET;

/** The subset of a Cloudflare Analytics Engine binding used by writers. */
export interface AnalyticsEngineDatasetBinding {
  writeDataPoint(point: {
    indexes?: string[];
    blobs?: string[];
    doubles?: number[];
  }): void;
}

export interface AnalyticsEnginePoint {
  indexes: [string];
  blobs: string[];
  doubles: number[];
}

export interface AnalyticsEngineBindings {
  REQUEST_ANALYTICS?: AnalyticsEngineDatasetBinding;
}

export function isAnalyticsEnginePointWithinLimits(
  point: Pick<AnalyticsEnginePoint, "blobs" | "doubles">,
): boolean {
  return (
    point.blobs.length <= ANALYTICS_ENGINE_MAX_BLOBS &&
    point.doubles.length === ANALYTICS_ENGINE_MAX_DOUBLES
  );
}
