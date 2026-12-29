import type { QueryResultMeta } from "@/lib/edge/analytics/contract";
import type { AnalyticsDomainError } from "@/lib/edge/analytics/contract";

import type { AnalyticsOperationId } from "./operation-registry";

export class AnalyticsProviderDomainError extends Error {
  constructor(readonly domainError: AnalyticsDomainError) {
    super(domainError.kind);
    this.name = "AnalyticsProviderDomainError";
  }
}

/** The visitor or session has no activity in the selected range, or does not
 * exist. The two are not told apart. */
export function recordNotFound(resource: "visitor" | "session") {
  return new AnalyticsProviderDomainError({ kind: "not-found", resource });
}

/** The answer to a lookup, not a fault of the query. */
export function isRecordNotFound(error: AnalyticsDomainError): boolean {
  return (
    error.kind === "not-found" &&
    (error.resource === "visitor" ||
      error.resource === "session" ||
      error.resource === "event")
  );
}

export type AnalyticsServiceError =
  | { readonly kind: "deadline-exceeded" }
  | { readonly kind: "request-cancelled" }
  | { readonly kind: "query-cost-exceeded"; readonly cost: number }
  | {
      readonly kind: "invalid-input";
      readonly issues: readonly {
        readonly path: string;
        readonly code: string;
      }[];
    }
  | { readonly kind: "invalid-cursor"; readonly cursorKind: string }
  | {
      readonly kind: "operation-not-allowed";
      readonly operation: AnalyticsOperationId;
    }
  | {
      readonly kind: "domain-error";
      readonly error: AnalyticsDomainError;
    };

export type AnalyticsServiceResult<T> =
  | { readonly ok: true; readonly value: T; readonly meta?: QueryResultMeta }
  | { readonly ok: false; readonly error: AnalyticsServiceError };
