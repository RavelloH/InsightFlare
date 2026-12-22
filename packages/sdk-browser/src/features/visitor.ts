// Persistent anonymous visitor id, only while collection is active. Uses the
// v6 storage key for continuity; revocation deletes it.
import type { RuntimeConfig } from "@insightflare/sdk-config/runtime";
import { off, S, uuid } from "../kernel";

declare const cfg: RuntimeConfig;

const key = "__insightflare_visitor_" + cfg.site + "__";
let id: string | undefined;
S.visitor_ = () => (off("visitor") ? undefined : id);
/** Without usable storage there is no visitor id. */
const load = (fresh?: unknown) => {
  id = undefined;
  try {
    let saved = (!fresh && localStorage.getItem(key)) || "";
    // A corrupt stored value must not invalidate every pageview.
    if (!/^[\w-]{1,128}$/.test(saved))
      localStorage.setItem(key, (saved = uuid()));
    id = saved;
  } catch {
    // Storage unavailable.
  }
};
S.modes_.push((mode) => {
  try {
    if (mode == "active") id || off("visitor") || load();
    else if (id) ((id = undefined), localStorage.removeItem(key));
  } catch {
    // Storage became unavailable.
  }
});
// Only an id this page holds (active, consented) is rotated.
S.rotate_ = () => id && load(1);
