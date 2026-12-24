import {
  analyticsFilterDefinition,
  analyticsFilterRegistry,
  type FilterObservationKind,
} from "@/lib/filter-contract/filter-registry";
import {
  type FilterDocument,
  type FilterExpression,
  FilterValidationError,
  isLegacyFilterTarget,
  normalizeFilterDocument,
} from "@/lib/filter-contract/filters";

export type ObservationPredicatePlan =
  | { readonly kind: "all" }
  | { readonly kind: "none" }
  | { readonly kind: "expression"; readonly expression: FilterExpression };

export interface ObservationFilterPlan {
  readonly visit: ObservationPredicatePlan;
  readonly event: ObservationPredicatePlan;
}

const ALL: ObservationPredicatePlan = Object.freeze({ kind: "all" });
const NONE: ObservationPredicatePlan = Object.freeze({ kind: "none" });

/**
 * Assert that every atomic filter condition can survive observation
 * projection. Session/visitor facts are evaluated outside observations and
 * therefore cannot be carried by either the visit or event predicate.
 */
export function assertObservationFilterCompatible(
  document: FilterDocument,
): void {
  const normalized = normalizeFilterDocument(document, analyticsFilterRegistry);

  const visit = (expression: FilterExpression | null, path: string): void => {
    if (!expression) return;
    if (expression.kind === "condition") {
      if (!isLegacyFilterTarget(expression.target)) {
        throw new FilterValidationError(
          "observation_filter_target_unsupported",
          `${path}.target`,
          "Goal and Funnel observation predicates support only registered fields and event payload paths.",
        );
      }
      const fieldId =
        expression.target.kind === "field"
          ? expression.target.field
          : "event.payload";
      const definition = analyticsFilterDefinition(fieldId);
      if (!definition) {
        throw new FilterValidationError(
          "unknown_field",
          `${path}.target`,
          `Unknown filter field: ${fieldId}`,
        );
      }
      if (
        !definition.observationKinds.has("visit") &&
        !definition.observationKinds.has("event")
      ) {
        throw new FilterValidationError(
          "observation_incompatible",
          path,
          `Filter field is not supported by visit or event observations: ${fieldId}`,
        );
      }
      return;
    }
    if (expression.kind === "not") {
      visit(expression.child, `${path}.child`);
      return;
    }
    expression.children.forEach((child, index) =>
      visit(child, `${path}.children[${index}]`),
    );
  };

  visit(normalized.root, "root");
}

function conditionApplies(
  expression: FilterExpression,
  observationKind: FilterObservationKind,
): boolean {
  if (expression.kind !== "condition") return false;
  const fieldId =
    expression.target.kind === "field"
      ? expression.target.field
      : "event.payload";
  return Boolean(
    analyticsFilterDefinition(fieldId)?.observationKinds.has(observationKind),
  );
}

function project(
  expression: FilterExpression | null,
  observationKind: FilterObservationKind,
): ObservationPredicatePlan {
  if (!expression) return ALL;

  if (expression.kind === "condition") {
    return conditionApplies(expression, observationKind)
      ? { kind: "expression", expression }
      : NONE;
  }

  if (expression.kind === "not") {
    const child = project(expression.child, observationKind);
    if (child.kind === "none") return NONE;
    if (child.kind === "all") return NONE;
    return {
      kind: "expression",
      expression: { kind: "not", child: child.expression },
    };
  }

  const children = expression.children.map((child) =>
    project(child, observationKind),
  );
  if (expression.kind === "and") {
    if (children.some((child) => child.kind === "none")) return NONE;
    const applicable = children.flatMap((child) =>
      child.kind === "expression" ? [child.expression] : [],
    );
    if (applicable.length === 0) return ALL;
    if (applicable.length === 1) {
      return { kind: "expression", expression: applicable[0]! };
    }
    return {
      kind: "expression",
      expression: { kind: "and", children: applicable },
    };
  }

  if (children.some((child) => child.kind === "all")) return ALL;
  const applicable = children.flatMap((child) =>
    child.kind === "expression" ? [child.expression] : [],
  );
  if (applicable.length === 0) return NONE;
  if (applicable.length === 1) {
    return { kind: "expression", expression: applicable[0]! };
  }
  return {
    kind: "expression",
    expression: { kind: "or", children: applicable },
  };
}

/** Whether a condition is about something that only events have. */
const readsEvent = (expression: FilterExpression): boolean =>
  expression.kind === "condition"
    ? !conditionApplies(expression, "visit")
    : expression.kind === "not"
      ? readsEvent(expression.child)
      : expression.children.some(readsEvent);

/** Without the alternatives that a visit fulfils on its own. */
function eventBranches(expression: FilterExpression): FilterExpression | null {
  if (!readsEvent(expression)) return null;
  if (expression.kind === "condition" || expression.kind === "not")
    return expression;
  const branches = expression.children.flatMap((child, index) => {
    const branch = eventBranches(child);
    if (!branch) return [];
    if (expression.kind === "or") return [branch];
    return [
      {
        kind: "and" as const,
        children: expression.children.map((item, other) =>
          other === index ? branch : item,
        ),
      },
    ];
  });
  return branches.length === 1
    ? branches[0]!
    : { kind: "or", children: branches };
}

/**
 * The events that match a filter by themselves, and not only through the
 * values of their visit. In "this page or this event", only the event does.
 */
export function planOwnEvents(
  plan: ObservationFilterPlan,
): ObservationPredicatePlan {
  if (plan.event.kind !== "expression") return NONE;
  const expression = eventBranches(plan.event.expression);
  return expression ? { kind: "expression", expression } : NONE;
}

/**
 * Projects one FilterExpression into the two observation domains. This is a
 * semantic operation; SQL compilers must consume its result instead of
 * deciding Boolean applicability from storage sources.
 */
export function planObservationFilter(
  expression: FilterExpression | null,
): ObservationFilterPlan {
  return {
    visit: project(expression, "visit"),
    event: project(expression, "event"),
  };
}
