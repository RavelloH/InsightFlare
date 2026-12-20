// Optional explicit local adapter. No CMP discovery, storage, events or network.
import type { RuntimeConfig } from "../config";
import { api, S, setMode, syncMode, type Mode } from "../kernel";
declare const cfg: RuntimeConfig;
let requested: Mode = "active";
let state: "unknown" | "granted" | "denied" = "unknown";
let since = Date.now();
let generation = 0;
// Install before boot runs the first mode hook. Unknown is never Deferred pending.
S.mode_ = "disabled";
S.modePolicy_ = (mode) => {
  requested = mode;
  try {
    if (
      !(navigator as Navigator & { globalPrivacyControl?: boolean })
        .globalPrivacyControl &&
      !/^(1|yes)$/i.test(String(navigator.doNotTrack).trim()) &&
      state === "granted"
    )
      return mode;
  } catch {
    /* Unreadable privacy signal: stay disabled. */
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
    setMode(requested);
  }
  syncMode();
  if (signal !== generation) return;
  if (value === "granted") state = value;
  setMode(requested);
};
api.getAnalyticsConsent = () => ({
  state,
  timedOut:
    state === "unknown" &&
    Date.now() - since >= (cfg.cmp?.timeoutMs ?? Infinity),
});
