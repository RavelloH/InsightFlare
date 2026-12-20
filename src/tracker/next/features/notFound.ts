import { api, capture, live, off, S, settle } from "../kernel";
import type { RuntimeConfig } from "../config";

declare const cfg: RuntimeConfig;

let sent: string | undefined;

const permitted = () =>
  S.mode_ === "active" &&
  !off("notFound") &&
  !/^(1|yes)$/i.test(String(navigator.doNotTrack).trim()) &&
  (navigator as Navigator & { globalPrivacyControl?: boolean })
    .globalPrivacyControl !== true;

function emit(detection?: "router"): boolean {
  settle();
  if (!permitted()) return false;
  const epoch = S.epoch_;
  const visit = S.visit_;
  const current = location.pathname;
  // Until a shared privacy allowlist is supported, only reviewed exact site
  // routes may leave the browser. Do not guess the pre-redirect request.
  if (!cfg.notFound?.includes(current)) return false;
  const view = visit?.id_ ?? epoch + ":" + current;
  if (view === sent || (visit && new URL(visit.href_).pathname !== current))
    return false;
  const source =
    detection ??
    (document.querySelector("[data-insightflare-not-found]")
      ? "marker"
      : "configured_path");
  if (
    capture(
      {
        kind: "event",
        name: "#404",
        identity: visit
          ? { kind: "visit", visitId: visit.id_ }
          : { kind: "standalone" },
        properties: { status: 404, detection: source },
      },
      visit,
      Date.now(),
      {
        context: { hostname: location.hostname, pathname: current },
        permitted: () => live(epoch) && permitted(),
      },
    )
  ) {
    sent = view;
    return true;
  }
  return false;
}
api.reportNotFound = () => emit("router");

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
    sent = undefined;
    return;
  }
  if (!S.auto_ || off("pageview")) {
    const epoch = S.epoch_;
    queueMicrotask(() => {
      if (live(epoch)) emit();
    });
  }
});
