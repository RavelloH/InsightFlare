import {
  analyticsFilterRegistry,
  attachFilterScopePreference,
  type CanonicalJsonPath,
  FILTER_DOCUMENT_VERSION,
  type FilterCondition,
  type FilterDocument,
  type FilterExpression,
  type FilterFieldId,
  filterScopePreferenceFromDocument,
  normalizeFilterDocument,
} from "@/lib/filter-contract";

import type { RevenueDimension } from "./report";

/**
 * A breakdown row as conditions of the ordinary dashboard filter. Orders
 * without a visit count as empty text and as direct traffic in the filter, so
 * those rows also require that the order has a visit.
 */

const field = (
  id: string,
  operator: FilterCondition["operator"],
  value?: string,
): FilterCondition => ({
  kind: "condition",
  target: { kind: "field", field: id as FilterFieldId },
  operator,
  ...(value === undefined ? {} : { value }),
});

const FIELD_BY_DIMENSION: Readonly<
  Record<Exclude<RevenueDimension, "kind">, string>
> = {
  channel: "traffic.channel",
  referrer: "referrer.domain",
  campaign: "utm.campaign",
  utmSource: "utm.source",
  utmMedium: "utm.medium",
  utmContent: "utm.content",
  utmTerm: "utm.term",
  entryPage: "session.entryPath",
  purchasePage: "page.path",
  hostname: "page.hostname",
  country: "geo.country",
  device: "client.deviceType",
};

export function revenueRowConditions(
  dimension: RevenueDimension,
  value: string,
): readonly FilterCondition[] {
  if (dimension === "kind") {
    const target = {
      kind: "event-payload",
      path: "/kind" as CanonicalJsonPath,
    } as const;
    return [
      value
        ? { kind: "condition", target, operator: "eq", value }
        : { kind: "condition", target, operator: "notExists" },
    ];
  }
  const id = FIELD_BY_DIMENSION[dimension];
  if (!value) return [field(id, "isEmpty")];
  return dimension === "channel" && value === "direct"
    ? [field(id, "eq", value), field("referrer.domain", "notNull")]
    : [field(id, "eq", value)];
}

/** The conditions that all have to hold, however they are nested. */
function conjuncts(expression: FilterExpression | null): FilterExpression[] {
  if (!expression) return [];
  return expression.kind === "and"
    ? expression.children.flatMap(conjuncts)
    : [expression];
}

const targetKey = (condition: FilterCondition) =>
  JSON.stringify(condition.target);

const sameCondition = (left: FilterExpression, right: FilterCondition) =>
  left.kind === "condition" &&
  targetKey(left) === targetKey(right) &&
  left.operator === right.operator &&
  left.value === right.value;

/** Text that ignores case is stored in lower case, for example a country. */
const normalized = (children: readonly FilterExpression[]): FilterDocument =>
  normalizeFilterDocument(
    {
      version: FILTER_DOCUMENT_VERSION,
      root:
        children.length > 1 ? { kind: "and", children } : (children[0] ?? null),
    },
    analyticsFilterRegistry,
  );

export function revenueRowActive(
  document: FilterDocument,
  dimension: RevenueDimension,
  value: string,
): boolean {
  if (!document.root) return false;
  const present = conjuncts(normalized([document.root]).root);
  return conjuncts(
    normalized(revenueRowConditions(dimension, value)).root,
  ).every((condition) =>
    present.some((item) => sameCondition(item, condition as FilterCondition)),
  );
}

/** Filter by one value of the dimension, or by none with `null`. */
export function withRevenueRow(
  document: FilterDocument,
  dimension: RevenueDimension,
  value: string | null,
): FilterDocument {
  const [own] = revenueRowConditions(dimension, "");
  const helper = field("referrer.domain", "notNull");
  const children = [
    ...conjuncts(document.root).filter(
      (item) =>
        !(item.kind === "condition" && targetKey(item) === targetKey(own!)) &&
        !(dimension === "channel" && sameCondition(item, helper)),
    ),
    ...(value === null ? [] : revenueRowConditions(dimension, value)),
  ];
  const next = normalized(children);
  const scope = filterScopePreferenceFromDocument(document);
  return scope ? attachFilterScopePreference(next, scope) : next;
}
