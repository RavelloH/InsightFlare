// Optional explicit local adapter. No CMP discovery, storage, events or network.
import type { RuntimeConfig } from "@insightflare/sdk-config/runtime";
import { api, S, syncMode } from "../kernel";
declare const cfg: RuntimeConfig;
let state: "unknown" | "granted" | "denied" = "unknown";
let since = Date.now();
let generation = 0;
let reading = false;
// Install before boot runs the first mode hook. Unknown is never Deferred pending.
S.mode_ = "disabled";
// Checks Do Not Track itself, so it can replace the dnt fragment's policy.
S.modePolicy_ = (mode) => {
  if (state !== "granted" || mode === "disabled" || reading) return "disabled";
  const signal = generation;
  reading = true;
  try {
    if (
      !(navigator as Navigator & { globalPrivacyControl?: boolean })
        .globalPrivacyControl &&
      !/^(1|yes)$/i.test(String(navigator.doNotTrack).trim()) &&
      signal === generation
    )
      return mode;
  } catch {
    /* Unreadable privacy signal: stay disabled. */
  } finally {
    reading = false;
  }
  return "disabled";
};
api.setAnalyticsConsent = (category, value) => {
  if (!cfg.cmp || category !== cfg.cmp.category) return;
  const signal = ++generation;
  // Observe page-owned options under the stricter of the old/new permissions.
  if (value !== "granted") {
    if (state !== "unknown") since = Date.now();
    state = value === "denied" ? "denied" : "unknown";
    if (value === "denied")
      try {
        // Kept from an earlier page: this one never loaded it, so the visitor
        // fragment has nothing to forget. Same key as there.
        localStorage.removeItem("__insightflare_visitor_" + cfg.site + "__");
      } catch {
        // Storage unavailable.
      }
    syncMode();
  }
  syncMode();
  if (signal === generation && value === "granted") {
    state = value;
    syncMode();
  }
};
api.getAnalyticsConsent = () => ({
  state,
  timedOut:
    state === "unknown" &&
    Date.now() - since >= (cfg.cmp?.timeoutMs ?? Infinity),
});
