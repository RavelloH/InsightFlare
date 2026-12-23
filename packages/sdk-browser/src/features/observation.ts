import { type CaptureRecord, S } from "../kernel";

// The wire record stays immutable. Hooks, JSON, and diagnostics never get
// a callback, and neutral delivery profiles omit the entire gate fragment.
const permissions = new WeakMap<CaptureRecord, (() => boolean) | null>();

S.observation_ = {
  remember_: (record, permit) => permissions.set(record, permit),
  // Suppress the HTTP Referer as well as projecting the JSON body. A
  // same-origin request could otherwise disclose a withheld URL and query.
  referrer_: (records) =>
    records.some((record) => permissions.has(record))
      ? "no-referrer"
      : undefined,
  filter_: (records) =>
    records.filter((record) => {
      const permit = permissions.get(record);
      if (permit === undefined) return true;
      try {
        if (permit?.()) return true;
      } catch {
        // A live privacy signal that cannot be read fails closed.
      }
      // Observed revocation is final for this record, including after a
      // later re-enable, retry or page-hide.
      permissions.set(record, null);
      return false;
    }),
};
