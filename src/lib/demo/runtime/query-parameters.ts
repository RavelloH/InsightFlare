import type {
  FilterDocument,
  FilterScope,
  QueryOperation,
  QueryTime,
} from "@/lib/edge/analytics/contract";
import { formatFilterDsl } from "@/lib/filter-contract";

export interface DemoQueryParametersInput {
  readonly url: URL;
  readonly siteId: string;
  readonly operation?: QueryOperation;
  readonly resolvedScope?: FilterScope;
  readonly canonicalQuery?: unknown;
}

/** Shared by the HTTP adapter and browser Demo transport. */
export function demoQueryParameters(
  input: DemoQueryParametersInput,
): Record<string, string | number> | null {
  const { url, siteId } = input;
  const params = Object.fromEntries(url.searchParams) as Record<
    string,
    string | number
  >;
  params.siteId = siteId;
  if (input.operation) params.operation = input.operation;
  if (input.resolvedScope) params.resolvedScope = input.resolvedScope;
  if (input.canonicalQuery && typeof input.canonicalQuery === "object") {
    const canonical = input.canonicalQuery as {
      readonly time?: QueryTime;
      readonly filters?: FilterDocument;
      readonly scopePreference?: string;
      readonly current?: {
        readonly time?: QueryTime;
        readonly filters?: FilterDocument;
        readonly scopePreference?: string;
      };
    };
    const side = canonical.current ?? canonical;
    const { time, filters, scopePreference } = side;
    if (!time) return null;
    params.from = time.range.startMs;
    params.to = time.range.endExclusiveMs;
    params.timeZone = time.reportingTimeZone;
    params.nowMs = time.capturedAtMs;
    params.__filterDsl = formatFilterDsl(filters ?? { version: 1, root: null });
    params.scope = scopePreference ?? "auto";
    if (time.fullHistory) params.__filterFullHistory = "true";
    else delete params.__filterFullHistory;
    if (time.filterRange) {
      params.__filterRangeExplicit = "true";
      if (time.filterRange.startMs !== undefined)
        params.filterFromMs = time.filterRange.startMs;
      else delete params.filterFromMs;
      if (time.filterRange.endExclusiveMs !== undefined)
        params.filterToMs = time.filterRange.endExclusiveMs;
      else delete params.filterToMs;
    } else {
      delete params.__filterRangeExplicit;
      delete params.filterFromMs;
      delete params.filterToMs;
    }
    if (time.filterRangeEmpty) params.__filterRangeEmpty = "true";
    else delete params.__filterRangeEmpty;
    if (time.readRange) {
      params.readFromMs = time.readRange.startMs;
      params.readToMs = time.readRange.endExclusiveMs;
    } else {
      delete params.readFromMs;
      delete params.readToMs;
    }
  }

  return params;
}
