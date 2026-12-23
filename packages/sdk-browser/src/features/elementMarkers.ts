import type { ElementMarker } from "@insightflare/sdk-config/element-observations";
import { capture, live, off, S, settle } from "../kernel";

export const excluded = (el: Element) =>
  !!el.closest(
    "[data-insightflare-ignore],[data-insightflare-private],[data-insightflare-mask],input,textarea,select,[contenteditable]:not([contenteditable=false])",
  );
export const elementAllowed = (feature: string) =>
  S.mode_ === "active" &&
  !off(feature) &&
  !/^(1|yes)$/i.test(String(navigator.doNotTrack).trim()) &&
  !(navigator as Navigator & { globalPrivacyControl?: boolean })
    .globalPrivacyControl;
export function marker(
  el: Element,
  attr: string,
  rules: readonly ElementMarker[],
) {
  const value = el.getAttribute(attr);
  return value !== null
    ? rules.find((r) => r.key === value)
    : rules.find((r) => r.selector && el.matches(r.selector));
}

export function emitElement(
  feature: string,
  name: string,
  properties: Record<string, string | number>,
  epoch: number,
) {
  settle();
  const href = location.href,
    startVisit = S.visit_;
  const deliveryPermitted = () => live(epoch) && elementAllowed(feature);
  const check = () =>
    deliveryPermitted() && location.href === href && S.visit_ === startVisit;
  if (!check()) return;
  const visit = S.visit_?.href_ === location.href ? S.visit_ : null;
  return capture(
    {
      kind: "event",
      name,
      identity: visit
        ? { kind: "visit", visitId: visit.id_ }
        : { kind: "standalone" },
      properties,
    },
    visit,
    Date.now(),
    {
      context: {
        hostname: location.hostname,
        pathname: "/__insightflare_path_withheld__",
      },
      permitted: check,
      deliveryPermitted_: deliveryPermitted,
    },
  );
}
