// Shared declarative-attribute helpers for click and form tracking.
import { api } from "../kernel";

export const ATTR = "data-insightflare-event";

/** Track `element` with data-insightflare-event-data JSON plus
 * data-insightflare-event-* attributes. */
export function trackElement(element: Element | null | undefined) {
  if (!element) return;
  let data: Record<string, unknown> = {};
  try {
    data = { ...JSON.parse(element.getAttribute(ATTR + "-data")!) };
  } catch {
    // ignore invalid JSON
  }
  const dataset = (element as HTMLElement).dataset;
  // data-insightflare-event-plan-id -> insightflareEventPlanId -> planId
  for (const key in dataset) {
    const prop = key.replace(/^insightflareEvent(.)/, (_, c) =>
      c.toLowerCase(),
    );
    if (prop != key && prop != "trigger" && prop != "data")
      data[prop] = dataset[key];
  }
  api.track(element.getAttribute(ATTR)!, data);
}
