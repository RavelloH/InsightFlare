/** Site-owned outbound URL vocabulary. The browser and collector compare the
 * complete origin-and-path pair; enabling one host never approves another
 * host's paths. Empty means the site explicitly chose legacy behavior. */
export function validOutboundUrlTargets(value: unknown): value is string[] {
  if (!Array.isArray(value) || value.length > 32) return false;
  const seen = new Set<string>();
  for (const target of value) {
    if (typeof target !== "string" || target.length > 512 || seen.has(target))
      return false;
    try {
      const url = new URL(target);
      if (
        !/^https?:$/.test(url.protocol) ||
        target !== url.origin + url.pathname ||
        !/^\/(?:[A-Za-z0-9._~:-]+\/)*[A-Za-z0-9._~:-]*$/u.test(url.pathname)
      )
        return false;
      seen.add(target);
    } catch {
      return false;
    }
  }
  return true;
}

/** Revalidate the already projected destination, never browser-supplied raw
 * URL context. This does not attest which anchor was activated. */
export function acceptsOutboundUrlTarget(
  targets: readonly string[],
  eventData: unknown,
  sourceHostname: string,
): boolean {
  if (!eventData || typeof eventData !== "object") return false;
  const { url, domain } = eventData as Record<string, unknown>;
  if (typeof url !== "string" || !targets.includes(url)) return false;
  const host = new URL(url).hostname;
  return host === domain && host !== sourceHostname;
}
