export const ANNOTATION_PAGE_LIMIT = 200;
const DAY_MS = 86_400_000;
const MAX_TIMESTAMP = 8.64e15;
export interface AnnotationRange {
  readonly from: number;
  readonly to: number;
}

/** Absolute UTC coverage, independent of reporting time zone. Actual chart
 * windows already reflect the account's reporting zone, including DST. */
export function annotationCoverageRange(
  range: AnnotationRange,
): AnnotationRange {
  if (
    !Number.isFinite(range.from) ||
    !Number.isFinite(range.to) ||
    range.from < 0 ||
    range.to > MAX_TIMESTAMP ||
    range.from >= range.to
  )
    throw new RangeError("Invalid annotation range");
  return {
    from: Math.floor(range.from / DAY_MS) * DAY_MS,
    to: Math.min(MAX_TIMESTAMP, Math.ceil(range.to / DAY_MS) * DAY_MS),
  };
}
