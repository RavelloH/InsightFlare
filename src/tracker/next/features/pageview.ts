// Automatic initial pageview, once per collection lifetime.
import { allowed, off, S, startVisit, syncMode } from "../kernel";

S.auto_ = true;
const ok = () => allowed() && !off("pageview") && !S.hadVisit_;
const start = () => {
  syncMode();
  if (!ok()) return;
  const epoch = S.epoch_;
  const at = Date.now();
  const href = location.href;
  const go = () => {
    // No Visit exists yet: the referrer defaults to document.referrer. A
    // route taken meanwhile is still pending in SPA (300 ms > 200 ms wait).
    if (epoch == S.epoch_ && ok()) startVisit("initial", undefined, at, href);
  };
  if (S.ready_)
    S.ready_.then(() => {
      syncMode();
      go();
    });
  else go();
};
S.modes_.push(() => {
  if (!ok()) return;
  if (document.readyState == "loading")
    document.addEventListener("DOMContentLoaded", start);
  else start();
});
