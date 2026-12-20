import { eventKey } from "@/lib/edge/analytics/contract/event-identity";
import type {
  CanonicalJsonPath,
  FilterCondition,
  FilterDocument,
} from "@/lib/filter-contract";

export const LINK_REPORT_KEYS = {
  internal: eventKey("#internal_click", true),
  contact: eventKey("#contact_click", true),
  share: eventKey("#share", true),
} as const;
export type LinkReportKind = keyof typeof LINK_REPORT_KEYS;
export const linkReportKind = (key: string) =>
  (Object.keys(LINK_REPORT_KEYS) as LinkReportKind[]).find(
    (k) => LINK_REPORT_KEYS[k] === key,
  );

/** Hostless targets mean same-origin; never merge the same path across different host buckets. */
export function linkDestinationFilter(
  filters: FilterDocument,
  host: string,
): FilterDocument {
  const condition: FilterCondition = {
    kind: "condition",
    target: { kind: "event-payload", path: "/host" as CanonicalJsonPath },
    ...(host ? { operator: "eq", value: host } : { operator: "notExists" }),
  };
  return {
    version: filters.version,
    root: filters.root
      ? { kind: "and", children: [filters.root, condition] }
      : condition,
  };
}
