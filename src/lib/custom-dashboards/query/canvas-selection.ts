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

function removeCanvasTimeBrush(
  root: FilterExpression | null,
): FilterExpression | null {
  if (root?.kind !== "and") return root;
  // A Canvas has one transient time brush. Remove only the generated,
  // positive top-level pair; retain authored filters and groups.
  const previous = root.children.filter(
    (child): child is FilterCondition =>
      child.kind === "condition" &&
      child.target.kind === "occurrence-time" &&
      child.target.input.kind === "entity-root" &&
      (child.target.input.entity === "page" ||
        child.target.input.entity === "event") &&
      typeof child.value === "string" &&
      (child.operator === "gte" ||
        child.operator === "lt" ||
        child.operator === "lte"),
  );
  const lower = previous.find((child) => child.operator === "gte")?.target;
  const upper = previous.find((child) => child.operator !== "gte")?.target;
  if (
    previous.length !== 2 ||
    lower?.kind !== "occurrence-time" ||
    upper?.kind !== "occurrence-time" ||
    lower.input.kind !== "entity-root" ||
    upper.input.kind !== "entity-root" ||
    lower.input.entity !== upper.input.entity
  )
    return root;
  const replaced = new Set<FilterExpression>(previous);
  const retained = root.children.filter((child) => !replaced.has(child));
  return retained.length > 1
    ? { kind: "and", children: retained }
    : (retained[0] ?? null);
}

export function withoutCanvasTimeBrush(filter: FilterDocument): FilterDocument {
  const root = removeCanvasTimeBrush(filter.root);
  return root === filter.root ? filter : { ...filter, root };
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
  const root =
    selection.kind === "range" && selection.field.kind === "time"
      ? removeCanvasTimeBrush(base.root)
      : base.root;
  const roots: FilterExpression[] = [...(root ? [root] : []), ...predicates];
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
