import {
  COPY_TYPES,
  FIELD_TYPES,
  FORM_TRIGGERS,
  FORM_TYPES,
  safeObservationKey,
} from "@insightflare/sdk-core/form-copy-observations";

/** Runtime configuration injected by the script endpoint. */
export interface FormCopyRule {
  formKey?: string;
  valid?: boolean;
  key: string;
  type?: string;
  selector?: string;
}

export interface FormCopyConfig {
  rules: FormCopyRule[];
  startOn?: ("input" | "change" | "focus")[];
}

export const FORM_COPY_PLUGINS = [
  "formInteraction",
  "clipboard",
  "formField",
] as const;

export type FormCopyFeature = (typeof FORM_COPY_PLUGINS)[number];

/** Only simple, developer-owned IDs/classes may stand in for an explicit data marker. */
export function validFormCopyConfig(
  v: unknown,
  feature: FormCopyFeature,
): v is false | FormCopyConfig {
  if (v === false) return true;
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const config = v as Record<string, unknown>;
  if (
    Object.keys(config).some(
      (k) =>
        k !== "rules" && !(feature === "formInteraction" && k === "startOn"),
    )
  )
    return false;
  if (feature === "formField") {
    if (!Array.isArray(config.rules) || config.rules.length > 20) return false;
    const keys = new Set<string>();
    return config.rules.every((r) => {
      if (
        !r ||
        typeof r !== "object" ||
        Array.isArray(r) ||
        Object.keys(r).some(
          (k) => !["key", "type", "formKey", "valid"].includes(k),
        ) ||
        !safeObservationKey(r.key) ||
        !safeObservationKey(r.formKey) ||
        !FIELD_TYPES.some((t) => t === r.type) ||
        (r.valid !== undefined && typeof r.valid !== "boolean") ||
        keys.has(r.key)
      )
        return false;
      keys.add(r.key);
      return true;
    });
  }
  if (!Array.isArray(config.rules) || config.rules.length > 32) return false;
  if (
    config.startOn !== undefined &&
    (!Array.isArray(config.startOn) ||
      !config.startOn.length ||
      config.startOn.length > 3 ||
      !config.startOn.every((k) => FORM_TRIGGERS.some((t) => t === k)) ||
      new Set(config.startOn).size !== config.startOn.length)
  )
    return false;
  const keys = new Set<string>(),
    selectors = new Set<string>();
  return config.rules.every((r) => {
    if (
      !r ||
      typeof r !== "object" ||
      Array.isArray(r) ||
      Object.keys(r).some((k) => !["key", "type", "selector"].includes(k)) ||
      !safeObservationKey(r.key) ||
      keys.has(r.key)
    )
      return false;
    keys.add(r.key);
    if (
      r.type !== undefined &&
      !(feature === "clipboard" ? COPY_TYPES : FORM_TYPES).some(
        (t) => t === r.type,
      )
    )
      return false;
    if (r.selector !== undefined) {
      if (
        typeof r.selector !== "string" ||
        !/^[.#][a-zA-Z][a-zA-Z0-9_-]{0,63}$/u.test(r.selector) ||
        selectors.has(r.selector)
      )
        return false;
      selectors.add(r.selector);
    }
    return true;
  });
}

export function allowsFormCopyEvent(
  features: {
    formInteraction?: false | FormCopyConfig;
    clipboard?: false | FormCopyConfig;
    formField?: false | FormCopyConfig;
  },
  name: string,
  data: unknown,
): boolean {
  if (name === "#form_field") {
    const c = features.formField,
      p = data as Record<string, unknown>;
    return (
      !!c &&
      !!p &&
      c.rules.some(
        (r) =>
          r.key === p.fieldKey &&
          r.formKey === p.formKey &&
          r.type === p.fieldType &&
          (p.valid === undefined || r.valid === true),
      )
    );
  }
  const f = name === "#copy" ? "clipboard" : "formInteraction";
  const cfg = features[f];
  if (!cfg || !data || typeof data !== "object") return false;
  const p = data as Record<string, unknown>;
  const r = cfg.rules.find(
    (rule) => rule.key === p[f === "clipboard" ? "elementKey" : "formKey"],
  );
  return (
    !!r &&
    r.type === p[f === "clipboard" ? "contentType" : "formType"] &&
    (name !== "#form_start" ||
      (cfg.startOn || ["input", "change"]).some((t) => t === p.trigger))
  );
}
