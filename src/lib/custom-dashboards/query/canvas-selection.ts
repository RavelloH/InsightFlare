import type { DatasetValue } from "@/lib/analytics/dataset";
import { parseEventKey } from "@/lib/edge/analytics/contract/event-identity";
import {
  analyticsFilterRegistry,
  FILTER_DOCUMENT_VERSION,
  type FilterCondition,
  type FilterDocument,
  type FilterExpression,
  type FilterFieldId,
  type FilterTargetExpression,
  normalizeFilterDocument,
} from "@/lib/filter-contract";

type FieldIdentity =
  | { readonly kind: "field"; readonly id: string }
  | { readonly kind: "time"; readonly factSource: "visit" | "event" };

export type CanvasSelection =
  | {
      readonly kind: "category";
      readonly field: FieldIdentity;
      readonly value: DatasetValue;
    }
  | {
      readonly kind: "range";
      readonly field: FieldIdentity;
      readonly lower: number;
      readonly upper: number;
      readonly includeUpper?: boolean;
    };

export interface CanvasSelectionPolicy {
  readonly factSource: "visit" | "event";
  readonly inherited: boolean;
  readonly authorized: boolean;
  readonly realFactCoordinates: boolean;
  readonly synthetic?: boolean;
  readonly approximate?: boolean;
  readonly partial?: boolean;
}

export interface CanvasSelectionResult {
  readonly filter: FilterDocument;
  readonly lifetime: "temporary";
  readonly scope: "canvas-inherited";
}

function resolveTarget(
  field: FieldIdentity,
  scope: CanvasSelectionPolicy,
): FilterTargetExpression | null {
  if (field.kind === "time") {
    if (field.factSource !== scope.factSource) return null;
    return {
      kind: "occurrence-time",
      input: {
        kind: "entity-root",
        entity: field.factSource === "visit" ? "page" : "event",
      },
    };
  }
  const definition = analyticsFilterRegistry.get(field.id);
  if (
    !definition ||
    !/^(auth|event|page|geo|client|utm|referrer|performance)\./.test(
      field.id,
    ) ||
    field.id.startsWith("auth.") ||
    field.id === "event.payload"
  )
    return null;
  if (scope.factSource !== "event" && field.id.startsWith("event."))
    return null;
  return { kind: "field", field: field.id as FilterFieldId };
}

export function canvasSelectionFilter(
  selection: CanvasSelection,
  policy: CanvasSelectionPolicy,
  base: FilterDocument = { version: FILTER_DOCUMENT_VERSION, root: null },
): CanvasSelectionResult | null {
  if (
    !policy.inherited ||
    !policy.authorized ||
    !policy.realFactCoordinates ||
    policy.synthetic ||
    policy.approximate ||
    policy.partial
  )
    return null;
  const target = resolveTarget(selection.field, policy);
  if (!target) return null;
  let predicates: FilterCondition[];
  if (selection.kind === "category") {
    if (selection.field.kind !== "field" || selection.value.kind !== "value")
      return null;
    const { value } = selection.value;
    if (
      typeof value !== "string" &&
      typeof value !== "boolean" &&
      !(typeof value === "number" && Number.isFinite(value))
    )
      return null;
    if (
      selection.field.id === "event.key" &&
      (typeof value !== "string" || !parseEventKey(value))
    )
      return null;
    predicates = [{ kind: "condition", target, operator: "eq", value }];
  } else {
    const { lower, upper } = selection;
    if (!Number.isFinite(lower) || !Number.isFinite(upper) || lower >= upper)
      return null;
    if (
      selection.field.kind === "field" &&
      analyticsFilterRegistry.get(selection.field.id)?.valueKind !== "number"
    )
      return null;
    const time = selection.field.kind === "time";
    if (
      time &&
      (!Number.isSafeInteger(lower) ||
        !Number.isSafeInteger(upper) ||
        lower < 0 ||
        upper > 8.64e15)
    )
      return null;
    predicates = [
      {
        kind: "condition",
        target,
        operator: "gte",
        value: time ? new Date(lower).toISOString() : lower,
      },
      {
        kind: "condition",
        target,
        operator: selection.includeUpper ? "lte" : "lt",
        value: time ? new Date(upper).toISOString() : upper,
      },
    ];
  }
  const roots: FilterExpression[] = [
    ...(base.root ? [base.root] : []),
    ...predicates,
  ];
  try {
    const filter = normalizeFilterDocument(
      {
        version: FILTER_DOCUMENT_VERSION,
        root: roots.length === 1 ? roots[0] : { kind: "and", children: roots },
      },
      analyticsFilterRegistry,
    );
    return { filter, lifetime: "temporary", scope: "canvas-inherited" };
  } catch {
    return null;
  }
}
