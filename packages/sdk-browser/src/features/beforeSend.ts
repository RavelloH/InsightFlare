// Delivered only while the site allows pages to change or drop their records.
import {
  applyHookEdits,
  type HookRecord,
} from "@insightflare/sdk-core/hook-record";
import { type CaptureRecord, clone, S } from "../kernel";

// The hook edits a copy; only permitted edits are taken back.
S.edit_ = (record, hook) => {
  const result = hook(clone(record) as HookRecord);
  const edited =
    result && applyHookEdits(record, clone(result) as CaptureRecord);
  if (!edited) throw 0;
  return edited;
};
