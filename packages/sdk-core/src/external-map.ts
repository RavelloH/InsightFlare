import { cleanText } from "./privacy-text";

export type ExternalValue = string | number | boolean;

export type MappingField = { from: string; to: string } & (
  { type: "string" | "number" | "boolean" } | { type: "enum"; values: string[] }
);

export const isNumber = (value: unknown): value is number =>
  Number.isFinite(value) &&
  // Phone and account numbers.
  !(Number.isInteger(value) && Math.abs(value as number) >= 1e8);

const at = (data: unknown, path: string) =>
  path
    .split(".")
    .reduce<unknown>(
      (value, key) =>
        value &&
        typeof value == "object" &&
        Object.prototype.hasOwnProperty.call(value, key)
          ? (value as Record<string, unknown>)[key]
          : undefined,
      data,
    );

function mapped(field: MappingField, value: unknown) {
  if (field.type == "enum")
    return field.values.includes(value as string)
      ? (value as string)
      : undefined;
  if (typeof value != field.type) return;
  return typeof value == "string"
    ? cleanText(value)
    : typeof value == "boolean" || isNumber(value)
      ? value
      : undefined;
}

/** With a rule: the fields it lists and nothing else. On `arrival` they already
 * have the names of the rule. */
export function mapFields(
  data: Readonly<Record<string, unknown>>,
  fields: readonly MappingField[],
  arrival?: boolean,
): Record<string, ExternalValue> {
  const result: Record<string, ExternalValue> = {};
  for (const field of fields) {
    const value = mapped(
      field,
      arrival ? data[field.to] : at(data, field.from),
    );
    if (value !== undefined) result[field.to] = value;
  }
  return result;
}
