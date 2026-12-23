import { capture, live, off, options, S, settle } from "../kernel";
import type { listen } from "./listen";

type Feature =
  | "fileDownloads"
  | "contactLinks"
  | "shareTracking"
  | "internalLinks"
  | "outbound";
// Slot 0 is independent Outbound. Slots 1–4 are download, contact, share,
// and internal. A matched handler consumes the category even when its capture
// is vetoed. Optional fragments register only their own classifier.
type LinkHandler = (el: Element, e: MouseEvent) => true | void;
const routes: Array<[Feature, LinkHandler] | undefined> = [];
let listening = false;

/** Capability absence must not silently transmit an unrewritten URL. */
export function hasUrlHook() {
  try {
    return options().transformUrl !== undefined;
  } catch {
    return true;
  }
}

export const linkAllowed = (f: Feature) =>
  S.mode_ === "active" &&
  !off(f) &&
  !/^(1|yes)$/i.test(String(navigator.doNotTrack).trim()) &&
  (navigator as Navigator & { globalPrivacyControl?: boolean })
    .globalPrivacyControl !== true;
export function onActivation(
  install: typeof listen,
  priority: 0 | 1 | 2 | 3 | 4,
  feature: Feature,
  handler: LinkHandler,
) {
  routes[priority] = [feature, handler];
  if (listening) return;
  listening = true;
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
      for (let i = 0; i < routes.length; i++) {
        const route = routes[i];
        if (route && linkAllowed(route[0]) && route[1](el, e) && i !== 0) break;
      }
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
