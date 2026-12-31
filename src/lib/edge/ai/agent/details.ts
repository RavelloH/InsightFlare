import { parseBindingFilter } from "@/lib/custom-dashboards/query/effective-filters";
import { assertAnalyticsFilterAccess } from "@/lib/edge/analytics/contract/filter-access";

import { agentPrincipal } from "./access";
import { CliUsageError } from "./ranges";

/** Breakdowns that an administrator has to share, as properties of events. */
export const PLACES: readonly string[] = ["region", "city"];

export const NOT_SHARED =
  "The values of event properties, regions and cities exist but are not shared with this assistant. When a question needs them, do not try and do not estimate them from pages or anything else: the answer is that an administrator has not switched this on, which is possible under AI services in the settings.";

/** Refuses what the administrator did not share, in words for the model. */
export function assertShared(details: boolean, ...uses: boolean[]): void {
  if (!details && uses.some(Boolean)) throw new CliUsageError(NOT_SHARED);
}

/** Whether a condition is about something that has to be shared. */
export const usesDetails = (condition: string | undefined): boolean =>
  condition !== undefined &&
  /\bevent\.payload\b|\bgeo\.(?:region|city)\b/i.test(
    condition.replace(/"(?:[^"\\]|\\.)*"/g, '""'),
  );

/** A saved condition, unless it names a value that is not shared. */
export const sharedCondition = (condition: string, details: boolean): string =>
  !details && usesDetails(condition)
    ? "(a condition that is not shared with you)"
    : condition;

/** The filter of the page, or null where the agent may not read its fields. */
export function readablePageFilter(
  filter: string | null,
  details: boolean,
): string | null {
  const document = filter && parseBindingFilter(filter);
  if (!document) return null;
  try {
    assertAnalyticsFilterAccess(document, agentPrincipal("", "", [], details));
    return filter;
  } catch {
    return null;
  }
}
