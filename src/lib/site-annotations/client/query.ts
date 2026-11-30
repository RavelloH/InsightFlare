import { queryOptions, type QueryClient } from "@tanstack/react-query";

import { consumeManagementSnapshot } from "@/lib/dashboard/management-data";
import {
  type Annotation,
  type AnnotationPageInput,
  AnnotationRequestError,
  listAnnotations,
} from "@/lib/site-annotations/client/api";

import type { PrivateReadTransport } from "@/lib/dashboard/client/data/types";
import {
  ANNOTATION_PAGE_LIMIT,
  annotationCoverageRange,
  type AnnotationRange,
} from "@/lib/site-annotations/coverage";
export {
  annotationCoverageRange,
  type AnnotationRange,
} from "@/lib/site-annotations/coverage";

const MAX_PAGES = 10;
export interface AnnotationCoverage extends AnnotationRange {
  readonly items: readonly Annotation[];
  readonly truncated: boolean;
}

export const annotationKeys = {
  all: (userId: string, siteId: string) =>
    ["site-annotations", userId, siteId] as const,
  coverage: (userId: string, siteId: string, coverage: AnnotationRange) =>
    [
      ...annotationKeys.all(userId, siteId),
      "coverage",
      coverage.from,
      coverage.to,
    ] as const,
  management: (userId: string, siteId: string) =>
    [...annotationKeys.all(userId, siteId), "management"] as const,
};

/** At most 2,000 rows per coverage load; callers can display a truncation warning. */
export async function fetchAnnotationCoverage(
  siteId: string,
  coverage: AnnotationRange,
  signal?: AbortSignal,
  transport?: PrivateReadTransport,
): Promise<AnnotationCoverage> {
  const items = new Map<string, Annotation>();
  let cursor: string | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    signal?.throwIfAborted();
    const result = await listAnnotations(
      siteId,
      { ...coverage, page: { limit: ANNOTATION_PAGE_LIMIT, cursor } },
      signal,
      page === 0 ? transport : undefined,
    );
    for (const row of result.items) {
      if (
        row.siteId !== siteId ||
        row.occurredAt < coverage.from ||
        row.occurredAt >= coverage.to
      )
        throw new Error("Invalid annotation coverage response");
      items.set(row.id, row);
    }
    const next = result.pagination.nextCursor;
    if (next === null)
      return { ...coverage, items: [...items.values()], truncated: false };
    if (next === cursor) throw new Error("Repeated annotation cursor");
    cursor = next;
  }
  return { ...coverage, items: [...items.values()], truncated: true };
}

export function annotationCoverageQueryOptions(
  userId: string,
  siteId: string,
  range: AnnotationRange,
  deferred?: Promise<AnnotationCoverage | null> | null,
  transport?: PrivateReadTransport,
) {
  const coverage = annotationCoverageRange(range);
  const queryKey = annotationKeys.coverage(userId, siteId, coverage);
  return queryOptions({
    queryKey,
    enabled: Boolean(userId && siteId && !siteId.startsWith("public:")),
    queryFn: async (context) => {
      if (!userId || !siteId || siteId.startsWith("public:"))
        throw new Error("Private site required");
      const snapshot = await consumeManagementSnapshot(
        context.client,
        queryKey,
        deferred,
      );
      if (
        snapshot?.from === coverage.from &&
        snapshot.to === coverage.to &&
        snapshot.items.every((row) => row.siteId === siteId)
      )
        return snapshot;
      return fetchAnnotationCoverage(
        siteId,
        coverage,
        context.signal,
        transport,
      );
    },
    staleTime: 5 * 60_000,
    gcTime: 10 * 60_000,
    refetchOnWindowFocus: false,
    refetchInterval: false,
    retry: (count, error) =>
      !(error instanceof AnnotationRequestError && error.status < 500) &&
      count < 1,
  });
}

/** Exact chart selection is a pure local operation, independent of query filters. */
export function annotationsInRange(
  coverage: AnnotationCoverage | undefined,
  range: AnnotationRange,
): readonly Annotation[] {
  return (
    coverage?.items.filter(
      (row) => row.occurredAt >= range.from && row.occurredAt < range.to,
    ) ?? []
  );
}

export function invalidateSiteAnnotations(
  client: QueryClient,
  userId: string,
  siteId: string,
) {
  return client.invalidateQueries({
    queryKey: annotationKeys.all(userId, siteId),
  });
}

/** Management pagination is independent from chart coverage. */
export function annotationManagementQueryOptions(
  userId: string,
  siteId: string,
  input: AnnotationPageInput = {},
) {
  return queryOptions({
    queryKey: [
      ...annotationKeys.management(userId, siteId),
      input.from ?? null,
      input.to ?? null,
      input.page?.limit ?? 100,
      input.page?.cursor ?? null,
    ],
    enabled: Boolean(userId && siteId && !siteId.startsWith("public:")),
    queryFn: ({ signal }) => {
      if (!userId || !siteId || siteId.startsWith("public:"))
        throw new Error("Private site required");
      return listAnnotations(siteId, input, signal);
    },
    staleTime: 60_000,
    refetchOnWindowFocus: false,
    retry: (count, error) =>
      !(error instanceof AnnotationRequestError && error.status < 500) &&
      count < 1,
  });
}
