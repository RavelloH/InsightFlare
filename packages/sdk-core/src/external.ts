/** Values that a site hands to its own data layer or events. They were meant
 * for other tools, so nobody checked them for this one: forwarding them needs a
 * harmless name and a harmless value, or a rule that asks for them. The browser
 * and the collector both run this, and the second time changes nothing. */
import { cleanText, looksPersonal } from "./privacy";

export type ExternalValue = string | number | boolean;

export type MappingField = { from: string; to: string } & (
  { type: "string" | "number" | "boolean" } | { type: "enum"; values: string[] }
);

export const EXTERNAL_MAX_FIELDS = 10;

const PERSONAL =
  /user|e ?mail|phone|mobile|address|account|customer|member|token|session|passw|secret|cookie|auth|card|iban|birth|postal|name\b|\b(?:u|g|s|c)?id\b|(?:order|client|visitor|transaction|product|item)id\b|\b(?:ip|ssn|dob|zip|tel|lat|lng|latitude|longitude|text|message|url|referrer|gclid|fbclid)\b/;

/** Settings for the tool that reads the data layer. */
const OTHERS =
  /^(?:event|send_to|event_(?:callback|timeout)|event(?:Callback|Timeout|Model))$/;

const isNumber = (value: unknown): value is number =>
  Number.isFinite(value) &&
  // Phone and account numbers.
  !(Number.isInteger(value) && Math.abs(value as number) >= 1e8);

/** The event a page announced, unless it belongs to the tag manager. */
export function cleanEventName(value: unknown): string | undefined {
  const name = typeof value == "string" ? value.trim() : "";
  return name &&
    name.length <= 100 &&
    !/^(?:[#@]|gtm\.)|\p{Cc}/u.test(name) &&
    !looksPersonal(name)
    ? name
    : undefined;
}

/** Without a rule: flags, numbers and short codes under a harmless name. */
export function cleanExternal(
  name: string,
  value: unknown,
): ExternalValue | undefined {
  if (
    !/^[a-z][\w.-]{0,63}$/i.test(name) ||
    PERSONAL.test(
      name
        .replace(/([a-z\d])([A-Z])/g, "$1 $2")
        .toLowerCase()
        .replace(/[^a-z\d]+/g, " "),
    )
  )
    return;
  if (typeof value == "boolean" || isNumber(value)) return value;
  if (
    typeof value == "string" &&
    /^[\w./-]{1,64}$/.test(value) &&
    !/^\d+(?:\.\d+){3}$/.test(value) &&
    !looksPersonal(value)
  )
    return value;
}

/** Calls `dropped` with the name of each field that is left out. */
export function cleanExternalFields(
  data: Readonly<Record<string, unknown>>,
  dropped?: (name: string) => void,
): Record<string, ExternalValue> {
  const fields: Record<string, ExternalValue> = {};
  let count = 0;
  for (const name of Object.keys(data)) {
    if (OTHERS.test(name)) continue;
    const value =
      count < EXTERNAL_MAX_FIELDS ? cleanExternal(name, data[name]) : undefined;
    if (value === undefined) dropped?.(name);
    else {
      fields[name] = value;
      count++;
    }
  }
  return fields;
}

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
