// Delivered only when site policy respects the browser's Do Not Track flag.
import { S, type Mode } from "../kernel";

S.modePolicy_ = (mode): Mode => {
  try {
    if (!/^(1|yes)$/i.test(String(navigator.doNotTrack).trim())) return mode;
  } catch {
    // Unreadable privacy signal: stay disabled.
  }
  return "disabled";
};
// An initial opt-out holds for this whole document.
S.locked_ = (S.mode_ = S.modePolicy_("active")) == "disabled";
