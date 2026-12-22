// Deferred reporting: while consent is pending, records wait in a bounded
// memory buffer. Granting releases the still-fresh ones; disabling discards
// them. Pending records never reach delivery before grant.
import type { RuntimeConfig } from "@insightflare/sdk-config/runtime";
import { type CaptureRecord, S } from "../kernel";

declare const cfg: RuntimeConfig;

let held: CaptureRecord[] = [];
S.defer_ = (record) => {
  if (held.push(record) > cfg.deferred!.max) held.shift();
};
S.modes_.push((mode) => {
  if (mode == "pending") return;
  const released = held;
  held = [];
  // The collector accepts records up to 24 h old; keep a safety margin.
  const oldest = Date.now() - Math.min(cfg.deferred!.ttl, 828e5);
  for (const record of released)
    if (S.mode_ == "active" && record.occurredAt > oldest) S.deliver_(record);
});
