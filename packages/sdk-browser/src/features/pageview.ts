// Automatic initial pageview, once per collection lifetime.
import { allowed, off, S, startVisit, syncMode } from "../kernel";
import { hideHooks } from "./hide";

S.auto_ = true;
const ok = () => allowed() && !off("pageview") && !S.hadVisit_;
let pending: [epoch: number, at: number, href: string] | undefined;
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
  const at = Date.now();
  const href = location.href;
  // No Visit exists yet: the referrer defaults to document.referrer. A
  // route taken meanwhile is still pending in SPA (300 ms > 200 ms wait).
  if (S.ready_) {
    if (pending && pending[0] == epoch) return;
    pending = [epoch, at, href];
    S.ready_.then(() => flush(epoch));
  } else startVisit("initial", undefined, at, href);
};
hideHooks.push((unload) => {
  if (unload) flush();
});
S.modes_.push(() => {
  if (!ok()) {
    pending = undefined;
    return;
  }
  if (document.readyState == "loading")
    document.addEventListener("DOMContentLoaded", start);
  else start();
});
