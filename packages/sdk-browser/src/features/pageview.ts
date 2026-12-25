// Automatic initial pageview, once per collection lifetime.
import { allowed, off, S, settle, startVisit, syncMode } from "../kernel";
import { hideHooks } from "./hide";

S.auto_ = true;
const ok = () => allowed() && !off("pageview") && !S.hadVisit_;
let pending: [epoch: number, at: number, href: string] | undefined;
let armed: number | undefined;
const flush = (forEpoch?: number) => {
  const next = pending;
  if (!next || (forEpoch !== undefined && next[0] != forEpoch)) return;
  pending = undefined;
  syncMode();
  if (next[0] == S.epoch_ && ok())
    startVisit("initial", undefined, next[1], next[2]);
};
const start = () => {
  syncMode();
  if (!ok()) return;
  const epoch = S.epoch_;
  if (!pending || pending[0] != epoch)
    pending = [epoch, Date.now(), location.href];
  // No Visit exists yet: the referrer defaults to document.referrer. A
  // route taken meanwhile is still pending in SPA (300 ms > 200 ms wait).
  if (S.ready_) {
    if (armed == epoch) return;
    armed = epoch;
    S.ready_.then(() => flush(epoch));
  } else flush(epoch);
};
hideHooks.push((unload) => {
  if (unload) {
    flush();
    settle();
  }
});
S.modes_.push(() => {
  if (!ok()) {
    pending = armed = undefined;
    return;
  }
  const epoch = S.epoch_;
  if (document.readyState == "loading") {
    if (!pending || pending[0] != epoch) {
      pending = [epoch, Date.now(), location.href];
      document.addEventListener("DOMContentLoaded", start, { once: true });
    }
  } else start();
});
