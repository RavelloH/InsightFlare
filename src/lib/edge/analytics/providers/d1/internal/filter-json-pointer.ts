import {
  isScalarIndexPath,
  payloadFilterShape,
  payloadIndexMarker,
  scalarJsonPath,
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

/** SQLite's names of the JSON types; the index is the code used below. */
const JSON_TYPES = [
  ["null"],
  ["text"],
  ["integer", "real"],
  ["true", "false"],
  ["object"],
  ["array"],
] as const;
export const ALL_TYPES = [0, 1, 2, 3, 4, 5];
export const SCALAR_TYPES = [1, 2, 3];

/** SQL of one JSON node: its value and type code, and a test for types. */
export interface JsonNodeSql {
  readonly value: string;
  readonly code: string;
  readonly is: (codes: readonly number[]) => string;
}

/** A node read by jsonPointerNodesCte. */
export const TRAVERSED_NODE: JsonNodeSql = {
  value: "resolved.value",
  code: "resolved.value_type",
  is: (codes) => `resolved.value_type IN (${codes.join(", ")})`,
};

function namedTypeNode(value: string, type: string): JsonNodeSql {
  return {
    value,
    code: `CASE ${type} ${JSON_TYPES.flatMap((names, code) =>
      names.map((name) => `WHEN '${name}' THEN ${code}`),
    ).join(" ")} END`,
    is: (codes) =>
      `${type} IN (${codes
        .flatMap((code) => JSON_TYPES[code]!.map((name) => `'${name}'`))
        .join(", ")})`,
  };
}

interface MemberPathSql {
  /** Whether SQLite's own lookup must agree with a walk over all members. */
  readonly unambiguous: string;
  /** The node that SQLite's lookup finds. */
  readonly direct: JsonNodeSql;
  /** Every node that the path leads to, for the remaining documents. */
  readonly walked: JsonNodeSql & { readonly from: string };
}

/**
 * Reads a path of plain member names from `root.properties_json`, with the
 * names as SQL text. SQLite's lookup returns the first member of a name, while
 * an exact read finds all of them, however they are spelled. Both agree if no
 * \u escape can spell a name, and each name of the path occurs once, or does
 * not occur again once its first occurrence is removed.
 */
export function memberPath(pointer: string): MemberPathSql | null {
  if (!isScalarIndexPath(pointer)) return null;
  const json = "root.properties_json";
  const names = pointer.slice(1).split("/");
  const path = `'${scalarJsonPath(pointer)}'`;
  const once = [...new Set(names)].map(
    (name) =>
      `length(${json}) - length(replace(${json}, '"${name}"', '')) <= ${name.length + 2}`,
  );
  const unrepeated = names.map((_, index) => {
    const prefix = `'${scalarJsonPath(`/${names.slice(0, index + 1).join("/")}`)}'`;
    return `json_type(json_remove(${json}, ${prefix}), ${prefix}) IS NULL`;
  });
  const members = names.map((_, index) =>
    index === 0
      ? `json_each(${json}) member_0`
      : `json_each(CASE member_${index - 1}.type WHEN 'object' THEN member_${index - 1}.value ELSE '{}' END) member_${index}`,
  );
  const last = `member_${names.length - 1}`;
  return {
    unambiguous: `instr(${json}, '\\u') = 0 AND ((${once.join(" AND ")}) OR (${unrepeated.join(" AND ")}))`,
    direct: namedTypeNode(
      `json_extract(${json}, ${path})`,
      `json_type(${json}, ${path})`,
    ),
    walked: {
      ...namedTypeNode(`${last}.value`, `${last}.type`),
      from: `${members.join(" CROSS JOIN ")}
        WHERE ${names.map((name, index) => `member_${index}.key = '${name}'`).join(" AND ")}`,
    },
  };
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

/** The comparison of one present node, whichever way it was read. */
function nodeTest(
  { operator, value }: FilterCondition,
  node: JsonNodeSql,
  jsonSetThreshold = JSON_EACH_SET_THRESHOLD,
): JsonPointerPredicateSql {
  const scalar = (input: unknown): FilterValue => {
    if (!isValue(input)) {
      throw new TypeError("Unsupported JSON payload comparison value.");
    }
    return input;
  };
  const test = (sql: string, ...bindings: (string | number)[]) => ({
    sql,
    bindings,
  });

  if (operator === "exists" || operator === "notExists") {
    return test(node.is(ALL_TYPES));
  }
  if (operator === "isNull") return test(node.is([0]));
  if (operator === "notNull") return test(node.is([1, 2, 3, 4, 5]));
  if (operator === "isEmpty" || operator === "notEmpty") {
    const empty = `((${node.is([1])} AND ${node.value} = '')
      OR (${node.is([4, 5])} AND NOT EXISTS (
        SELECT 1 FROM json_each(${node.value})
      )))`;
    return test(
      operator === "isEmpty" ? empty : `${node.is(ALL_TYPES)} AND NOT ${empty}`,
    );
  }
  if (operator === "in" || operator === "notIn") {
    if (!Array.isArray(value) || value.length === 0 || !value.every(isValue)) {
      throw new TypeError("Payload membership comparison needs scalar values.");
    }
    const groups = new Map<number, FilterValue[]>();
    for (const item of value as readonly FilterValue[]) {
      const kind = scalarType(item);
      const group = groups.get(kind) ?? [];
      group.push(item);
      groups.set(kind, group);
    }
    const bindings: (string | number)[] = [];
    const matches: string[] = [];
    for (const [kind, group] of groups) {
      if (kind === 0) {
        matches.push(node.is([0]));
        continue;
      }
      let set: string;
      if (group.length >= jsonSetThreshold) {
        bindings.push(JSON.stringify(group.map(scalarValue)));
        set = "SELECT value FROM json_each(?)";
      } else {
        bindings.push(...group.map(scalarValue));
        set = group.map(() => "?").join(", ");
      }
      matches.push(`(${node.is([kind])} AND ${node.value} IN (${set}))`);
    }
    const membership = `(${matches.join(" OR ")})`;
    // Missing is excluded by the type; containers are not JSON scalar values.
    return test(
      operator === "in"
        ? membership
        : `${node.is([0, 1, 2, 3])} AND NOT ${membership}`,
      ...bindings,
    );
  }
  if (operator === "between") {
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
    return test(
      `${node.is([type])} AND ${node.value} BETWEEN ? AND ?`,
      scalarValue(left),
      scalarValue(right),
    );
  }
  if (
    operator === "contains" ||
    operator === "startsWith" ||
    operator === "endsWith"
  ) {
    const input = scalar(value);
    if (typeof input !== "string") {
      throw new TypeError("String comparison requires a string.");
    }
    const text = node.is([1]);
    if (operator === "contains") {
      return test(`${text} AND INSTR(${node.value}, ?) > 0`, input);
    }
    if (operator === "startsWith") {
      return test(
        `${text} AND SUBSTR(${node.value}, 1, LENGTH(?)) = ?`,
        input,
        input,
      );
    }
    // An empty ending matches every string: this reads '' past its end.
    return test(
      `${text} AND SUBSTR(${node.value}, LENGTH(${node.value}) + 1 - LENGTH(?)) = ?`,
      input,
      input,
    );
  }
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
    // Null compares by type code, and has the lowest one.
    if (operator === "eq" || operator === "lte") return test(node.is([0]));
    if (operator === "gte") return test(node.is(ALL_TYPES));
    return test(operator === "lt" ? "0" : node.is([1, 2, 3, 4, 5]));
  }
  if (operator === "neq") {
    // A present, non-null JSON scalar of another type is unequal even if
    // its typed value column is NULL. Explicit Null, containers and Missing
    // remain outside the non-null scalar comparison domain.
    return test(
      `${node.is(SCALAR_TYPES)} AND (NOT ${node.is([type])} OR ${node.value} != ?)`,
      scalarValue(input),
    );
  }
  return test(
    `${node.is([type])} AND ${node.value} ${symbol} ?`,
    scalarValue(input),
  );
}

/**
 * Returns a single correlated SQLite predicate over the Event JSON object.
 * A path of plain member names is looked up directly where that is exact.
 * All other reads follow actual object members and array indexes. The event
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
  const member = memberPath(target.path);
  if (member) {
    const direct = nodeTest(condition, member.direct);
    // Bind each set once more here, not each of its values.
    const walked = nodeTest(condition, member.walked, 1);
    // SQLite may turn an EXISTS into a join and reorder it. A scalar subquery
    // stays one primary key lookup for each event that is tested.
    const exists = `((
    SELECT CASE WHEN ${member.unambiguous}
      THEN ${direct.sql}
      ELSE EXISTS (SELECT 1 FROM ${member.walked.from} AND ${walked.sql})
    END
    FROM events root WHERE root.event_pk = ${alias}.event_pk
  ) IS TRUE)`;
    return {
      sql: compiledPayloadPredicate(condition, exists),
      bindings: [...direct.bindings, ...walked.bindings],
    };
  }
  const segments = jsonPointerSegments(target.path);
  const test = nodeTest(condition, TRAVERSED_NODE);
  const exists = `EXISTS (
    WITH RECURSIVE ${jsonPointerNodesCte(alias)}
    SELECT 1
    FROM pointer_nodes resolved
    WHERE resolved.depth = ?
      AND ${test.sql}
  )`;
  return {
    sql: compiledPayloadPredicate(condition, exists),
    bindings: [JSON.stringify(segments), segments.length, ...test.bindings],
  };
}

function compiledPayloadPredicate(condition: FilterCondition, exists: string) {
  if (condition.operator === "notExists") return `NOT ${exists}`;
  const shape = payloadFilterShape(condition);
  return shape ? `${payloadIndexMarker(shape)} ${exists}` : exists;
}
