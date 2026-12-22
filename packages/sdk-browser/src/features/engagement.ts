import "./observation";
import { hideHooks } from "./hide";
import { listen } from "./listen";
import { capture, live, off, S, settle, type Visit } from "../kernel";
import type { RuntimeConfig } from "@insightflare/sdk-config/runtime";
declare const cfg: RuntimeConfig;

const feature = "engagement",
  maxMs = 86400000;
const options = cfg.engagement!;
type Segment = {
  epoch: number;
  start: number;
  last: number;
  until: number;
  active: number;
};
let visit: Visit | null | undefined;
let segment: Segment | undefined;
let emitted = 0,
  suspended = false;
const permit = () =>
  S.mode_ === "active" &&
  !off(feature) &&
  !/^(1|yes)$/i.test(String(navigator.doNotTrack).trim()) &&
  (navigator as Navigator & { globalPrivacyControl?: boolean })
    .globalPrivacyControl !== true;
function account(part: Segment, now: number) {
  const t = Math.min(now, part.start + maxMs);
  part.active += Math.max(0, Math.min(t, part.until) - part.last);
  part.last = t;
}
function begin(now: number, grace: boolean) {
  if (
    visit &&
    S.visit_ === visit &&
    !suspended &&
    !document.hidden &&
    permit() &&
    emitted < options.maxSegmentsPerView
  )
    segment = {
      epoch: S.epoch_,
      start: now,
      last: now,
      until:
        now +
        (grace ? Math.min(5000, options.idleTimeoutMs) : options.idleTimeoutMs),
      active: 0,
    };
}
function end(reason: "hidden" | "route" | "leave") {
  const part = segment,
    owner = visit;
  segment = undefined;
  if (
    !part ||
    !owner ||
    !live(part.epoch) ||
    !permit() ||
    emitted >= options.maxSegmentsPerView
  )
    return;
  account(part, performance.now());
  const visibleMs = Math.floor(part.last - part.start),
    activeMs = Math.min(visibleMs, Math.floor(part.active));
  if (visibleMs < options.minSegmentMs || activeMs <= 0) return;
  emitted++;
  const permitted = () => live(part.epoch) && permit();
  capture(
    {
      kind: "event",
      name: "#engagement",
      identity: { kind: "visit", visitId: owner.id_ },
      properties: {
        activeMs,
        visibleMs,
        idleMs: visibleMs - activeMs,
        endReason: reason,
        method: "activity_timeout",
      },
    },
    owner,
    Date.now(),
    {
      context: {
        hostname: new URL(owner.href_).hostname,
        pathname: "/__insightflare_path_withheld__",
      },
      permitted,
    },
  );
}
function maybeBegin() {
  if (options.initialActivity === "grace" && !segment)
    begin(performance.now(), true);
}
const onVisit = S.onVisit_;
S.onVisit_ = (next) => {
  end("route");
  visit = next;
  emitted = 0;
  maybeBegin();
  onVisit?.(next);
};
S.modes_.push((mode) => {
  if (mode !== "active") {
    segment = undefined;
    visit = undefined;
    emitted = 0;
    return;
  }
  if (visit !== S.visit_) {
    segment = undefined;
    visit = S.visit_;
    emitted = 0;
  }
  maybeBegin();
});
function activity(e: Event) {
  if (!e.isTrusted || (e as KeyboardEvent).repeat) return;
  settle();
  if (!permit()) {
    segment = undefined;
    return;
  }
  if (document.hidden || suspended || !visit || visit !== S.visit_) return;
  if (
    e.target instanceof Element &&
    e.target.closest(
      "[data-insightflare-ignore],[data-insightflare-private],[data-insightflare-mask],input,textarea,select,[contenteditable]:not([contenteditable=false])",
    )
  )
    return;
  const now = performance.now();
  if (!segment) {
    begin(now, false);
    return;
  }
  account(segment, now);
  segment.until = now + options.idleTimeoutMs;
}
if (options.signals.includes("pointer")) {
  if ("PointerEvent" in window) listen("pointerdown", feature, activity);
  else {
    listen("mousedown", feature, activity);
    listen("touchstart", feature, activity);
  }
}
if (options.signals.includes("keyboard")) listen("keydown", feature, activity);
hideHooks.push((leave) => {
  end(leave ? "leave" : "hidden");
  if (leave) suspended = true;
});
listen("visibilitychange", feature, () => {
  if (!document.hidden) maybeBegin();
});
listen("pageshow", feature, (e) => {
  if ((e as PageTransitionEvent).persisted) {
    suspended = false;
    maybeBegin();
  }
});
