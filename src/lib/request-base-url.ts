import { canonicalOrigin } from "@/lib/instance-origin";

/** The canonical origin for a request, preferring a configured public origin when provided. */
export function requestBaseUrl(
  request: Request,
  publicOrigin?: string | null,
): string {
  if (canonicalOrigin(publicOrigin)) return publicOrigin;
  return new URL(request.url).origin;
}
