import { looksPersonal } from "./privacy-personal";

/** What one property of a record can hold. */
export const REDACTED_SEGMENT = ":redacted";

/** Without credentials, query and fragment. A path segment that looks personal
 * is replaced, so the rest of the path stays useful. */
export function cleanUrl(value: string): string | undefined {
  if (value.length > 2048) return;
  // A host name on its own.
  if (/^[a-z\d_](?:[a-z\d._-]*[a-z\d])?$/i.test(value)) return value;
  const absolute = /^https?:\/\//i.test(value);
  if (!absolute && !/^\/(?![/\\])/.test(value)) return;
  try {
    const url = new URL(value, "https://local.invalid");
    const path = url.pathname
      .split("/")
      .map((segment) => {
        try {
          return looksPersonal(decodeURIComponent(segment))
            ? REDACTED_SEGMENT
            : segment;
        } catch {
          return REDACTED_SEGMENT;
        }
      })
      .join("/");
    const clean = (absolute ? url.origin : "") + path;
    return clean.length > 500 ? undefined : clean;
  } catch {
    return;
  }
}
