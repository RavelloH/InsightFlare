// Delivered unless the site chose not to respect browser privacy signals.
// Do Not Track and Global Privacy Control are one opt-out: either is enough.
import { S, type Mode } from "../kernel";

S.modePolicy_ = (mode): Mode => {
  try {
    if (
      (navigator as Navigator & { globalPrivacyControl?: boolean })
        .globalPrivacyControl !== true &&
      !/^(1|yes)$/i.test(String(navigator.doNotTrack).trim())
    )
      return mode;
  } catch {
    // Unreadable privacy signal: stay disabled.
  }
  return "disabled";
};
// An initial opt-out holds for this whole document.
S.locked_ = (S.mode_ = S.modePolicy_("active")) == "disabled";
