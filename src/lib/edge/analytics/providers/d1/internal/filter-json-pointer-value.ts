import {
  jsonPointerNodesCte,
  jsonPointerSegments,
} from "./filter-json-pointer";
import { safeQualificationIdentifier } from "./filter-qualification";

/** Encoded, typed JSON scalar: SQL NULL means Missing; {"t":0} is JSON null. */
export interface SqlJsonValueRef {
  readonly sql: string;
  readonly bindings: readonly (string | number)[];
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
  const segments = jsonPointerSegments(pointer);
  return {
    sql: `(WITH RECURSIVE ${jsonPointerNodesCte(alias)}
    SELECT json_object('t', resolved.value_type,
      'v', CASE WHEN resolved.value_type IN (1, 2, 3) THEN resolved.value ELSE NULL END
    )
    FROM pointer_nodes resolved
    WHERE resolved.depth = ? LIMIT 1)`,
    bindings: [JSON.stringify(segments), segments.length],
  };
}
