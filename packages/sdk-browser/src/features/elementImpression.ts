import type { RuntimeConfig } from "@insightflare/sdk-config/runtime";
import { allowed, off, S } from "../kernel";
import { isPrivate } from "./elementsCore";
import { groupOf, nameOf } from "./elementsName";
import { listen } from "./listen";
import { record, viewOf } from "./record";

declare const cfg: RuntimeConfig;
const FEATURE = "elementImpression";
const MARK = "data-insightflare-impression";
const { selectors, threshold, minVisibleMs } = cfg.elementImpression!;
const CHOSEN = ["[" + MARK + "]", ...selectors].join();

/** Elements in view, but not for long enough yet. */
const waiting = new Map<
  Element,
  { timer_: ReturnType<typeof setTimeout>; ratio_: number }
>();
let observer: IntersectionObserver | undefined;
let changes: MutationObserver | undefined;
let view: string | undefined;
let seen = new Set<string>();

function seenLongEnough(element: Element) {
  const { ratio_ } = waiting.get(element)!;
  waiting.delete(element);
  const name = nameOf(element, MARK);
  if (
    name &&
    !seen.has(name) &&
    element.isConnected &&
    !isPrivate(element) &&
    record(FEATURE, "#element_impression", {
      name,
      group: groupOf(element),
      visibleRatio: ratio_,
    })
  ) {
    seen.add(name);
    observer?.unobserve(element);
  }
}

function changed(entries: IntersectionObserverEntry[]) {
  for (const { target, isIntersecting, intersectionRatio } of entries) {
    const state = waiting.get(target);
    const ratio = Math.min(100, Math.round(intersectionRatio * 100));
    if (!isIntersecting || ratio < threshold) {
      clearTimeout(state?.timer_);
      waiting.delete(target);
    } else if (state) state.ratio_ = ratio;
    else
      waiting.set(target, {
        ratio_: ratio,
        timer_: setTimeout(seenLongEnough, minVisibleMs, target),
      });
  }
}

function find(root: ParentNode) {
  if ((root as Element).matches?.(CHOSEN)) observer!.observe(root as Element);
  root.querySelectorAll(CHOSEN).forEach((item) => observer!.observe(item));
}

/** Also for a new visit: what is still in view was seen on that page too. */
function start() {
  observer?.disconnect();
  changes?.disconnect();
  for (const { timer_ } of waiting.values()) clearTimeout(timer_);
  waiting.clear();
  if (
    !("IntersectionObserver" in window) ||
    !allowed() ||
    off(FEATURE) ||
    document.hidden
  )
    return;
  const next = viewOf(S.visit_);
  if (view != next) seen = new Set();
  view = next;
  // Steps above the threshold keep the recorded ratio close to the real one.
  observer = new IntersectionObserver(changed, {
    threshold: [0, 1, 2, 3, 4, 5].map(
      (step) => (threshold + (step * (100 - threshold)) / 5) / 100,
    ),
  });
  find(document);
  changes = new MutationObserver((records) => {
    for (const { addedNodes } of records)
      addedNodes.forEach((node) => {
        if (node.nodeType == 1) find(node as Element);
      });
  });
  changes.observe(document, { childList: true, subtree: true });
}

const nextVisit = S.onVisit_;
S.onVisit_ = (visit) => {
  nextVisit?.(visit);
  start();
};
const nextSkip = S.onSkip_;
S.onSkip_ = () => {
  nextSkip?.();
  start();
};
S.modes_.push(start);
// Nothing is seen in a hidden tab.
for (const type of ["visibilitychange", "pageshow"])
  listen(type, FEATURE, start);
