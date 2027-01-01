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
  if (
    (operator === "eq" && numeric(value)) ||
    (operator === "in" &&
      Array.isArray(value) &&
      value.length > 0 &&
      value.every(numeric))
  ) {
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

/** Names the predicate an index actually served in a rewritten statement. */
export function payloadServedMarker(shape: PayloadFilterShape): string {
  return payloadIndexMarker(shape).replace("_payload:", "_payload_served:");
}

/** SQLite JSON path of a path accepted by isScalarIndexPath. */
export function scalarJsonPath(path: string): string {
  return (
    "$" +
    path
      .slice(1)
      .split("/")
      .map((key) => `."${key}"`)
      .join("")
  );
}

/**
 * SQLite permits duplicate or escaped object members. Its JSON path lookup
 * only sees one representation, while exact traversal can match any. These
 * deterministic expressions keep potentially ambiguous rows in their own
 * indexed branch. The recognizer may send additional rows through traversal.
 */
export function payloadIndexExpressions(
  path: string,
  valueType: PayloadValueType,
) {
  if (!isScalarIndexPath(path)) throw new TypeError("Unsupported index path.");
  const keys = path.slice(1).split("/");
  const jsonPath = scalarJsonPath(path);
  const uniqueTokens = [...new Set(keys)].map(
    (key) =>
      `length(properties_json)-length(replace(properties_json,'"${key}"','')) <= ${key.length + 2}`,
  );
  const safe = `CASE WHEN instr(properties_json,char(92)) = 0 AND ${uniqueTokens.join(" AND ")} THEN 1 ELSE 0 END`;
  const type = valueType === 1 ? "='text'" : " IN ('integer','real')";
  const value = `CASE WHEN (${safe}) = 1 AND json_type(properties_json,'${jsonPath}')${type} THEN json_extract(properties_json,'${jsonPath}') END`;
  return { safe, value };
}
