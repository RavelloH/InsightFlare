import type { FileSelectionConfig } from "@/tracker/next/config";

import { safeObservationKey } from "./form-copy-observations";
import type { SystemEventDefinition } from "./registry";

export const FILE_SELECTION_NAME = "#file_select";
export const FILE_SELECTION_ID = -127;
const categories = [
  "image",
  "video",
  "audio",
  "document",
  "archive",
  "mixed",
  "other",
  "unknown",
] as const;
const buckets = [
  "under_100kb",
  "100kb_1mb",
  "1mb_10mb",
  "10mb_100mb",
  "over_100mb",
] as const;
const one = (value: unknown, list: readonly string[]) =>
  typeof value === "string" && list.includes(value);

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

function validate(p: Record<string, unknown>): boolean {
  return (
    Object.keys(p).every((k) =>
      [
        "inputKey",
        "formKey",
        "count",
        "countCapped",
        "category",
        "sizeBucket",
      ].includes(k),
    ) &&
    (p.inputKey === undefined || safeObservationKey(p.inputKey)) &&
    (p.formKey === undefined || safeObservationKey(p.formKey)) &&
    typeof p.count === "number" &&
    Number.isSafeInteger(p.count) &&
    p.count >= 1 &&
    p.count <= 100 &&
    (p.countCapped === undefined ||
      (p.count === 100 && p.countCapped === true)) &&
    one(p.category, categories) &&
    (p.sizeBucket === undefined ||
      (p.countCapped !== true && one(p.sizeBucket, buckets)))
  );
}
export function acceptsFileSelection(
  config: false | FileSelectionConfig | undefined,
  data: unknown,
): boolean {
  if (!config || !data || typeof data !== "object" || Array.isArray(data))
    return false;
  const p = data as Record<string, unknown>;
  if (!validate(p)) return false;
  const r = config.rules.find((x) => x.key === p.inputKey);
  return (
    !!r &&
    r.formKey === p.formKey &&
    (p.sizeBucket === undefined || r.sizeBucket === true)
  );
}
export const FILE_SELECTION_EVENT: SystemEventDefinition = {
  name: FILE_SELECTION_NAME,
  browserProducers: ["fileSelection"],
  id: FILE_SELECTION_ID,
  kind: "observation",
  allowedSources: ["browser"],
  schemaVersion: 1,
  validate,
};
