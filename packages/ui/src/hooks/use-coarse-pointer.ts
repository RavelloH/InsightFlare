import * as React from "react";

const QUERY = "(pointer: coarse)";

function subscribe(onChange: () => void) {
  const media = window.matchMedia?.(QUERY);
  media?.addEventListener?.("change", onChange);
  return () => media?.removeEventListener?.("change", onChange);
}

const getSnapshot = () => window.matchMedia?.(QUERY).matches ?? false;

/** Whether the primary pointer is a finger, whatever the window width. */
export function useIsCoarsePointer() {
  return React.useSyncExternalStore(subscribe, getSnapshot, () => false);
}
