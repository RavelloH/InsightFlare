import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";

import type { FilterCondition } from "@/lib/filter-contract/filters";

/** event_payload_indexes.value_type: 1 = string, 2 = number. */
export type PayloadValueType = 1 | 2;
export type PayloadOperatorClass = "equality" | "range";

export interface PayloadFilterShape {
  readonly path: string;
  readonly valueType: PayloadValueType;
  readonly operatorClass: PayloadOperatorClass;
}

/**
 * Initial expression-index paths consist of object members only. Keep every
 * other RFC 6901 path on the exact traversal, including numeric and escaped
 * members, arrays, and opaque identifiers.
 */
export function isScalarIndexPath(path: string): boolean {
  return (
    path.length <= 256 && /^(?:\/[A-Za-z_][A-Za-z0-9_-]{0,63}){1,8}$/.test(path)
  );
}

export function payloadFilterShape(
  condition: FilterCondition,
): PayloadFilterShape | undefined {
  const { target, value, operator } = condition;
  if (
    (target.kind !== "event-payload" && target.kind !== "current-payload") ||
    !isScalarIndexPath(target.path)
  )
    return;
  const path = target.path;
  if (operator === "eq" && typeof value === "string") {
    return { path, valueType: 1, operatorClass: "equality" };
  }
  if (
    operator === "in" &&
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((item) => typeof item === "string")
  ) {
    return { path, valueType: 1, operatorClass: "equality" };
  }
  const numeric = (item: unknown) =>
    typeof item === "number" && Number.isFinite(item);
  if (operator === "eq" && numeric(value)) {
    return { path, valueType: 2, operatorClass: "equality" };
  }
  if (
    (["gt", "gte", "lt", "lte"].includes(operator) && numeric(value)) ||
    (operator === "between" &&
      Array.isArray(value) &&
      value.length === 2 &&
      value.every(numeric))
  ) {
    return { path, valueType: 2, operatorClass: "range" };
  }
}

/** Opaque compiler annotation. Data values and path text stay out of the SQL marker. */
export function payloadIndexMarker(shape: PayloadFilterShape): string {
  const hash = bytesToHex(
    sha256(utf8ToBytes(JSON.stringify([shape.path, shape.valueType]))),
  );
  return `/*insightflare_payload:${hash}*/`;
}
