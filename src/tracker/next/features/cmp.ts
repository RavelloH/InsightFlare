// Optional explicit local adapter. No CMP discovery, storage, events or network.
import type { RuntimeConfig } from "../config";
import { api, refreshMode, S, syncMode } from "../kernel";
declare const cfg: RuntimeConfig;
let state: "unknown" | "granted" | "denied" = "unknown";
let since = Date.now();
let generation = 0;
let reading = false;
// Install before boot runs the first mode hook. Unknown is never Deferred pending.
S.mode_ = "disabled";
const dnt = S.modePolicy_;
S.modePolicy_ = (mode) => {
  if (state !== "granted" || mode === "disabled" || reading) return "disabled";
  const signal = generation;
  reading = true;
  try {
    if (
      !(navigator as Navigator & { globalPrivacyControl?: boolean })
        .globalPrivacyControl &&
      (dnt
        ? dnt(mode) === mode
        : !/^(1|yes)$/i.test(String(navigator.doNotTrack).trim())) &&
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
    refreshMode();
  }
  syncMode();
  if (signal === generation && value === "granted") {
    state = value;
    refreshMode();
  }
};
api.getAnalyticsConsent = () => ({
  state,
  timedOut:
    state === "unknown" &&
    Date.now() - since >= (cfg.cmp?.timeoutMs ?? Infinity),
});
