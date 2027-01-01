import { eventMeaningSchema } from "@/lib/custom-dashboards/contract/event-meaning";
import type {
  Meaning,
  MeaningChange,
} from "@/lib/custom-dashboards/generator/meaning";

const keyOf = (siteId: string, eventKey: string) =>
  `insightflare-demo-event-meaning-v1:${siteId}:${eventKey}`;

/** Kept in the browser tab, like the other things that Demo saves. */
export function readDemoEventMeaning(
  siteId: string,
  eventKey: string,
): Meaning {
  try {
    return (
      eventMeaningSchema.safeParse(
        JSON.parse(sessionStorage.getItem(keyOf(siteId, eventKey)) ?? "{}"),
      ).data ?? {}
    );
  } catch {
    return {};
  }
}

/** Without a change, everything about the event is forgotten. */
export function saveDemoEventMeaning(
  siteId: string,
  eventKey: string,
  change?: MeaningChange,
): Meaning {
  const merged = change
    ? Object.fromEntries(
        Object.entries({
          ...readDemoEventMeaning(siteId, eventKey),
          ...change,
        }).flatMap(([id, answer]) => (answer ? [[id, answer] as const] : [])),
      )
    : {};
  sessionStorage.setItem(keyOf(siteId, eventKey), JSON.stringify(merged));
  return merged;
}
