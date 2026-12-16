/** Project only a previously authorized and audience-filtered response.
 * Pagination is retained even when the caller selects no result fields. */
export function projectQueryResult(
  data: unknown,
  fields: readonly string[] | undefined,
) {
  if (fields === undefined) return data;
  if (!data || typeof data !== "object" || Array.isArray(data))
    throw Error("invalid_input");
  const record = data as Record<string, unknown>;
  if (fields.some((field) => !Object.hasOwn(record, field)))
    throw Error("invalid_input");
  const projected = Object.fromEntries(
    fields.map((field) => [field, record[field]]),
  );
  if (Object.hasOwn(record, "pagination"))
    projected.pagination = record.pagination;
  const nested = record.data;
  if (
    !fields.includes("data") &&
    nested &&
    typeof nested === "object" &&
    !Array.isArray(nested) &&
    Object.hasOwn(nested, "pagination")
  )
    projected.data = {
      pagination: (nested as Record<string, unknown>).pagination,
    };
  return projected;
}
