const URL_ESCAPE_PATTERN = /%[0-9A-Fa-f]{2}/;

export function decodeUrlDisplayValue(value: string): string {
  const normalized = String(value ?? "");
  if (!URL_ESCAPE_PATTERN.test(normalized)) return normalized;

  try {
    return decodeURI(normalized);
  } catch {
    try {
      return decodeURIComponent(normalized);
    } catch {
      return normalized;
    }
  }
}

const ABSOLUTE_URL_PATTERN = /^[a-z][a-z\d+\-.]*:\/\//i;
const LINK_PROTOCOLS = new Set(["http:", "https:"]);

/**
 * Turns a tracked referrer, page URL or hostname into an outbound link.
 * These values come from visitors, so only http(s) results are returned;
 * `javascript://...` and other schemes must never reach `window.open`/href.
 */
export function toAbsoluteHttpsUrl(value: string): string | null {
  const raw = String(value ?? "").trim();
  if (!raw) return null;
  let url: URL;
  try {
    if (ABSOLUTE_URL_PATTERN.test(raw)) url = new URL(raw);
    else if (raw.startsWith("//")) url = new URL(`https:${raw}`);
    else url = new URL(`https://${raw}`);
  } catch {
    return null;
  }
  return LINK_PROTOCOLS.has(url.protocol) ? url.toString() : null;
}
