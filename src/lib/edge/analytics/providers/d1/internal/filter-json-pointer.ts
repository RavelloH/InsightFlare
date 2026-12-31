import {
  payloadFilterShape,
  payloadIndexMarker,
} from "@/lib/edge/events/payload-index-shape";
import type {
  FilterCondition,
  FilterValue,
} from "@/lib/filter-contract/filters";
import { decodeJsonPointerSegments } from "@/lib/filter-contract/json-pointer";

import { safeQualificationIdentifier } from "./filter-qualification";
import { JSON_EACH_SET_THRESHOLD } from "./filter-sql-set";

export interface JsonPointerPredicateSql {
  readonly sql: string;
  readonly bindings: readonly (string | number)[];
}

/**
 * Decode RFC 6901 member tokens. Array steps accept canonical nonnegative
 * decimal indices or `*` as an array wildcard; for an Object parent even '*'
 * and '01' remain literal member names.
 */
export function jsonPointerSegments(pointer: string): readonly {
  readonly member: string;
  readonly arrayIndex: number | null;
  readonly arrayWildcard?: true;
}[] {
  return decodeJsonPointerSegments(pointer).map((member) => {
    const index = /^(?:0|[1-9][0-9]*)$/.test(member) ? Number(member) : NaN;
    return member === "*"
      ? {
          member,
          arrayIndex: null,
          arrayWildcard: true,
        }
      : {
          member,
          arrayIndex: Number.isSafeInteger(index) ? index : null,
        };
  });
}

function scalarType(value: FilterValue): number {
  if (value === null) return 0;
  if (typeof value === "string") return 1;
  if (typeof value === "number") return 2;
  return 3;
}

function scalarValue(value: FilterValue): string | number {
  if (typeof value === "boolean") return Number(value);
  if (typeof value === "number" || typeof value === "string") return value;
  throw new TypeError("Null has no typed SQL scalar column.");
}

function scalarColumn(type: number): string {
  if (type >= 1 && type <= 3) return "resolved.value";
  throw new TypeError("Expected a JSON scalar.");
}

/**
 * Recursive CTE resolving an RFC 6901 pointer (with `*` array wildcard
 * expansion) inside the Event's properties_json. Segments are bound as JSON;
 * no path text reaches SQL. Each step reads only the current container's direct
 * members. Scalar values are returned in SQL form (text, number, 1/0 for
 * booleans).
 */
export function jsonPointerNodesCte(
  alias: string,
  options?: { readonly trackOrder?: boolean },
): string {
  if (options?.trackOrder) {
    return `pointer_nodes(depth, value, value_type, ord) AS (
      SELECT 0, root.properties_json, 4, ''
      FROM events root
      WHERE root.event_pk = ${alias}.event_pk
      UNION ALL
      SELECT parent.depth + 1, child.value,
        CASE child.type WHEN 'null' THEN 0 WHEN 'text' THEN 1
          WHEN 'integer' THEN 2 WHEN 'real' THEN 2 WHEN 'true' THEN 3
          WHEN 'false' THEN 3 WHEN 'object' THEN 4 ELSE 5 END,
        parent.ord || '/' || CASE WHEN parent.value_type = 5
          THEN printf('%010d', CAST(child.key AS INTEGER))
          ELSE '0000000000' END
      FROM pointer_nodes parent
      INNER JOIN json_each(?) segment
        ON CAST(segment.key AS INTEGER) = parent.depth
      CROSS JOIN json_each(CASE WHEN parent.value_type IN (4, 5) THEN parent.value ELSE '[]' END) child
      WHERE (parent.value_type = 4
          AND child.key = json_extract(segment.value, '$.member'))
        OR (parent.value_type = 5
          AND (
            json_extract(segment.value, '$.arrayWildcard') = 1
            OR child.key = json_extract(segment.value, '$.arrayIndex')
          ))
    )`;
  }
  return `pointer_nodes(depth, value, value_type) AS (
      SELECT 0, root.properties_json, 4
      FROM events root
      WHERE root.event_pk = ${alias}.event_pk
      UNION ALL
      SELECT parent.depth + 1, child.value,
        CASE child.type WHEN 'null' THEN 0 WHEN 'text' THEN 1
          WHEN 'integer' THEN 2 WHEN 'real' THEN 2 WHEN 'true' THEN 3
          WHEN 'false' THEN 3 WHEN 'object' THEN 4 ELSE 5 END
      FROM pointer_nodes parent
      INNER JOIN json_each(?) segment
        ON CAST(segment.key AS INTEGER) = parent.depth
      CROSS JOIN json_each(CASE WHEN parent.value_type IN (4, 5) THEN parent.value ELSE '[]' END) child
      WHERE (parent.value_type = 4
          AND child.key = json_extract(segment.value, '$.member'))
        OR (parent.value_type = 5
          AND (
            json_extract(segment.value, '$.arrayWildcard') = 1
            OR child.key = json_extract(segment.value, '$.arrayIndex')
          ))
    )`;
}

function isValue(value: unknown): value is FilterValue {
  return (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

/**
 * Returns a single correlated SQLite predicate over the Event JSON object.
 * The traversal follows actual object members and array indexes; the event
 * alias only needs an `event_pk` column.
 */
export function compileExactJsonPointerPredicate(
  condition: FilterCondition,
  eventAlias: string,
): JsonPointerPredicateSql {
  const target = condition.target;
  if (target.kind !== "event-payload" && target.kind !== "current-payload") {
    throw new TypeError("Expected an Event JSON payload target.");
  }
  const alias = safeQualificationIdentifier(eventAlias);
  const segments = jsonPointerSegments(target.path);
  const bindings: Array<string | number> = [
    JSON.stringify(segments),
    segments.length,
  ];
  const scalar = (input: unknown): FilterValue => {
    if (!isValue(input)) {
      throw new TypeError("Unsupported JSON payload comparison value.");
    }
    return input;
  };
  let test: string;
  const operator = condition.operator;
  const value = condition.value;

  if (operator === "exists" || operator === "notExists") {
    test = "1";
  } else if (operator === "isNull") {
    test = "resolved.value_type = 0";
  } else if (operator === "notNull") {
    test = "resolved.value_type != 0";
  } else if (operator === "isEmpty" || operator === "notEmpty") {
    const empty = `(
      (resolved.value_type = 1 AND resolved.value = '')
      OR (resolved.value_type IN (4, 5) AND NOT EXISTS (
        SELECT 1 FROM json_each(resolved.value)
      ))
    )`;
    test = operator === "isEmpty" ? empty : `NOT ${empty}`;
  } else if (operator === "in" || operator === "notIn") {
    if (!Array.isArray(value) || value.length === 0 || !value.every(isValue)) {
      throw new TypeError("Payload membership comparison needs scalar values.");
    }
    const values = value as readonly FilterValue[];
    const groups = new Map<number, FilterValue[]>();
    for (const item of values) {
      const kind = scalarType(item);
      const group = groups.get(kind) ?? [];
      group.push(item);
      groups.set(kind, group);
    }
    const matches: string[] = [];
    for (const [kind, group] of groups) {
      if (kind === 0) {
        matches.push("resolved.value_type = 0");
      } else {
        let set: string;
        if (group.length >= JSON_EACH_SET_THRESHOLD) {
          bindings.push(JSON.stringify(group.map(scalarValue)));
          set = "SELECT value FROM json_each(?)";
        } else {
          bindings.push(...group.map(scalarValue));
          set = group.map(() => "?").join(", ");
        }
        matches.push(
          `(resolved.value_type = ${kind} AND ${scalarColumn(kind)} IN (${set}))`,
        );
      }
    }
    const membership = `(${matches.join(" OR ")})`;
    // Missing is excluded by EXISTS; containers are not JSON scalar values.
    test =
      operator === "in"
        ? membership
        : `resolved.value_type IN (0, 1, 2, 3) AND NOT ${membership}`;
  } else if (operator === "between") {
    if (!Array.isArray(value) || value.length !== 2) {
      throw new TypeError("JSON BETWEEN requires two endpoints.");
    }
    const left = scalar(value[0]);
    const right = scalar(value[1]);
    const type = scalarType(left);
    if (type === 0 || type !== scalarType(right)) {
      throw new TypeError(
        "JSON BETWEEN endpoints require the same scalar type.",
      );
    }
    bindings.push(scalarValue(left), scalarValue(right));
    test = `resolved.value_type = ${type} AND ${scalarColumn(type)} BETWEEN ? AND ?`;
  } else if (
    operator === "contains" ||
    operator === "startsWith" ||
    operator === "endsWith"
  ) {
    const input = scalar(value);
    if (typeof input !== "string") {
      throw new TypeError("String comparison requires a string.");
    }
    if (operator === "contains") {
      bindings.push(input);
      test = "resolved.value_type = 1 AND INSTR(resolved.value, ?) > 0";
    } else if (operator === "startsWith") {
      bindings.push(input, input);
      test =
        "resolved.value_type = 1 AND SUBSTR(resolved.value, 1, LENGTH(?)) = ?";
    } else {
      bindings.push(input, input, input);
      test =
        "resolved.value_type = 1 AND (LENGTH(?) = 0 OR SUBSTR(resolved.value, -LENGTH(?)) = ?)";
    }
  } else {
    const input = scalar(value);
    const type = scalarType(input);
    const sqlOperator: Record<string, string> = {
      eq: "=",
      neq: "!=",
      gt: ">",
      gte: ">=",
      lt: "<",
      lte: "<=",
    };
    const symbol = sqlOperator[operator];
    if (!symbol) throw new TypeError(`Unsupported JSON operator: ${operator}`);
    if (type === 0) {
      test = `resolved.value_type ${symbol} 0`;
    } else if (operator === "neq") {
      // A present, non-null JSON scalar of another type is unequal even if
      // its typed value column is NULL. Explicit Null, containers and Missing
      // remain outside the non-null scalar comparison domain.
      bindings.push(scalarValue(input));
      test = `resolved.value_type IN (1, 2, 3) AND
        (resolved.value_type != ${type} OR ${scalarColumn(type)} != ?)`;
    } else {
      bindings.push(scalarValue(input));
      test = `resolved.value_type = ${type} AND ${scalarColumn(type)} ${symbol} ?`;
    }
  }

  const exists = `EXISTS (
    WITH RECURSIVE ${jsonPointerNodesCte(alias)}
    SELECT 1
    FROM pointer_nodes resolved
    WHERE resolved.depth = ?
      AND ${test}
  )`;

  return {
    sql: compiledPayloadPredicate(condition, exists),
    bindings,
  };
}

function compiledPayloadPredicate(condition: FilterCondition, exists: string) {
  if (condition.operator === "notExists") return `NOT ${exists}`;
  const shape = payloadFilterShape(condition);
  return shape ? `${payloadIndexMarker(shape)} ${exists}` : exists;
}
