import type { RetentionData } from "@/lib/dashboard-api/client/edge";
import type { CalendarGranularity } from "@/lib/edge/analytics/contract/types";
import type {
  FilterDocument,
  FilterExpression,
  FilterFieldId,
} from "@/lib/filter-contract";
import type { AppMessages } from "@/lib/i18n/messages";

// Where `smart` tracking keeps visitor IDs for a day only.
const EU_COUNTRIES = new Set(
  "AT BE BG HR CY CZ DK EE FI FR DE GR HU IE IT LV LT LU MT NL PL PT RO SK SI ES SE".split(
    " ",
  ),
);

function isEuExclusion(node: FilterExpression): boolean {
  return (
    node.kind === "condition" &&
    node.target.kind === "field" &&
    node.target.field === "geo.isEU" &&
    node.operator === "eq" &&
    node.value === false
  );
}

export function excludesEu({ root }: FilterDocument): boolean {
  if (!root) return false;
  return root.kind === "and"
    ? root.children.some(isEuExclusion)
    : isEuExclusion(root);
}

export function withoutEuVisitors(document: FilterDocument): FilterDocument {
  const condition: FilterExpression = {
    kind: "condition",
    target: { kind: "field", field: "geo.isEU" as FilterFieldId },
    operator: "eq",
    value: false,
  };
  const { root } = document;
  return {
    ...document,
    root: root ? { kind: "and", children: [root, condition] } : condition,
  };
}

/** What daily visitor IDs hide from periods of a day or longer. */
export function retentionIdentityNotice(
  identity: RetentionData["visitorIdentity"],
  granularity: CalendarGranularity,
  labels: AppMessages["retention"],
): string | null {
  if (granularity === "minute" || granularity === "hour") return null;
  if (identity === "daily") return labels.identityDaily;
  return identity === "dailyEu" ? labels.identityDailyEu : null;
}

export function hasDailyVisitorIds(
  identity: RetentionData["visitorIdentity"],
  country: string,
): boolean {
  return identity === "dailyEu" && EU_COUNTRIES.has(country);
}
