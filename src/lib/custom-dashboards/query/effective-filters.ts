import type { BindingContext } from "@/lib/custom-dashboards/contract/config";
import {
  analyticsFilterRegistry,
  attachFilterScopePreference,
  FILTER_DOCUMENT_VERSION,
  type FilterDocument,
  type FilterExpression,
  type FilterScopePreference,
  formatFilterDsl,
  normalizeFilterDocument,
  parseFilterDsl,
} from "@/lib/filter-contract";

export type EffectiveFilters =
  | { readonly ok: true; readonly filters: FilterDocument }
  | {
      readonly ok: false;
      readonly reason: "invalid-filter" | "scope-conflict" | "invalid-range";
    };

export function parseBindingFilter(dsl: string): FilterDocument | null {
  if (!dsl.trim()) return { version: FILTER_DOCUMENT_VERSION, root: null };
  try {
    return parseFilterDsl(dsl, analyticsFilterRegistry, {
      audience: "private-dashboard",
    });
  } catch {
    return null;
  }
}

/** The filter that a dashboard opens with, written as its cards ask for it:
 * the page applies the saved filter in normalized form. */
export function openingFilter(defaults: {
  readonly filterDsl: string;
  readonly scopePreference: FilterScopePreference;
}): { filterDsl: string; scopePreference: FilterScopePreference } | null {
  const filters = parseBindingFilter(defaults.filterDsl);
  if (!filters) return null;
  try {
    return {
      filterDsl: formatFilterDsl(
        normalizeFilterDocument(filters, analyticsFilterRegistry),
      ),
      scopePreference: filters.root ? defaults.scopePreference : "auto",
    };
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
  try {
    const merged = normalizeFilterDocument(
      {
        version: FILTER_DOCUMENT_VERSION,
        root: andRoots(global.root, own.root),
      },
      analyticsFilterRegistry,
    );
    return {
      ok: true,
      filters: attachFilterScopePreference(merged, scopes[0] ?? "auto"),
    };
  } catch {
    return { ok: false, reason: "invalid-filter" };
  }
}
