import type { RuntimeConfig } from "@insightflare/sdk-config/runtime";
import type { NotFoundDetection } from "@insightflare/sdk-core/page-events";
import { excludesPath } from "@insightflare/sdk-core/privacy-path";
import { cleanUrl } from "@insightflare/sdk-core/privacy-url";
import { allowed, api, off, S, settle, syncMode, type Visit } from "../kernel";
import { hideHooks } from "./hide";
import { record, viewOf } from "./record";

declare const cfg: RuntimeConfig;
const FEATURE = "notFound";
let reported: string | undefined;
let mark: Element | null = null;
let timers: Array<ReturnType<typeof setTimeout>> = [];

/** Not every browser says so. */
function sentAsNotFound(href: string) {
  const page = performance.getEntriesByType?.("navigation")[0] as
    (PerformanceEntry & { responseStatus?: number }) | undefined;
  return (
    page?.responseStatus == 404 && page.name.split("#")[0] == href.split("#")[0]
  );
}

function send(
  detection: NotFoundDetection,
  visit?: Visit | null,
  requestedPath?: string,
) {
  const view = viewOf(visit);
  if (
    reported == view ||
    !record(FEATURE, "#404", { detection, requestedPath }, visit)
  )
    return false;
  reported = view;
  return true;
}

function check(visit?: Visit | null) {
  syncMode();
  if (!allowed() || off(FEATURE) || (visit && visit != S.visit_)) return;
  const href = visit?.href_ ?? location.href;
  // An app can still show the message of the previous page for a moment.
  const last = mark;
  mark = document.querySelector("[data-insightflare-not-found]");
  if (sentAsNotFound(href)) send("http_status", visit);
  else if (excludesPath(cfg.notFound!.paths, new URL(href).pathname))
    send("configured_path", visit);
  else if (mark && mark != last) send("marker", visit);
}

/** The message can take a while if the page's own code shows it. */
function watch(visit?: Visit | null) {
  timers.forEach(clearTimeout);
  timers = [0, 1000, 4000].map((wait) => setTimeout(check, wait, visit));
}

const nextVisit = S.onVisit_;
S.onVisit_ = (visit) => {
  nextVisit?.(visit);
  watch(visit);
};
hideHooks.push(() => check(S.visit_));
S.modes_.push(() => {
  if (allowed() && !S.visit_ && (!S.auto_ || off("pageview"))) watch();
});

api.reportNotFound = (path) => {
  settle();
  return send(
    "app",
    S.visit_,
    typeof path == "string" ? cleanUrl(path) : undefined,
  );
};
