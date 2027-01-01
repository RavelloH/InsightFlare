import type { CanvasCardRead } from "@/lib/custom-dashboards/server/card-data";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";

export type HintCopy = AppMessages["customDashboards"]["canvas"]["hints"];

const NO_ACCESS = /^(?:capability-denied|not-found)$/;
const OVER_LIMIT = /budget|too_expensive|cost-exceeded/;

/** Plain words for the codes a failed query reports. */
export function queryFailureReason(code: string, copy: HintCopy): string {
  if (NO_ACCESS.test(code)) return copy.unavailableDetail;
  if (/range|time_zone/.test(code)) return copy.reasonRange;
  if (code === "invalid_filter" || code === "invalid-filter")
    return copy.reasonFilter;
  if (code === "revenue_rates_unavailable") return copy.domainRatesUnavailable;
  if (code === "scope_narrower_than_rows") return copy.reasonScope;
  if (OVER_LIMIT.test(code)) return copy.reasonBudget;
  if (/explore/.test(code)) return copy.reasonExplore;
  return formatI18nTemplate(copy.reasonOther, { code });
}

/** What a card shows for a read that returned: only a missing or forbidden
 * source is called unavailable. */
export function canvasReadStatus(
  read: Pick<CanvasCardRead, "status" | "queries">,
): "ready" | "unavailable" | "over-limit" | "error" {
  if (read.status !== "unavailable") return "ready";
  const codes = read.queries.flatMap((query) =>
    query.status === "error" ? [query.code] : [],
  );
  if (!codes.length || codes.some((code) => NO_ACCESS.test(code)))
    return "unavailable";
  return codes.some((code) => OVER_LIMIT.test(code)) ? "over-limit" : "error";
}
