export const AI_REQUEST_LIMITS = { items: 500, bodyBytes: 256 * 1024 };
export const AI_REQUEST_ID_PATTERN = /^[a-zA-Z0-9._:-]{1,128}$/u;

const encoder = new TextEncoder();
export function validAiRequestPath(path: string): boolean {
  return (
    path.startsWith("/") &&
    !path.startsWith("//") &&
    path.length <= 1024 &&
    encoder.encode(path).length <= 3072 &&
    !/[?#\\\p{Cc}\p{Cs}]/u.test(path)
  );
}

export const AI_REQUEST_ISO_DATETIME =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/u;

export function aiRequestOccurrence(value: unknown): number | null | undefined {
  if (value === undefined) return null;
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0)
    return value;
  if (typeof value !== "string" || !AI_REQUEST_ISO_DATETIME.test(value))
    return undefined;
  const date = Date.parse(value);
  if (!Number.isSafeInteger(date) || date <= 0) return undefined;
  // Date.parse normalizes invalid days such as February 30.
  const day = value.slice(0, 10);
  return new Date(day).toISOString().startsWith(day) ? date : undefined;
}
