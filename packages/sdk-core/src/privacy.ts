/**
 * How each field of an automatically captured event is cleaned. The browser
 * runs this before sending and the collector runs it again, so a value has to
 * come out unchanged the second time.
 *
 * Detection cannot recognize everything personal, such as a name. The class of
 * a field limits where its value may come from; detection is the second line.
 */
import { cleanIdentifier, IDENTIFIER_MAX_LENGTH } from "./privacy-identifier";
import { excludesPath } from "./privacy-path";
import { looksPersonal } from "./privacy-personal";
import { cleanQuery, normalizeQuery, QUERY_MAX_LENGTH } from "./privacy-query";
import { cleanText, PAGE_TEXT_MAX_LENGTH } from "./privacy-text";
import { cleanUrl, REDACTED_SEGMENT } from "./privacy-url";

/** Every field of an observation event declares exactly one of these. */
export type FieldPrivacy =
  /** Fixed choices, flags, counts and durations: checked by the event schema. */
  | "fact"
  /** A name the developer wrote in the page, never text visitors can read. */
  | "identifier"
  /** An address, a host name or a path. */
  | "url"
  /** Text the site shows. */
  | "pageText"
  /** Text the visitor typed: search terms only. */
  | "userInput";

export {
  cleanIdentifier,
  cleanQuery,
  cleanText,
  cleanUrl,
  excludesPath,
  IDENTIFIER_MAX_LENGTH,
  looksPersonal,
  normalizeQuery,
  PAGE_TEXT_MAX_LENGTH,
  QUERY_MAX_LENGTH,
  REDACTED_SEGMENT,
};

/** The value that may be stored, or undefined to leave the field out. */
export function cleanField(privacy: FieldPrivacy, value: unknown): unknown {
  if (privacy === "fact") return value;
  if (typeof value !== "string") return;
  if (privacy === "identifier") return cleanIdentifier(value);
  if (privacy === "url") return cleanUrl(value);
  return privacy === "userInput" ? cleanQuery(value) : cleanText(value);
}
