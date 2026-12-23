/**
 * Strict JSON object scanner for trusted server-side Event ingestion.
 *
 * `JSON.parse` silently keeps the last duplicate key and rounds numbers, so
 * the raw request text is scanned once: duplicate keys are rejected and the
 * original token of every object member number is retained for contracts
 * that need lossless integers (system amounts).
 */

export interface StrictJsonLimits {
  maxBytes: number;
  maxNodes: number;
  maxDepth: number;
}

export type StrictJsonResult =
  | {
      ok: true;
      value: Record<string, unknown>;
      nodeCount: number;
      /** Raw source token of a number member of any parsed object. */
      numberToken(owner: object, key: string): string | undefined;
    }
  | { ok: false; error: StrictJsonError };

export type StrictJsonError =
  | "event_payload_too_large"
  | "event_payload_invalid_json"
  | "event_payload_not_object"
  | "event_payload_duplicate_key"
  | "event_payload_complexity"
  | "event_payload_number";

class StrictJsonFailure extends Error {
  constructor(readonly code: StrictJsonError) {
    super(code);
  }
}

const NUMBER_PATTERN = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;

function defineMember(
  target: Record<string, unknown>,
  key: string,
  value: unknown,
): void {
  // Own data property even for "__proto__", matching JSON.parse semantics.
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

export function parseStrictJsonObject(
  text: string,
  limits: StrictJsonLimits,
): StrictJsonResult {
  if (new TextEncoder().encode(text).byteLength > limits.maxBytes) {
    return { ok: false, error: "event_payload_too_large" };
  }
  let index = 0;
  let nodes = 0;
  const tokens = new WeakMap<object, Map<string, string>>();

  const fail = (code: StrictJsonError): never => {
    throw new StrictJsonFailure(code);
  };
  const skipWhitespace = (): void => {
    while (index < text.length) {
      const char = text.charCodeAt(index);
      if (char === 0x20 || char === 0x0a || char === 0x0d || char === 0x09) {
        index += 1;
      } else break;
    }
  };
  const parseString = (): string => {
    const start = index;
    index += 1;
    while (index < text.length) {
      const char = text.charCodeAt(index);
      if (char === 0x22) {
        index += 1;
        // Delegate escape decoding to the platform parser on the exact token.
        return JSON.parse(text.slice(start, index)) as string;
      }
      if (char === 0x5c) index += 2;
      else if (char < 0x20) fail("event_payload_invalid_json");
      else index += 1;
    }
    return fail("event_payload_invalid_json");
  };
  const parseValue = (
    depth: number,
    owner: Record<string, unknown> | null,
    memberKey: string | null,
  ): unknown => {
    nodes += 1;
    if (nodes > limits.maxNodes || depth > limits.maxDepth) {
      fail("event_payload_complexity");
    }
    skipWhitespace();
    const char = text[index];
    if (char === "{") {
      index += 1;
      const object: Record<string, unknown> = {};
      const seen = new Set<string>();
      skipWhitespace();
      if (text[index] === "}") {
        index += 1;
        return object;
      }
      for (;;) {
        skipWhitespace();
        if (text[index] !== '"') fail("event_payload_invalid_json");
        const key = parseString();
        if (seen.has(key)) fail("event_payload_duplicate_key");
        seen.add(key);
        skipWhitespace();
        if (text[index] !== ":") fail("event_payload_invalid_json");
        index += 1;
        defineMember(object, key, parseValue(depth + 1, object, key));
        skipWhitespace();
        if (text[index] === ",") {
          index += 1;
          continue;
        }
        if (text[index] === "}") {
          index += 1;
          return object;
        }
        fail("event_payload_invalid_json");
      }
    }
    if (char === "[") {
      index += 1;
      const array: unknown[] = [];
      skipWhitespace();
      if (text[index] === "]") {
        index += 1;
        return array;
      }
      for (;;) {
        array.push(parseValue(depth + 1, null, null));
        skipWhitespace();
        if (text[index] === ",") {
          index += 1;
          continue;
        }
        if (text[index] === "]") {
          index += 1;
          return array;
        }
        fail("event_payload_invalid_json");
      }
    }
    if (char === '"') return parseString();
    if (text.startsWith("true", index)) {
      index += 4;
      return true;
    }
    if (text.startsWith("false", index)) {
      index += 5;
      return false;
    }
    if (text.startsWith("null", index)) {
      index += 4;
      return null;
    }
    NUMBER_PATTERN.lastIndex = index;
    const match = NUMBER_PATTERN.exec(text);
    if (!match) return fail("event_payload_invalid_json");
    index += match[0].length;
    const value = Number(match[0]);
    if (!Number.isFinite(value)) fail("event_payload_number");
    if (owner !== null && memberKey !== null) {
      let members = tokens.get(owner);
      if (!members) tokens.set(owner, (members = new Map()));
      members.set(memberKey, match[0]);
    }
    return value;
  };

  try {
    skipWhitespace();
    if (text[index] !== "{") {
      return {
        ok: false,
        error:
          index < text.length && /^[[\-"0-9tfn]/.test(text[index] ?? "")
            ? "event_payload_not_object"
            : "event_payload_invalid_json",
      };
    }
    const value = parseValue(0, null, null) as Record<string, unknown>;
    skipWhitespace();
    if (index !== text.length) fail("event_payload_invalid_json");
    return {
      ok: true,
      value,
      nodeCount: nodes,
      numberToken: (owner, key) => tokens.get(owner)?.get(key),
    };
  } catch (error) {
    if (error instanceof StrictJsonFailure) {
      return { ok: false, error: error.code };
    }
    return { ok: false, error: "event_payload_invalid_json" };
  }
}

/** Exact decimal integer token within the JS safe integer range. */
export function isLosslessSafeIntegerToken(token: string): boolean {
  if (!/^(?:0|-?[1-9]\d{0,15})$/.test(token)) return false;
  return Number.isSafeInteger(Number(token));
}
