import { api, capture, live, off, S, settle } from "../kernel";
import type { RuntimeConfig } from "@insightflare/sdk-config/runtime";
import "./observation";

declare const cfg: RuntimeConfig;

let view: string | undefined;
let explicitView: string | undefined;
let reported = false;
let documentView = true;

function updateView() {
  const entry = (
    window as Window & {
      navigation?: { currentEntry?: { key: string } };
    }
  ).navigation?.currentEntry?.key;
  const key = (entry ?? "") + "\n" + location.href;
  if (key === view) return;
  if (view !== undefined) documentView = false;
  view = key;
  explicitView = undefined;
  reported = false;
}

function documentReturned404() {
  if (!documentView) return false;
  const navigation = performance.getEntriesByType?.("navigation")[0] as
    (PerformanceEntry & { responseStatus?: number }) | undefined;
  return (
    navigation?.responseStatus === 404 &&
    navigation.name.split("#", 1)[0] === location.href.split("#", 1)[0]
  );
}

const permitted = () =>
  S.mode_ === "active" &&
  !off("notFound") &&
  !/^(1|yes)$/i.test(String(navigator.doNotTrack).trim()) &&
  (navigator as Navigator & { globalPrivacyControl?: boolean })
    .globalPrivacyControl !== true;

function emit(detection?: "router", viewKey?: string): boolean {
  settle();
  if (!permitted()) return false;
  const epoch = S.epoch_;
  const visit = S.visit_;
  const current = location.pathname;
  updateView();
  if (viewKey !== undefined && viewKey !== explicitView) {
    // The first app key adopts the current view rather than duplicating a marker.
    if (explicitView !== undefined) reported = documentView = false;
    explicitView = viewKey;
  }
  if (reported) return false;
  const exact = cfg.notFound?.includes(current);
  const pathname = exact ? current : cfg.pathless404;
  if (!pathname) return false;
  const marker = [
    ...document.querySelectorAll("[data-insightflare-not-found]"),
  ].some((element) => {
    const value = element.getAttribute("data-insightflare-not-found");
    return value === current || (documentView && value === "");
  });
  const source = documentReturned404()
    ? "http_status"
    : (detection ??
      (marker ? "marker" : exact ? "configured_path" : undefined));
  if (!source) return false;
  const parent = exact && visit?.href_ === location.href ? visit : null;
  if (
    capture(
      {
        kind: "event",
        name: "#404",
        identity: parent
          ? { kind: "visit", visitId: parent.id_ }
          : { kind: "standalone" },
        properties: { status: 404, detection: source },
      },
      parent,
      Date.now(),
      {
        context: { hostname: location.hostname, pathname },
        permitted: () => live(epoch) && permitted(),
      },
    )
  ) {
    reported = true;
    return true;
  }
  return false;
}
api.reportNotFound = (viewKey) => emit("router", viewKey);

// Defer until current route rendering hooks have run; the privacy epoch and
// pending view must still match before any page data is accessed.
const previousVisit = S.onVisit_;
S.onVisit_ = (visit) => {
  previousVisit?.(visit);
  const epoch = S.epoch_;
  queueMicrotask(() => {
    if (live(epoch) && S.visit_ === visit) emit();
  });
};

S.modes_.push((mode) => {
  if (mode !== "active") {
    reported = false;
    view = explicitView = undefined;
    documentView = false;
    return;
  }
  if (!S.auto_ || off("pageview")) {
    const epoch = S.epoch_;
    const observe = () => {
      if (live(epoch)) emit();
    };
    if (document.readyState === "loading")
      document.addEventListener("DOMContentLoaded", observe, { once: true });
    else queueMicrotask(observe);
  }
});
