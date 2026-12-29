import type { AgentIssue } from "@/lib/agent/validation/issues";
import { analyticsFilterFieldsForPrincipal } from "@/lib/edge/analytics/contract/filter-access";
import { FilterDslParseError } from "@/lib/filter-contract/filter-dsl";
import { analyticsFilterRegistry } from "@/lib/filter-contract/filter-registry";
import {
  type FilterDocument,
  FilterValidationError,
} from "@/lib/filter-contract/filters";

type Principal = Parameters<typeof analyticsFilterFieldsForPrincipal>[0];
type Fields = ReadonlySet<string>;

const DISCOVER_FIELDS =
  "discover(type=filter_field) lists the fields that this connection may use.";
const MAX_NAMES = 5;

const bare = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, "");
const leaf = (field: string) => bare(field.slice(field.lastIndexOf(".") + 1));

/** Fields whose name is close to one that does not exist, the closest first. */
export function similarFields(name: string, fields: Fields): string[] {
  const wanted = bare(name);
  const last = leaf(name);
  if (!wanted || !last) return [];
  const distance = (field: string) => {
    const id = bare(field);
    if (id === wanted) return 0;
    if (leaf(field) === last || leaf(field) === wanted) return 1;
    if (last.length < 3) return Infinity;
    if (leaf(field).includes(last) || last.includes(leaf(field))) return 2;
    return id.includes(last) ? 3 : Infinity;
  };
  return [...fields]
    .map((field) => ({ field, rank: distance(field) }))
    .filter(({ rank }) => rank < Infinity)
    .sort((a, b) => a.rank - b.rank || a.field.localeCompare(b.field))
    .slice(0, MAX_NAMES)
    .map(({ field }) => field);
}

/** Registered fields that a filter uses but this connection may not. */
function refusedFields(document: FilterDocument, fields: Fields): string[] {
  const refused = new Set<string>();
  const visit = (node: unknown) => {
    if (!node || typeof node !== "object") return;
    const { kind, field } = node as { kind?: unknown; field?: unknown };
    const id =
      kind === "field"
        ? field
        : kind === "event-payload"
          ? "event.payload"
          : null;
    if (
      typeof id === "string" &&
      analyticsFilterRegistry.has(id) &&
      !fields.has(id)
    )
      refused.add(id);
    Object.values(node).forEach(visit);
  };
  visit(document.root);
  return [...refused].slice(0, MAX_NAMES);
}

/** "root.children[0].value" as the path of an argument. */
const treePath = (path: string) =>
  path === "root" || path.startsWith("root.")
    ? path
        .split(".")
        .slice(1)
        .flatMap((part) => {
          const [name, ...indexes] = part.split(/[[\]]+/).filter(Boolean);
          return [name, ...indexes.map(Number)];
        })
    : [];
const valueAt = (value: unknown, path: readonly (string | number)[]) =>
  path.reduce<unknown>(
    (current, key) =>
      current && typeof current === "object" && Object.hasOwn(current, key)
        ? (current as Record<string | number, unknown>)[key]
        : undefined,
    value,
  );

type FilterInput = {
  /** Where the caller wrote the filter. */
  path: (string | number)[];
  principal: Principal;
  operation?: "explore";
  /** The syntax tree, if the filter was not written as DSL. */
  tree?: unknown;
  document?: FilterDocument;
};
/**
 * What is wrong with a filter, where, and what the contract takes there. A part
 * of the filter may be private, so none is repeated: a place in the DSL is an
 * offset, and all names come from the registry.
 */
export function filterIssueOf(
  error: unknown,
  { path, principal, operation, tree, document }: FilterInput,
): AgentIssue | undefined {
  let cause = error;
  while (
    cause instanceof Error &&
    !(cause instanceof FilterDslParseError) &&
    !(cause instanceof FilterValidationError)
  )
    cause = cause.cause;
  const dsl = cause instanceof FilterDslParseError ? cause : undefined;
  const validation = cause instanceof FilterValidationError ? cause : undefined;
  const found = dsl ?? validation;
  if (!found) return undefined;
  const fields = analyticsFilterFieldsForPrincipal(principal, operation);
  const inTree =
    validation && tree !== undefined ? treePath(validation.path) : [];
  let suggestion: string | undefined;
  if (found.code === "unknown_field") {
    const name = dsl
      ? dsl.source?.slice(dsl.offset, dsl.offset + dsl.length)
      : valueAt(tree, inTree);
    const similar = typeof name === "string" ? similarFields(name, fields) : [];
    suggestion = similar.length
      ? `Similar fields: ${similar.join(", ")}. ${DISCOVER_FIELDS}`
      : DISCOVER_FIELDS;
  } else if (found.code === "field_not_allowed") {
    const refused = document ? refusedFields(document, fields) : [];
    suggestion = refused.length
      ? `This connection may not filter by ${refused.join(", ")}. ${DISCOVER_FIELDS}`
      : DISCOVER_FIELDS;
  } else if (found.code.startsWith("observation_"))
    suggestion =
      "Use a condition about single visits or events, as for a goal.";
  return {
    path: [...path, ...inTree],
    reason: found.code,
    ...(dsl ? { offset: dsl.offset } : {}),
    ...(found.expected ? { expected: found.expected } : {}),
    ...(suggestion ? { suggestion } : {}),
  };
}
