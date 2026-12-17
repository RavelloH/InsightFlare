import type { FunnelVisualizationReadyStep } from "@insightflare/product-ui/funnel";

import {
  type FunnelDescriptionMessages,
  funnelStepLabel,
} from "@/components/dashboard/site-pages/funnels/funnel-visualization";
import type { FunnelDataset } from "@/lib/analytics/dataset";

/**
 * Names a canvas funnel card's steps the way the funnel page does: the
 * owner's step name first, then a description of the step's matching rule in
 * the viewer's language, and the step's position only when neither arrived.
 */
export function canvasFunnelStepLabel(
  step: FunnelDataset["business"]["steps"][number],
  messages: FunnelDescriptionMessages,
): string {
  const name = step.label?.trim();
  if (name) return name;
  const filterDsl = step.filterDsl?.trim();
  if (filterDsl)
    return funnelStepLabel({ id: step.stepId, filterDsl }, messages);
  return `${step.index + 1}`;
}

export function canvasFunnelSteps(
  dataset: FunnelDataset,
  messages: FunnelDescriptionMessages,
): FunnelVisualizationReadyStep[] {
  return dataset.business.steps.map((step) => ({
    id: step.stepId,
    label: canvasFunnelStepLabel(step, messages),
    metrics: {
      conversionRate: step.progression.conversionRate,
      dropOffRate: step.progression.dropOffRate,
    },
  }));
}
