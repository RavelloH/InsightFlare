import type { BindingContext } from "@/lib/custom-dashboards/contract/config";
import {
  analyticsFilterRegistry,
  attachFilterScopePreference,
  FILTER_DOCUMENT_VERSION,
  type FilterDocument,
  type FilterExpression,
  type FilterScopePreference,
  parseFilterDsl,
} from "@/lib/filter-contract";

export type EffectiveFilters =
  | { readonly ok: true; readonly filters: FilterDocument }
  | {
      readonly ok: false;
      readonly reason: "invalid-filter" | "scope-conflict";
    };

function parseBindingFilter(dsl: string): FilterDocument | null {
  if (!dsl.trim()) return { version: FILTER_DOCUMENT_VERSION, root: null };
  try {
    return parseFilterDsl(dsl, analyticsFilterRegistry, {
      audience: "private-dashboard",
    });
  } catch {
    return null;
  }
}

function andRoots(
  left: FilterExpression | null,
  right: FilterExpression | null,
): FilterExpression | null {
  if (!left) return right;
  if (!right) return left;
  // Keep both subtrees intact so OR/NOT inside either side are preserved.
  return { kind: "and", children: [left, right] };
}

/**
 * The filter one binding queries with. `inherit` intersects the dashboard's
 * global filter with the binding's own; `independent` ignores the global
 * filter. Explicit scopes must agree: a conflict is an error, never a
 * silently dropped condition.
 */
export function effectiveBindingFilters(
  global: FilterDocument,
  globalScope: FilterScopePreference,
  context: BindingContext,
): EffectiveFilters {
  const own = parseBindingFilter(context.filterDsl);
  if (!own) return { ok: false, reason: "invalid-filter" };
  if (context.filterMode === "independent")
    return {
      ok: true,
      filters: attachFilterScopePreference(own, context.scopePreference),
    };
  const scopes = [globalScope, context.scopePreference].filter(
    (scope) => scope !== "auto",
  );
  if (new Set(scopes).size > 1) return { ok: false, reason: "scope-conflict" };
  return {
    ok: true,
    filters: attachFilterScopePreference(
      {
        version: FILTER_DOCUMENT_VERSION,
        root: andRoots(global.root, own.root),
      },
      scopes[0] ?? "auto",
    ),
  };
}
