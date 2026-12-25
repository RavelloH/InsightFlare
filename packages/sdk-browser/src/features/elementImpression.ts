import type { RuntimeConfig } from "@insightflare/sdk-config/runtime";
import { S, settle } from "../kernel";
import {
  elementAllowed,
  emitElement,
  excluded,
  marker,
} from "./elementMarkers";
import "./observation";
declare const cfg: RuntimeConfig;

const name = "elementImpression";
const attr = "data-insightflare-impression";
let observer: IntersectionObserver | undefined;
let mutations: MutationObserver | undefined;
let attributes: MutationObserver | undefined;
let visited = new WeakSet<Element>();
let observedCount = 0;
let view = "";
let generation = 0;
let suspended = false;
const seen = new Set<string>();
const watching = new Map<
  Element,
  { timer?: number; ratio: number; key?: string }
>();

function disconnect() {
  generation++;
  observer?.disconnect();
  observer = undefined;
  mutations?.disconnect();
  mutations = undefined;
  attributes?.disconnect();
  attributes = undefined;
  for (const state of watching.values()) clearTimeout(state.timer);
  watching.clear();
}
/** A Visit is one view, whatever its URL does without opening another. */
function viewKey() {
  return S.visit_?.id_ ?? location.origin + location.pathname;
}
function refresh() {
  disconnect();
  settle();
  const conf = cfg.elementImpression;
  if (
    !conf ||
    suspended ||
    document.hidden ||
    !elementAllowed(name) ||
    typeof IntersectionObserver === "undefined"
  )
    return;
  const key = viewKey();
  if (key !== view) {
    seen.clear();
    visited = new WeakSet();
    observedCount = 0;
    view = key;
  }
  if (seen.size >= 20) return;
  const current = generation;
  const epoch = S.epoch_;
  const valid = () => {
    settle();
    return (
      current === generation &&
      !document.hidden &&
      !suspended &&
      elementAllowed(name) &&
      epoch === S.epoch_ &&
      view === viewKey()
    );
  };
  const connected = (el: Element) =>
    el.isConnected && el.ownerDocument === document;
  function update(entries: IntersectionObserverEntry[]) {
    if (!valid()) return;
    for (const entry of entries) {
      const el = entry.target,
        state = watching.get(el);
      if (!state) continue;
      if (!connected(el)) {
        unwatch(el);
        continue;
      }
      const rule = !excluded(el) && marker(el, attr, conf!.markers);
      state.ratio = Math.round(100 * entry.intersectionRatio);
      const above =
        entry.isIntersecting &&
        entry.intersectionRatio >= conf!.threshold / 100;
      if (!rule || !above || seen.has(rule.key) || rule.key !== state.key) {
        clearTimeout(state.timer);
        state.timer = undefined;
      }
      if (!rule || !above || seen.has(rule.key)) continue;
      state.key = rule.key;
      if (state.timer !== undefined) continue;
      state.timer = window.setTimeout(() => {
        if (!valid() || watching.get(el) !== state) return;
        const ticket = state.timer;
        const pending = observer?.takeRecords();
        if (pending?.length) update(pending);
        if (state.timer !== ticket || state.timer === undefined) return;
        state.timer = undefined;
        if (!connected(el)) {
          unwatch(el);
          return;
        }
        if (
          excluded(el) ||
          seen.has(rule.key) ||
          seen.size >= 20 ||
          marker(el, attr, conf!.markers)?.key !== rule.key
        )
          return;
        if (
          emitElement(
            name,
            "#element_impression",
            {
              elementKey: rule.key,
              ...(rule.group ? { group: rule.group } : {}),
              visibleRatio: state.ratio,
              threshold: conf!.threshold,
              minVisibleMs: conf!.minVisibleMs,
            },
            epoch,
          )
        )
          seen.add(rule.key);
        unwatch(el);
        if (seen.size >= 20) disconnect();
      }, conf!.minVisibleMs);
    }
  }
  const io = new IntersectionObserver(update, {
    threshold: [conf.threshold / 100],
  });
  observer = io;
  function unwatch(el: Element) {
    const state = watching.get(el);
    if (!state) return;
    clearTimeout(state.timer);
    io.unobserve(el);
    watching.delete(el);
  }
  const filter = [
    "[" + attr + "]",
    ...conf.markers.flatMap((m) => (m.selector ? [m.selector] : [])),
  ].join(",");
  function add(el: Element) {
    if (
      watching.size >= conf!.maxObserved ||
      watching.has(el) ||
      !connected(el) ||
      excluded(el)
    )
      return;
    const rule = marker(el, attr, conf!.markers);
    if (!rule || seen.has(rule.key)) return;
    if (!visited.has(el)) {
      if (observedCount >= conf!.maxObserved) return;
      visited.add(el);
      observedCount++;
    }
    attributes?.observe(el, {
      attributes: true,
      attributeFilter: attributesOfInterest,
    });
    watching.set(el, { ratio: 0, key: rule.key });
    io.observe(el);
  }
  function scan(root: Element | Document) {
    if (root instanceof Element && root.matches(filter)) add(root);
    if (watching.size >= conf!.maxObserved) return;
    for (const el of root.querySelectorAll(filter)) {
      add(el);
      if (watching.size >= conf!.maxObserved) break;
    }
  }
  const attributesOfInterest = [
    attr,
    "data-insightflare-ignore",
    "data-insightflare-private",
    "data-insightflare-mask",
    "contenteditable",
    "class",
    "id",
    ...conf.markers.flatMap((r) =>
      r.selector?.startsWith("[") ? [r.selector.slice(1, -1)] : [],
    ),
  ];
  if (typeof MutationObserver !== "undefined")
    attributes = new MutationObserver((items) => {
      if (!valid()) return;
      const targets = new Set<Element>();
      for (const { target } of items) targets.add(target as Element);
      for (const el of targets) {
        const state = watching.get(el);
        if (state) {
          const next =
            connected(el) && !excluded(el)
              ? marker(el, attr, conf!.markers)
              : undefined;
          if (next && next.key === state.key && !seen.has(next.key)) continue;
          unwatch(el);
        }
        add(el);
      }
    });
  scan(document);
  // Dynamic regions are explicit and bounded; not a document-wide mutation observer.
  const region = document.querySelector("[data-insightflare-impression-root]");
  if (region && typeof MutationObserver !== "undefined") {
    mutations = new MutationObserver((batch) => {
      if (!valid()) return;
      if (watching.size && batch.some((item) => item.removedNodes.length > 0)) {
        for (const [el, state] of watching) {
          if (
            !connected(el) ||
            excluded(el) ||
            marker(el, attr, conf!.markers)?.key !== state.key
          )
            unwatch(el);
        }
      }
      for (const item of batch) {
        for (const node of item.addedNodes)
          if (node instanceof Element) scan(node);
      }
    });
    mutations.observe(region, { childList: true, subtree: true });
  }
}
const prev = S.onVisit_;
S.onVisit_ = (visit) => {
  prev?.(visit);
  queueMicrotask(refresh);
};
S.modes_.push((mode) => {
  if (mode !== "active") {
    disconnect();
    seen.clear();
    visited = new WeakSet();
    observedCount = 0;
    view = "";
  } else queueMicrotask(refresh);
});
document.addEventListener("visibilitychange", refresh);
if (document.readyState === "loading")
  document.addEventListener("DOMContentLoaded", refresh, { once: true });
addEventListener("pagehide", () => {
  suspended = true;
  disconnect();
});
addEventListener("pageshow", () => {
  suspended = false;
  refresh();
});
