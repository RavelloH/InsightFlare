import { createContext, type ReactNode, useContext, useMemo } from "react";
import { useQuery } from "@tanstack/react-query";

import type { PrivateReadTransport } from "@/lib/dashboard/client/data/types";
import type { Annotation } from "@/lib/site-annotations/client/api";
import {
  annotationCoverageQueryOptions,
  type AnnotationRange,
  annotationsInRange,
} from "@/lib/site-annotations/client/query";

import type { AnnotationCoverageStatus } from "./annotation-coverage-notice";

const SiteAnnotationsContext = createContext<{
  userId: string;
  siteId: string;
} | null>(null);
const EMPTY: readonly Annotation[] = [];
export function SiteAnnotationsProvider({
  userId,
  siteId,
  children,
}: {
  userId: string;
  siteId: string;
  children: ReactNode;
}) {
  const value = useMemo(() => ({ userId, siteId }), [userId, siteId]);
  return (
    <SiteAnnotationsContext.Provider value={value}>
      {children}
    </SiteAnnotationsContext.Provider>
  );
}

/** Who writes for which site; null outside of the pages of a site. */
export const useSiteAnnotationAccess = () => useContext(SiteAnnotationsContext);

/** Only explicit consumers in an authorized private site route can opt in. */
export function useSiteChartAnnotations(
  siteId: string | undefined,
  range: AnnotationRange,
  options?: {
    enabled?: boolean;
    transport?: PrivateReadTransport;
    displayRange?: AnnotationRange;
  },
) {
  const access = useContext(SiteAnnotationsContext);
  const authorized = Boolean(
    access &&
    (!siteId || siteId === access.siteId) &&
    !access.siteId.startsWith("public:") &&
    options?.enabled !== false,
  );
  const query = useQuery({
    ...annotationCoverageQueryOptions(
      authorized ? access!.userId : "",
      access?.siteId ?? "",
      range,
      undefined,
      options?.transport,
    ),
    enabled: authorized,
  });
  const from = options?.displayRange?.from ?? range.from,
    to = options?.displayRange?.to ?? range.to;
  const annotations = useMemo(
    () =>
      authorized
        ? annotationsInRange(query.data, { from, to }).filter(
            (item) => item.occurredAt <= Date.now(),
          )
        : EMPTY,
    [authorized, query.data, from, to],
  );
  const annotationStatus: AnnotationCoverageStatus = !authorized
    ? "ok"
    : query.isError
      ? "error"
      : query.data?.truncated
        ? "truncated"
        : "ok";
  return { annotations, annotationStatus };
}
