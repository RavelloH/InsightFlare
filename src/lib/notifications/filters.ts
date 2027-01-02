/** Which notifications a way of being told takes. The inbox takes everything. */
export const NOTIFICATION_FILTER_TYPES = [
  "report",
  "milestone",
  "threshold",
  "change",
  "health",
  "insight",
] as const;

export const NOTIFICATION_FILTER_SEVERITIES = [
  "info",
  "success",
  "warning",
  "critical",
] as const;

/** Null means everything, including what is added later; empty means nothing. */
export interface NotificationFilters {
  types: string[] | null;
  severities: string[] | null;
}

/** A saved list; anything unreadable is nothing, never everything. */
export function readFilter(value: unknown): string[] | null {
  if (value === undefined || value === null) return null;
  return Array.isArray(value) && value.every((item) => typeof item === "string")
    ? [...new Set(value as string[])]
    : [];
}

/** A list as asked to be saved; undefined leaves the saved one alone. */
function filterForWrite(
  value: unknown,
  known: readonly string[],
  field: string,
): string[] | null | undefined {
  if (value === undefined || value === null) return value;
  if (!Array.isArray(value) || !value.every((item) => known.includes(item))) {
    throw new Error(`Invalid notification channel scope.${field}`);
  }
  return [...new Set(value as string[])];
}

export function filtersForWrite(
  raw: Record<string, unknown>,
): Partial<NotificationFilters> {
  const types = filterForWrite(raw.types, NOTIFICATION_FILTER_TYPES, "types");
  const severities = filterForWrite(
    raw.severities,
    NOTIFICATION_FILTER_SEVERITIES,
    "severities",
  );
  return {
    ...(types === undefined ? {} : { types }),
    ...(severities === undefined ? {} : { severities }),
  };
}

/** A test somebody asked for is not sorted out. */
export const takesType = (
  { types }: Pick<NotificationFilters, "types">,
  type: string,
) => type === "test" || types === null || types.includes(type);

export const passesFilters = (
  filters: NotificationFilters,
  type: string,
  severity: string,
) =>
  type === "test" ||
  (takesType(filters, type) &&
    (filters.severities === null || filters.severities.includes(severity)));
