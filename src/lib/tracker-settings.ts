import type { ParsedBlockingRules } from "@/lib/blocking/contract";

/** A report without a pathname must never bypass a rule that needed that context. */
export function allowsPathless404(rules: ParsedBlockingRules): boolean {
  return (
    rules.ok &&
    rules.fields.paths.rules.length === 0 &&
    rules.fields.queryParameters.rules.length === 0 &&
    rules.fields.referrers.rules.length === 0
  );
}
