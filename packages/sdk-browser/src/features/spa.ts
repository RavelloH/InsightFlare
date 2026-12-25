// History / hash routes become visits after the v6 300 ms settle delay, or
// earlier when the next record needs them.
import { allowed, cleanUrl, off, S, startVisit, syncMode } from "../kernel";

/** Routes differ only in the URL parts the site collects. */
const route = (href: string) => cleanUrl(new URL(href)); // absolute hrefs
let next: [href: string, at: number] | undefined;
let timer: ReturnType<typeof setTimeout>;
let wrapped: unknown;
/** With automatic pageviews, the first Visit is theirs to open. */
const changed = (href: string) =>
  (S.hadVisit_ || !S.auto_ || off("pageview")) &&
  allowed() &&
  !off("spa") &&
  (!S.visit_ || route(href) != route(S.visit_.href_));
// Both entry points observe live options first; a consent change drops the
// pending route (mode hook below).
const commit = (defer?: boolean) => {
  syncMode();
  if (next && !S.hadVisit_ && S.auto_ && !off("pageview") && allowed()) return;
  clearTimeout(timer);
  const pending = next;
  if (!pending) return;
  if (defer && !S.hiding_) {
    const wait = 300 - (Date.now() - pending[1]);
    if (wait > 0) {
      timer = setTimeout(commit, wait);
      return;
    }
  }
  next = undefined;
  if (changed(pending[0]))
    startVisit("route", undefined, pending[1], pending[0]);
  S.route_?.(pending[0]);
};
// The settled route is compared with the Visit at commit: A -> B -> A opens
// nothing.
const schedule = () => {
  syncMode();
  clearTimeout(timer);
  if (!allowed()) return;
  next = [location.href, Date.now()];
  timer = setTimeout(commit, 300);
};
S.pre_ = commit;
const onVisit = S.onVisit_;
S.onVisit_ = (visit) => {
  onVisit?.(visit);
  commit(true);
};
// Wrap once, the first time collection is allowed; inert while it is not.
// A route pending across any consent change is dropped.
S.modes_.push(() => {
  clearTimeout(timer);
  next = undefined;
  if (wrapped || !allowed()) return;
  for (const method of ["pushState", "replaceState"] as const) {
    const original = history[method];
    history[method] = wrapped = function (this: History, ...args) {
      const result = original.apply(this, args);
      schedule();
      return result;
    } as History[typeof method];
  }
  addEventListener("popstate", schedule);
  addEventListener("hashchange", schedule);
});
