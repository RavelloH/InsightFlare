import { z } from "zod";

/** The public schema that checked the value at the first `depth` keys of a path. */
export type ArgumentSchema = (
  tool: string,
  args: unknown,
  path: readonly PropertyKey[],
) => { schema: z.ZodType; depth: number } | undefined;

type Node = {
  $ref?: string;
  $defs?: Record<string, Node>;
  type?: string | string[];
  const?: unknown;
  enum?: unknown[];
  anyOf?: Node[];
  oneOf?: Node[];
  allOf?: Node[];
  properties?: Record<string, Node>;
  required?: string[];
  items?: Node;
  format?: string;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  exclusiveMaximum?: number;
  minItems?: number;
  maxItems?: number;
  minLength?: number;
  maxLength?: number;
};
type Defs = Record<string, Node>;

const MAX_ALLOWED = 60;
const MAX_EXPECTED = 300;
const MAX_CHOICES = 12;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const child = (value: unknown, key: PropertyKey) =>
  isRecord(value) || Array.isArray(value)
    ? (value as Record<PropertyKey, unknown>)[key]
    : undefined;
const literal = (value: unknown) =>
  value === null || ["string", "number", "boolean"].includes(typeof value);

const converted = new WeakMap<z.ZodType, Node>();
/** Converted once, as one call can have many issues with the same schema. */
function jsonSchema(schema: z.ZodType): Node {
  let node = converted.get(schema);
  if (!node) {
    node = z.toJSONSchema(schema, {
      io: "input",
      unrepresentable: "any",
    }) as Node;
    converted.set(schema, node);
  }
  return node;
}

/** The schemas that a value may match, with references and unions resolved. */
function variants(node: Node, defs: Defs, seen = 0): Node[] {
  if (seen > 8) return [];
  if (node.$ref) {
    const target = defs[node.$ref.replace("#/$defs/", "")];
    return target ? variants(target, defs, seen + 1) : [];
  }
  const options = node.oneOf ?? node.anyOf ?? node.allOf;
  return options
    ? options.flatMap((option) => variants(option, defs, seen + 1))
    : [node];
}

/** Of the variants of an object, those with the kind or type it was given. */
function matching(nodes: Node[], value: unknown): Node[] {
  if (!isRecord(value) || nodes.length < 2) return nodes;
  const matched = nodes.filter((node) =>
    Object.entries(node.properties ?? {}).every(
      ([name, property]) =>
        property.const === undefined || property.const === value[name],
    ),
  );
  return matched.length ? matched : nodes;
}

function find(
  root: Node,
  path: readonly PropertyKey[],
  value: unknown,
  defs: Defs,
): Node[] {
  let nodes = matching(variants(root, defs), value);
  for (const key of path) {
    value = child(value, key);
    nodes = matching(
      nodes.flatMap((node) => {
        const next =
          typeof key === "number" ? node.items : node.properties?.[String(key)];
        return next ? variants(next, defs) : [];
      }),
      value,
    );
  }
  return nodes;
}

/** Limits as text; a whole number has those of its type, which say nothing. */
function limits(min = -Infinity, max = Infinity) {
  const least = min > Number.MIN_SAFE_INTEGER;
  const most = max < Number.MAX_SAFE_INTEGER;
  if (least && most) return `${min} to ${max}`;
  return least ? `at least ${min}` : most ? `at most ${max}` : "";
}

function numberLimits(node: Node) {
  const { exclusiveMinimum: above, exclusiveMaximum: below } = node;
  // For a whole number, the next one is the limit.
  const step = node.type === "integer" ? 1 : undefined;
  return [
    limits(
      node.minimum ??
        (above !== undefined && step ? Math.floor(above) + step : undefined),
      node.maximum ??
        (below !== undefined && step ? Math.ceil(below) - step : undefined),
    ),
    ...(step || above === undefined ? [] : [`above ${above}`]),
    ...(step || below === undefined ? [] : [`below ${below}`]),
  ]
    .filter(Boolean)
    .join(" and ");
}

/** A schema as short text, in the style of the query signatures. */
function shape(nodes: Node[], defs: Defs, depth: number): string {
  const texts = nodes.map((node) => {
    if (node.const !== undefined) return String(node.const);
    if (node.enum)
      return node.enum.length > MAX_CHOICES
        ? `one of ${node.enum.length} values`
        : node.enum.map(String).join("|");
    if (node.properties) {
      if (!depth) return "object";
      const names = Object.entries(node.properties).map(([name, property]) => {
        const needed = node.required?.includes(name);
        const inner = shape(variants(property, defs), defs, depth - 1);
        return `${name}${needed ? "" : "?"}:${inner}`;
      });
      return `{${names.join(", ")}}`;
    }
    if (node.items)
      return `[${shape(variants(node.items, defs), defs, depth)}]`;
    if (node.format === "date-time") return "time such as 2026-01-31T00:00:00Z";
    if (node.format === "date") return "date such as 2026-01-31";
    if (node.type === "integer" || node.type === "number")
      return `${node.type} ${numberLimits(node)}`.trim();
    return typeof node.type === "string" ? node.type : "value";
  });
  return [...new Set(texts)].join(" | ");
}

function expectedAt(nodes: Node[], defs: Defs): string | undefined {
  for (const depth of [2, 1, 0]) {
    const text = shape(nodes, defs, depth);
    if (text && text !== "value" && text.length <= MAX_EXPECTED) return text;
  }
  return undefined;
}

/**
 * What the public schema takes where an issue is. Nothing of the received value
 * is used in the answer: choices, names and limits come from the schema.
 */
export function parameterHint(
  issue: z.core.$ZodIssue,
  tool: string,
  args: unknown,
  schemaOf?: ArgumentSchema,
): { allowed?: unknown[]; expected?: string } {
  const allowed = (values: readonly unknown[]) => {
    const list = values.filter(literal);
    return list.length && list.length <= MAX_ALLOWED ? { allowed: list } : {};
  };
  const text = (value: string | undefined) =>
    value ? { expected: value } : {};
  if (issue.code === "invalid_value") return allowed(issue.values);
  if (issue.code === "invalid_union" && "options" in issue && issue.options)
    return allowed(issue.options as unknown[]);
  if (issue.code === "custom") {
    // Only a rule that says so has a public text.
    const rule = issue.params?.expected;
    return text(
      typeof rule === "string" ? rule.replace(/^Expected /, "") : undefined,
    );
  }
  const found = schemaOf?.(tool, args, issue.path);
  let defs: Defs = {};
  let nodes: Node[] = [];
  if (found) {
    const root = jsonSchema(found.schema);
    defs = root.$defs ?? {};
    nodes = find(
      root,
      issue.path.slice(found.depth),
      issue.path.slice(0, found.depth).reduce(child, args),
      defs,
    );
  }
  switch (issue.code) {
    case "unrecognized_keys":
      return allowed([
        ...new Set(nodes.flatMap((node) => Object.keys(node.properties ?? {}))),
      ]);
    case "invalid_type":
      return text(
        expectedAt(nodes, defs) ??
          (issue.expected === "record" ? "object" : issue.expected),
      );
    case "too_small":
    case "too_big": {
      const list = nodes.find((node) => node.items);
      const string = nodes.find((node) => node.type === "string");
      return text(
        list && issue.origin === "array"
          ? `list of ${limits(list.minItems, list.maxItems)} items`
          : string && issue.origin === "string"
            ? `text of ${limits(string.minLength, string.maxLength)} characters`
            : expectedAt(nodes, defs),
      );
    }
    case "invalid_format":
    case "invalid_union":
      return text(expectedAt(nodes, defs));
    default:
      return {};
  }
}
