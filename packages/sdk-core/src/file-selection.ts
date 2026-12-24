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

export function fileSelectionProperties(p: Record<string, unknown>): boolean {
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

export const FILE_SELECTION_EVENT: SystemEventDefinition = {
  name: FILE_SELECTION_NAME,
  browserProducers: ["fileSelection"],
  id: FILE_SELECTION_ID,
  kind: "observation",
  allowedSources: ["browser"],
  schemaVersion: 1,
  fields: {
    inputKey: "identifier",
    formKey: "identifier",
    count: "fact",
    countCapped: "fact",
    category: "fact",
    sizeBucket: "fact",
  },
  validate: fileSelectionProperties,
};
