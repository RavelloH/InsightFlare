/**
 * Shared RFC 6901 JSON Pointer traversal and wildcard projection semantics
 * used by Demo Explore, the in-memory filter evaluator, and D1 SQL compilation.
 *
 * - Array parents expand `*` to all elements in ascending index order
 *   (`0, 1, 2, ...`) and accept canonical nonnegative integer subscripts
 *   (`0`, `1`, `2`, ...; leading zeros like `01` do not match arrays).
 * - Object parents match decoded member names literally (including `"*"` and
 *   `"01"`).
 * - Single-value projection (`projectJsonPointerValue`) returns the first
 *   matching node in depth-first lexicographical array-index order, matching
 *   D1 `compileJsonPointerValue` (`ORDER BY resolved.ord ASC LIMIT 1`).
 */

const CANONICAL_ARRAY_INDEX = /^(?:0|[1-9][0-9]*)$/;

export function decodeJsonPointerSegments(pointer: string): readonly string[] {
  if (pointer === "/") return [];
  if (!pointer.startsWith("/")) {
    throw new TypeError("Invalid JSON pointer: missing leading slash.");
  }
  return pointer
    .slice(1)
    .split("/")
    .map((token) => {
      if (/~(?![01])/.test(token)) {
        throw new TypeError("Invalid JSON pointer escape.");
      }
      return token.replace(/~1/g, "/").replace(/~0/g, "~");
    });
}

export function resolveJsonPointerValues(
  payload: unknown,
  pointer: string,
): unknown[] {
  if (payload === undefined) return [];
  let currentNodes: unknown[] = [payload];
  for (const segment of decodeJsonPointerSegments(pointer)) {
    const nextNodes: unknown[] = [];
    for (const node of currentNodes) {
      if (node === null || typeof node !== "object") continue;
      if (Array.isArray(node)) {
        if (segment === "*") {
          for (let index = 0; index < node.length; index += 1) {
            nextNodes.push(node[index]);
          }
        } else if (CANONICAL_ARRAY_INDEX.test(segment)) {
          const index = Number(segment);
          if (Number.isSafeInteger(index) && index < node.length) {
            nextNodes.push(node[index]);
          }
        }
      } else if (Object.prototype.hasOwnProperty.call(node, segment)) {
        nextNodes.push((node as Record<string, unknown>)[segment]);
      }
    }
    if (nextNodes.length === 0) return [];
    currentNodes = nextNodes;
  }
  return currentNodes;
}

export type JsonPointerProjection =
  { readonly found: true; readonly value: unknown } | { readonly found: false };

export function projectJsonPointerValue(
  payload: unknown,
  pointer: string,
): JsonPointerProjection {
  const values = resolveJsonPointerValues(payload, pointer);
  return values.length > 0
    ? { found: true, value: values[0] }
    : { found: false };
}
