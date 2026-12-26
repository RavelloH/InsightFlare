import type { ExternalValue } from "./external-map";
import { isNumber } from "./external-map";
import { looksPersonal } from "./privacy-personal";

export const EXTERNAL_MAX_FIELDS = 10;

const PERSONAL =
  /user|e ?mail|phone|mobile|address|account|customer|member|token|session|passw|secret|cookie|auth|card|iban|birth|postal|name\b|\b(?:u|g|s|c)?id\b|(?:order|client|visitor|transaction|product|item)id\b|\b(?:ip|ssn|dob|zip|tel|lat|lng|latitude|longitude|text|message|url|referrer|gclid|fbclid)\b/;

/** Settings for the tool that reads the data layer. */
const OTHERS =
  /^(?:event|send_to|event_(?:callback|timeout)|event(?:Callback|Timeout|Model))$/;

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
    const value = count < 10 ? cleanExternal(name, data[name]) : undefined;
    if (value === undefined) dropped?.(name);
    else {
      fields[name] = value;
      count++;
    }
  }
  return fields;
}
