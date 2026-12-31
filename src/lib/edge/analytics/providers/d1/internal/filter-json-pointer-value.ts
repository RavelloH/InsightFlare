import {
  ALL_TYPES,
  type JsonNodeSql,
  jsonPointerNodesCte,
  jsonPointerSegments,
  memberPath,
  SCALAR_TYPES,
  TRAVERSED_NODE,
} from "./filter-json-pointer";
import { safeQualificationIdentifier } from "./filter-qualification";

/** Encoded, typed JSON scalar: SQL NULL means Missing; {"t":0} is JSON null. */
export interface SqlJsonValueRef {
  readonly sql: string;
  readonly bindings: readonly (string | number)[];
}

function encoded(node: JsonNodeSql): string {
  return `json_object('t', ${node.code},
      'v', CASE WHEN ${node.is(SCALAR_TYPES)} THEN ${node.value} ELSE NULL END
    )`;
}

/**
 * Fetch one exact JSON pointer node from properties_json: arrays use numeric
 * indexes and object members their literal keys. Containers have a
 * value_type and are not Missing.
 */
export function compileJsonPointerValue(
  eventAlias: string,
  pointer: string,
): SqlJsonValueRef {
  const alias = safeQualificationIdentifier(eventAlias);
  const member = memberPath(pointer);
  if (member) {
    const { unambiguous, direct, walked } = member;
    return {
      sql: `(SELECT CASE WHEN ${unambiguous}
      THEN CASE WHEN ${direct.is(ALL_TYPES)} THEN ${encoded(direct)} END
      ELSE (SELECT ${encoded(walked)} FROM ${walked.from} LIMIT 1) END
    FROM events root WHERE root.event_pk = ${alias}.event_pk)`,
      bindings: [],
    };
  }
  const segments = jsonPointerSegments(pointer);
  return {
    sql: `(WITH RECURSIVE ${jsonPointerNodesCte(alias)}
    SELECT ${encoded(TRAVERSED_NODE)}
    FROM pointer_nodes resolved
    WHERE resolved.depth = ? LIMIT 1)`,
    bindings: [JSON.stringify(segments), segments.length],
  };
}
