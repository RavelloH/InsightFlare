/** What visitors do with forms. Never what they typed, picked or copied from
 * outside the page. */
import {
  duration,
  identifier,
  integer,
  matches,
  oneOf,
  string,
} from "./event-fields";
import type { SystemEventDefinition } from "./registry";
import { isSensitiveField } from "./sensitive-fields";

export const FORM_START = "#form_start";
export const FORM_SUBMIT = "#form_submit";
export const FORM_FIELD = "#form_field";
export const FILE_SELECT = "#file_select";

export const FORM_OUTCOMES = [
  /** The visitor sent the form; not that it arrived or was accepted. */
  "attempt",
  /** The browser did not send it because a field is missing or wrong. */
  "invalid",
  /** Started, but the page was left before sending it. */
  "abandon",
  "success",
  "failure",
] as const;

export const FORM_FAILURES = [
  "validation",
  "network",
  "server",
  "unknown",
] as const;

export type FormFailure = (typeof FORM_FAILURES)[number];

export const FORM_FIELD_TYPES = [
  "text",
  "textarea",
  "select",
  "checkbox",
  "radio",
  "number",
  "range",
  "date",
  "url",
  "color",
  "file",
] as const;

export const FILE_CATEGORIES = [
  "image",
  "video",
  "audio",
  "document",
  "archive",
  "other",
  "mixed",
] as const;

export const FILE_SIZES = [
  "under_100kb",
  "100kb_1mb",
  "1mb_10mb",
  "10mb_100mb",
  "over_100mb",
] as const;

/** Tells forms apart: the name, where it is sent, and its place on the page if
 * those are missing or not enough. */
const formFields = {
  form: "identifier",
  action: "url",
  index: "fact",
} as const;
const form = {
  form: identifier,
  action: string(500),
  index: integer(1, 1000),
};

const automatic = {
  kind: "observation",
  allowedSources: ["browser"],
  schemaVersion: 2,
  automatic: true,
} as const;

export const formDefinitions = [
  {
    ...automatic,
    name: FORM_START,
    id: -106,
    browserProducers: ["formInteraction"],
    fields: { ...formFields, hesitationMs: "fact" },
    validate: (p: Record<string, unknown>) =>
      matches(p, {}, { ...form, hesitationMs: duration }),
  },
  {
    ...automatic,
    name: FORM_SUBMIT,
    id: -107,
    browserProducers: ["formInteraction"],
    fields: {
      ...formFields,
      outcome: "fact",
      reason: "fact",
      durationMs: "fact",
      lastField: "identifier",
    },
    validate: (p: Record<string, unknown>) =>
      matches(
        p,
        { outcome: oneOf(FORM_OUTCOMES) },
        {
          ...form,
          reason: oneOf(FORM_FAILURES),
          durationMs: duration,
          lastField: identifier,
        },
      ) &&
      (p.reason === undefined || p.outcome === "failure") &&
      (p.lastField === undefined || p.outcome === "abandon"),
  },
  {
    ...automatic,
    name: FORM_FIELD,
    id: -124,
    browserProducers: ["formField"],
    fields: {
      ...formFields,
      field: "identifier",
      type: "fact",
      changed: "fact",
      focusMs: "fact",
      hesitationMs: "fact",
      refocusCount: "fact",
    },
    validate: (p: Record<string, unknown>) =>
      matches(
        p,
        {
          field: (value) =>
            identifier(value) && !isSensitiveField(value as string),
          type: oneOf(FORM_FIELD_TYPES),
          changed: oneOf([true, false]),
          focusMs: duration,
          refocusCount: integer(0, 1000),
        },
        { ...form, hesitationMs: duration },
      ),
  },
  {
    ...automatic,
    name: FILE_SELECT,
    id: -127,
    browserProducers: ["fileSelection"],
    fields: {
      ...formFields,
      field: "identifier",
      category: "fact",
      count: "fact",
      size: "fact",
    },
    validate: (p: Record<string, unknown>) =>
      matches(
        p,
        { category: oneOf(FILE_CATEGORIES), count: integer(1, 100_000) },
        { ...form, field: identifier, size: oneOf(FILE_SIZES) },
      ),
  },
] as const satisfies readonly SystemEventDefinition[];
