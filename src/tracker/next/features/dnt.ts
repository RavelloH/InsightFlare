// Delivered only when site policy respects the browser's Do Not Track flag.
import { S, type Mode } from "../kernel";

const dntPolicy = (mode: Mode): Mode => {
  try {
    if (!/^(1|yes)$/i.test(String(navigator.doNotTrack).trim())) return mode;
  } catch {
    // Unreadable privacy signal: stay disabled.
  }
  return "disabled";
};

if (dntPolicy("active") === "disabled") {
  // Preserve the existing initial opt-out for this document.
  S.mode_ = "disabled";
  S.locked_ = true;
} else S.modePolicy_ = dntPolicy;
