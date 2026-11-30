import "@tanstack/react-start/server-only";

import { AnnotationResourcePageSchema } from "@/lib/api-v1/contract/resources";
import { executePrivateAnnotationOperation } from "@/lib/api-v1/resources/annotations-service";
import {
  type DeferredPrivateReads,
  privateReadIdentity,
} from "@/lib/dashboard/client/request";
import { resolveDashboardSession } from "@/lib/edge/analytics/composition/ssr-query-runtime";
import { currentInvocationLogger } from "@/lib/edge/observability/logger";
import type { Env } from "@/lib/edge/types";
import {
  ANNOTATION_PAGE_LIMIT,
  annotationCoverageRange,
  type AnnotationRange,
} from "@/lib/site-annotations/coverage";

/** Called only after SSR has authorized this site. Stream at most one page;
 * subsequent pages use the same signed cursor through the private HTTP API. */
export function startAnnotationInitialRead(input: {
  request: Request;
  env: Env;
  siteId: string;
  window: AnnotationRange;
  reads: DeferredPrivateReads;
}): void {
  const { request, env, siteId, window, reads } = input;
  if (!siteId || siteId.startsWith("public:")) return;
  const coverage = annotationCoverageRange(window);
  const params = { siteId, ...coverage, limit: ANNOTATION_PAGE_LIMIT };
  const key = privateReadIdentity("/api/private/annotations", params);
  if (Object.hasOwn(reads, key)) return;
  const execute = async () => {
    if (request.signal.aborted) return null;
    const session = await resolveDashboardSession(request, env);
    if (!session || request.signal.aborted) return null;
    const result = await executePrivateAnnotationOperation(
      env,
      siteId,
      session.userId,
      "annotations.list",
      { siteId, ...coverage, page: { limit: ANNOTATION_PAGE_LIMIT } },
    );
    if (!result.ok || request.signal.aborted) return null;
    const page = AnnotationResourcePageSchema.parse(result.value);
    return { value: { data: page } };
  };
  const logger = currentInvocationLogger();
  const deferred = (
    logger ? logger.measure("dashboard.ssr.annotations", execute) : execute()
  ).catch(() => null);
  reads[key] = logger ? logger.track(deferred) : deferred;
}
