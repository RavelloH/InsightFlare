import "./observation";
import { api, capture, live, S, settle } from "../kernel";
import { elementAllowed, excluded, marker } from "./elementMarkers";
import { listen } from "./listen";
import type { RuntimeConfig } from "@insightflare/sdk-config/runtime";
declare const cfg: RuntimeConfig;
const feature = "anchorNavigation";
let starts: number[] = [],
  pending:
    | undefined
    | {
        epoch: number;
        destination: string;
        record: Event;
        at: number;
        key: string;
        method: "link" | "keyboard";
      };
const emit = (
  key: string,
  method: "link" | "keyboard" | "app",
  action: "navigate" | "back_to_top",
  epoch: number,
) => {
  const allowed = () => live(epoch) && elementAllowed(feature);
  if (!allowed() || !cfg.anchorNavigation) return false;
  const t = performance.now();
  starts = starts.filter((x) => t - x < 60000);
  if (starts.length >= cfg.anchorNavigation.maxPerMinute) return false;
  starts.push(t);
  return !!capture(
    {
      kind: "event",
      name: "#anchor_navigation",
      identity: { kind: "standalone" },
      properties: { anchorKey: key, method, action },
    },
    null,
    Date.now(),
    {
      context: {
        hostname: location.hostname,
        pathname: "/__insightflare_path_withheld__",
      },
      permitted: allowed,
    },
  );
};
listen("click", feature, (event) => {
  pending = undefined;
  settle();
  if (!event.isTrusted || !elementAllowed(feature) || !cfg.anchorNavigation)
    return;
  const mouse = event as MouseEvent;
  if (
    mouse.button !== 0 ||
    mouse.altKey ||
    mouse.ctrlKey ||
    mouse.metaKey ||
    mouse.shiftKey
  )
    return;
  const path = event.composedPath();
  if (path.some((e) => e instanceof Element && excluded(e))) return;
  const el = path.find((e) => e instanceof Element && e.matches("a[href]"));
  if (
    !(el instanceof Element) ||
    el.hasAttribute("download") ||
    (el.getAttribute("target") && el.getAttribute("target") !== "_self")
  )
    return;
  const m = marker(
    el,
    "data-insightflare-anchor",
    cfg.anchorNavigation.markers,
  );
  if (!m) return;
  try {
    const u = new URL(el.getAttribute("href")!, document.baseURI),
      p = new URL(location.href);
    // Exclude SPA/hash routes and encoded/private fragment shapes. The URL
    // expected back from the native navigation never leaves this tab.
    if (
      u.origin !== p.origin ||
      u.pathname !== p.pathname ||
      u.search !== p.search ||
      u.hash === p.hash ||
      !/^#[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(u.hash) ||
      u.username ||
      u.password
    )
      return;
    pending = {
      epoch: S.epoch_,
      destination: u.href,
      record: event,
      at: performance.now(),
      key: m.key,
      method: mouse.detail === 0 ? "keyboard" : "link",
    };
    window.setTimeout(() => {
      if (pending && performance.now() - pending.at >= 1500)
        pending = undefined;
    }, 1500);
  } catch {
    /* Invalid link targets never produce a record. */
  }
});
listen("hashchange", feature, (event) => {
  const p = pending;
  pending = undefined;
  if (
    p &&
    event.isTrusted &&
    !p.record.defaultPrevented &&
    p.destination === location.href &&
    performance.now() - p.at < 1500
  )
    emit(p.key, p.method, "navigate", p.epoch);
});
api.reportAnchorNavigation = (key, action) => {
  settle();
  const config = cfg.anchorNavigation;
  return (
    !!config &&
    config.allowApp &&
    (action === "navigate" || action === "back_to_top") &&
    config.markers.some((m) => m.key === key) &&
    emit(key, "app", action, S.epoch_)
  );
};
S.modes_.push((m) => {
  if (m !== "active") {
    pending = undefined;
    starts = [];
  }
});
