import { allowed, off, S, syncMode } from "../kernel";

/** Install a window capture listener the first time collection is allowed.
 * It stays inert while collection is off or the feature is disabled at
 * runtime. Document events (click, submit, visibilitychange) reach window. */
export function listen(
  type: string,
  feature: string,
  handler: (event: Event) => void,
) {
  let added: unknown;
  S.modes_.push(() => {
    if (!added && allowed())
      addEventListener(
        type,
        // Observe live options before any state is read: a live re-grant
        // resumes collection, a live change voids the old Visit.
        (added = (event: Event) => {
          syncMode();
          if (allowed() && !off(feature)) handler(event);
        }),
        // Never holds up scrolling.
        { capture: true, passive: true },
      );
  });
}
