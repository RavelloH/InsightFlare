// A configured origin is compared byte-for-byte with URL.origin at every entry.
export function canonicalOrigin(value: unknown): value is string {
  if (
    typeof value !== "string" ||
    value.length > 300 ||
    !value.startsWith("https://")
  )
    return false;
  try {
    const url = new URL(value);
    return (
      url.origin === value &&
      !url.hostname.endsWith(".") &&
      url.hostname.length > 0
    );
  } catch {
    return false;
  }
}
