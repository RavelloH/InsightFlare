// Shared page-hide capability: one visibilitychange(hidden) + pagehide
// listener for every consumer (lifecycle, vitals, queue). Requests started
// by the hooks use fetch keepalive so they outlive the page.
import { S, settle } from "../kernel";

/** Capture hooks run in registration order; unload is true for pagehide. */
export const hideHooks: Array<(unload: boolean, timestamp: number) => void> =
  [];

function hide(unload: boolean, event: Event) {
  S.hiding_ = true;
  settle();
  // Hooks isolate their own errors (capture never throws). A revocation
  // inside a hook stops the later ones through their mode hooks.
  for (const hook of hideHooks) hook(unload, event.timeStamp);
  S.drain_?.(unload);
  S.hiding_ = false;
}

addEventListener("visibilitychange", (event) => {
  if (document.hidden) hide(false, event);
});
addEventListener("pagehide", (event) => hide(true, event));
