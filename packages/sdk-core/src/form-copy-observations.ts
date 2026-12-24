/** Low-cardinality explicitly approved public labels; never form or clipboard contents. */
export const FORM_TYPES = [
  "login",
  "signup",
  "contact",
  "checkout",
  "search",
  "other",
] as const;
export const COPY_TYPES = ["code", "link", "text", "other"] as const;
export const FORM_TRIGGERS = ["input", "change", "focus"] as const;
type Properties = Record<string, unknown>;
const has = (p: Properties, k: string) =>
  Object.prototype.hasOwnProperty.call(p, k);
const only = (p: Properties, keys: string[]) =>
  Object.keys(p).every((k) => keys.includes(k));
const one = (v: unknown, choices: readonly string[]) =>
  typeof v === "string" && choices.includes(v);
export const safeObservationKey = (v: unknown): v is string =>
  typeof v === "string" &&
  /^[a-z][a-z0-9_-]{0,63}$/u.test(v) &&
  !["constructor", "prototype"].includes(v);
const validForm = (p: Properties) =>
  safeObservationKey(p.formKey) &&
  (!has(p, "formType") || one(p.formType, FORM_TYPES));

export const FIELD_TYPES = [
  "text",
  "select",
  "checkbox",
  "radio",
  "textarea",
  "other",
] as const;
export const FORM_COPY_EVENTS = [
  {
    name: "#form_field",
    browserProducers: ["formField"],
    id: -124,
    kind: "observation",
    allowedSources: ["browser"],
    schemaVersion: 1,
    fields: {
      formKey: "identifier",
      fieldKey: "identifier",
      fieldType: "fact",
      interactionCount: "fact",
      changed: "fact",
      valid: "fact",
      focusDurationMs: "fact",
    },
    validate: (p: Properties) =>
      only(p, [
        "formKey",
        "fieldKey",
        "fieldType",
        "interactionCount",
        "changed",
        "valid",
        "focusDurationMs",
      ]) &&
      safeObservationKey(p.formKey) &&
      safeObservationKey(p.fieldKey) &&
      one(p.fieldType, FIELD_TYPES) &&
      typeof p.changed === "boolean" &&
      (!has(p, "valid") || typeof p.valid === "boolean") &&
      typeof p.interactionCount === "number" &&
      Number.isSafeInteger(p.interactionCount) &&
      p.interactionCount > 0 &&
      p.interactionCount <= 1000 &&
      (!has(p, "focusDurationMs") ||
        (typeof p.focusDurationMs === "number" &&
          Number.isSafeInteger(p.focusDurationMs) &&
          p.focusDurationMs >= 0 &&
          p.focusDurationMs <= 86400000)),
  },
  {
    name: "#form_start",
    browserProducers: ["formInteraction"],
    id: -106,
    kind: "observation",
    allowedSources: ["browser"],
    schemaVersion: 1,
    fields: {
      formKey: "identifier",
      formType: "fact",
      trigger: "fact",
    },
    validate: (p: Properties) =>
      only(p, ["formKey", "formType", "trigger"]) &&
      validForm(p) &&
      one(p.trigger, FORM_TRIGGERS),
  },
  {
    name: "#form_submit",
    browserProducers: ["formInteraction"],
    id: -107,
    kind: "observation",
    allowedSources: ["browser"],
    schemaVersion: 1,
    fields: {
      formKey: "identifier",
      formType: "fact",
      outcome: "fact",
      method: "fact",
      reason: "fact",
      durationMs: "fact",
    },
    validate: (p: Properties) =>
      only(p, [
        "formKey",
        "formType",
        "outcome",
        "method",
        "reason",
        "durationMs",
      ]) &&
      validForm(p) &&
      (p.method === "native"
        ? p.outcome === "attempt"
        : p.method === "app" &&
          one(p.outcome, ["attempt", "failure", "success"])) &&
      (!has(p, "durationMs") ||
        (typeof p.durationMs === "number" &&
          Number.isSafeInteger(p.durationMs) &&
          p.durationMs >= 0 &&
          p.durationMs <= 86400000)) &&
      (!has(p, "reason") ||
        (p.outcome === "failure" &&
          one(p.reason, ["validation", "network", "server", "unknown"]))),
  },
  {
    name: "#copy",
    browserProducers: ["clipboard"],
    id: -108,
    kind: "observation",
    allowedSources: ["browser"],
    schemaVersion: 1,
    fields: {
      elementKey: "identifier",
      contentType: "fact",
      method: "fact",
      outcome: "fact",
    },
    validate: (p: Properties) =>
      only(p, ["elementKey", "contentType", "method", "outcome"]) &&
      (!has(p, "elementKey") || safeObservationKey(p.elementKey)) &&
      (!has(p, "contentType") || one(p.contentType, COPY_TYPES)) &&
      one(p.method, ["native", "app"]) &&
      (!has(p, "outcome") ||
        p.outcome === "intent" ||
        (p.method === "app" && p.outcome === "confirmed")),
  },
] as const;
