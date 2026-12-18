// Delivered only when site policy respects the browser's Do Not Track flag.
import { S } from "../kernel";

if (/^(1|yes)$/i.test(String(navigator.doNotTrack).trim())) {
  S.mode_ = "disabled";
  S.locked_ = true;
}
