import { useMemo } from "react";

import { intlLocale } from "../charts/chart-format";
import { addZonedInterval } from "../charts/time-zone";
import type { DashboardInterval } from "../charts/types";
import type { ChartAnnotation } from "./annotation-layout";

export interface ChartAnnotationOptions {
  annotations?: readonly ChartAnnotation[];
  annotationRange?: { from: number; to: number };
}
const EMPTY: readonly number[] = [];
export function useCategoricalAnnotationProps(
  points: readonly { timestampMs: number }[],
  options: ChartAnnotationOptions,
  locale: string,
  timeZone: string,
  interval: DashboardInterval,
) {
  const enabled = Boolean(
    options.annotations?.length && options.annotationRange,
  );
  const categories = useMemo(
    () =>
      enabled
        ? [...new Set(points.map((p) => p.timestampMs))]
            .filter(Number.isFinite)
            .sort((a, b) => a - b)
        : EMPTY,
    [enabled, points],
  );
  const bucketEnds = useMemo(
    () => categories.map((time) => addZonedInterval(time, interval, timeZone)),
    [categories, interval, timeZone],
  );
  const formatTime = useAnnotationTimeFormatter(enabled, locale, timeZone);
  return enabled && options.annotations && options.annotationRange
    ? {
        annotations: options.annotations,
        range: options.annotationRange,
        categories,
        bucketStarts: categories,
        bucketEnds,
        formatTime,
      }
    : null;
}
export function useAnnotationTimeFormatter(
  enabled: boolean,
  locale: string,
  timeZone: string,
) {
  return useMemo(
    () =>
      enabled
        ? new Intl.DateTimeFormat(intlLocale(locale), {
            timeZone,
            year: "numeric",
            month: "short",
            day: "numeric",
            hour: "2-digit",
            minute: "2-digit",
            second: "2-digit",
            timeZoneName: "shortOffset",
          }).format
        : undefined,
    [enabled, locale, timeZone],
  );
}
