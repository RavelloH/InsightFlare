import { capture, live, off, S, settle } from "../kernel";
import type { listen } from "./listen";

type Feature = "internalLinks" | "contactLinks" | "shareTracking" | "outbound";
type LinkHandler = (el: Element, e: MouseEvent) => void;
const routes: [Feature, LinkHandler][] = [];

export const linkAllowed = (f: Feature) =>
  S.mode_ === "active" &&
  !off(f) &&
  !/^(1|yes)$/i.test(String(navigator.doNotTrack).trim()) &&
  (navigator as Navigator & { globalPrivacyControl?: boolean })
    .globalPrivacyControl !== true;
export function onActivation(
  install: typeof listen,
  feature: Feature,
  handler: LinkHandler,
) {
  routes.push([feature, handler]);
  if (routes.length !== 1) return;
  for (const t of ["click", "auxclick"])
    install(t, "linkActivation", (event) => {
      const e = event as MouseEvent;
      if (!e.isTrusted || (t === "click" ? e.button !== 0 : e.button !== 1))
        return;
      const el = e.target;
      if (
        !(el instanceof Element) ||
        !el.isConnected ||
        el.closest("[data-insightflare-ignore],[data-insightflare-private]")
      )
        return;
      for (const [f, h] of routes) if (linkAllowed(f)) h(el, e);
    });
}
export function emitLink(
  f: Feature,
  name: string,
  properties: Record<string, string>,
) {
  settle();
  if (!linkAllowed(f)) return false;
  const epoch = S.epoch_,
    v = S.visit_,
    gate = () => live(epoch) && linkAllowed(f);
  return !!capture(
    {
      kind: "event",
      name,
      properties,
      identity:
        v && v.href_ === location.href
          ? { kind: "visit", visitId: v.id_ }
          : { kind: "standalone" },
    },
    v,
    Date.now(),
    {
      context: {
        hostname: location.hostname,
        pathname: "/__insightflare_path_withheld__",
      },
      permitted: gate,
      deliveryPermitted_: gate,
    },
  );
}
export function markedKey(
  el: Element,
  attr: string,
  keys: string[],
  field: string,
) {
  const key = el.getAttribute(attr);
  const out: Record<string, string> = {};
  if (key && keys.includes(key)) out[field] = key;
  return out;
}
