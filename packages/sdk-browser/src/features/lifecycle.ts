// Visibility, leave and back/forward-cache restore for the current visit.
import type { RuntimeConfig } from "@insightflare/sdk-config/runtime";
import { off, S, startVisit, visitDuration, visitRecord } from "../kernel";
import { hideHooks } from "./hide";
import { listen } from "./listen";

declare const cfg: RuntimeConfig;

hideHooks.push((unload, timestamp) => {
  const visit = S.visit_;
  if (!visit || visit.left_ || off("lifecycle")) return;
  if (unload) {
    visit.left_ = true;
    // The collector snapshots the metrics when it applies leave.
    S.finishVitals_?.(timestamp, visit);
    visitRecord(visit, {
      kind: "leave",
      reason: "pagehide",
      durationMs: visitDuration(visit),
    });
  } else if (!visit.hidden_) {
    visit.hidden_ = Date.now();
    visitRecord(visit, { kind: "visibility", state: "hidden" });
  }
});
listen("visibilitychange", "lifecycle", () => {
  const visit = S.visit_;
  if (document.hidden || !visit?.hidden_ || visit.left_) return;
  if (Date.now() - visit.hidden_ > cfg.window) {
    startVisit(); // referrer: the expired Visit
  } else {
    visit.hidden_ = 0;
    visitRecord(visit, { kind: "visibility", state: "visible" });
  }
});
listen("pageshow", "lifecycle", (event) => {
  if ((event as PageTransitionEvent).persisted && S.visit_?.left_)
    startVisit("restore"); // referrer: the restored page
});
