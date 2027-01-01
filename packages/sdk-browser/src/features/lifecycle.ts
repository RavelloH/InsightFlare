// Visibility, leave and back/forward-cache restore for the current visit.
import type { RuntimeConfig } from "@insightflare/sdk-config/runtime";
import {
  off,
  S,
  startVisit,
  type Visit,
  visitDuration,
  visitRecord,
} from "../kernel";
import { hideHooks } from "./hide";
import { listen } from "./listen";

declare const cfg: RuntimeConfig;

(() => {
  const F = "lifecycle";
  let hiddenAt = 0;
  const mark = (visit: Visit, at = 0) => {
    visit.hidden_ = at;
    visitRecord(visit, {
      kind: "visibility",
      state: at ? "hidden" : "visible",
    });
  };
  hideHooks.push((unload, timestamp) => {
    const visit = S.visit_;
    if (off(F)) return;
    if (!visit) {
      if (!unload) hiddenAt ||= Date.now();
    } else if (!visit.left_) {
      if (unload) {
        visit.left_ = true;
        // The collector snapshots the metrics when it applies leave.
        S.finishVitals_?.(timestamp, visit);
        visitRecord(visit, {
          kind: "leave",
          reason: "pagehide",
          durationMs: visitDuration(visit),
        });
      } else if (!visit.hidden_) mark(visit, Date.now());
    }
  });
  listen("visibilitychange", F, () => {
    if (!document.hidden) {
      hiddenAt = 0;
      const visit = S.visit_;
      if (visit?.hidden_ && !visit.left_)
        if (Date.now() - visit.hidden_ > cfg.window)
          startVisit(); // referrer: the expired Visit
        else mark(visit);
    }
  });
  listen("pageshow", F, (event) => {
    if ((event as PageTransitionEvent).persisted && S.visit_?.left_)
      startVisit("restore"); // referrer: the restored page
  });
  S.modes_.push(() => (hiddenAt = 0));
  const next = S.onVisit_;
  S.onVisit_ = (visit) => {
    if (document.hidden && !S.hiding_ && !visit.restored_ && !off(F))
      mark(visit, hiddenAt > visit.at_ ? hiddenAt : visit.at_);
    hiddenAt = 0;
    next?.(visit);
  };
})();
