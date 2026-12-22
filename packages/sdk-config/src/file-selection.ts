import { fileSelectionProperties } from "@insightflare/sdk-core/file-selection";
import { safeObservationKey } from "@insightflare/sdk-core/form-copy-observations";

export interface FileSelectionConfig {
  rules: {
    key: string;
    formKey?: string;
    drop?: boolean;
    sizeBucket?: boolean;
  }[];
}

export function isFileSelectionSetting(
  v: unknown,
): v is false | FileSelectionConfig {
  if (v === false) return true;
  if (
    !v ||
    typeof v !== "object" ||
    Array.isArray(v) ||
    !Object.prototype.hasOwnProperty.call(v, "rules") ||
    Object.keys(v).length !== 1
  )
    return false;
  const rules = (v as Record<string, unknown>).rules;
  if (!Array.isArray(rules) || rules.length > 32) return false;
  const keys = new Set<string>();
  return rules.every((r: unknown) => {
    if (!r || typeof r !== "object" || Array.isArray(r)) return false;
    const p = r as Record<string, unknown>;
    if (
      !Object.keys(p).every((k) =>
        ["key", "formKey", "drop", "sizeBucket"].includes(k),
      ) ||
      !safeObservationKey(p.key) ||
      keys.has(p.key) ||
      (p.formKey !== undefined && !safeObservationKey(p.formKey)) ||
      (p.drop !== undefined && typeof p.drop !== "boolean") ||
      (p.sizeBucket !== undefined && typeof p.sizeBucket !== "boolean")
    )
      return false;
    keys.add(p.key);
    return true;
  });
}

export function acceptsFileSelection(
  config: false | FileSelectionConfig | undefined,
  data: unknown,
): boolean {
  if (!config || !data || typeof data !== "object" || Array.isArray(data))
    return false;
  const p = data as Record<string, unknown>;
  if (!fileSelectionProperties(p)) return false;
  const r = config.rules.find((x) => x.key === p.inputKey);
  return (
    !!r &&
    r.formKey === p.formKey &&
    (p.sizeBucket === undefined || r.sizeBucket === true)
  );
}
