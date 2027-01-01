/** How the figures of a plan are written in one language. */
import {
  figureName,
  metricLabels,
  plannedTitle,
} from "@/lib/custom-dashboards/presets/metric-text";
import type { AppMessages } from "@/lib/i18n/messages";

import type { PlanText } from "./plan";

export const planText = (
  copy: AppMessages["customAnalyses"]["metric"],
): PlanText => ({
  labels: (metric) => ({
    ...metricLabels(metric, copy),
    title: plannedTitle(metric, copy),
  }),
  figure: (metric) => figureName(metric, copy),
});
