/** The address that a request was sent to, also behind a proxy. */
export function requestBaseUrl(request: Request): string {
  const host =
    request.headers.get("x-forwarded-host") ?? request.headers.get("host");
  const { origin, protocol } = new URL(request.url);
  if (!host) return origin;
  const proto =
    request.headers.get("x-forwarded-proto") ?? protocol.replace(":", "");
  return `${proto}://${host}`;
}
