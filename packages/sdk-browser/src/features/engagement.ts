import type { RuntimeConfig } from "@insightflare/sdk-config/runtime";
import { allowed, off, S, type Visit } from "../kernel";
import { hideHooks } from "./hide";
import { listen } from "./listen";
import { record } from "./record";

declare const cfg: RuntimeConfig;
const FEATURE = "engagement";
const DAY_MS = 86400000;
const { idleTimeoutMs, minSegmentMs } = cfg.engagement!;

/** One stretch of a page being in view. */
interface Segment {
  visit_?: Visit | null;
  epoch_: number;
  start_: number;
  /** Time has been added up to here. */
  counted_: number;
  /** Active until then, unless something else happens. */
  until_: number;
  active_: number;
}
let segment: Segment | undefined;
let skipped = false;

function count(part: Segment) {
  const now = Math.min(performance.now(), part.start_ + DAY_MS);
  part.active_ += Math.max(0, Math.min(now, part.until_) - part.counted_);
  part.counted_ = now;
}

function begin() {
  if (
    segment ||
    skipped ||
    document.hidden ||
    !allowed() ||
    // The first automatic page view is about to open the visit.
    (!S.visit_ && S.auto_ && !off("pageview"))
  )
    return;
  const now = performance.now();
  segment = {
    visit_: S.visit_,
    epoch_: S.epoch_,
    start_: now,
    counted_: now,
    until_: now + idleTimeoutMs,
    active_: 0,
  };
}

function end(reason: "hidden" | "route" | "leave") {
  const part = segment;
  segment = undefined;
  if (!part || part.epoch_ != S.epoch_) return;
  count(part);
  const visibleMs = Math.floor(part.counted_ - part.start_);
  const activeMs = Math.min(visibleMs, Math.floor(part.active_));
  if (visibleMs >= minSegmentMs && activeMs)
    record(
      FEATURE,
      "#engagement",
      {
        activeMs,
        visibleMs,
        idleMs: visibleMs - activeMs,
        endReason: reason,
        method: "activity_timeout",
      },
      part.visit_ ?? null,
    );
}

// Only that something happened counts, never what or where.
for (const type of ["pointerdown", "keydown", "wheel", "touchmove"])
  listen(type, FEATURE, (event) => {
    if (!event.isTrusted) return;
    begin();
    // Scrolling fires all the time; once per second is precise enough.
    if (!segment || performance.now() < segment.counted_ + 1000) return;
    count(segment);
    segment.until_ = segment.counted_ + idleTimeoutMs;
  });

const nextVisit = S.onVisit_;
S.onVisit_ = (visit) => {
  nextVisit?.(visit);
  skipped = false;
  end("route");
  begin();
};
const nextSkip = S.onSkip_;
S.onSkip_ = () => {
  nextSkip?.();
  skipped = true;
  end("route");
};
hideHooks.push((leave) => end(leave ? "leave" : "hidden"));
for (const type of ["visibilitychange", "pageshow"])
  listen(type, FEATURE, begin);
S.modes_.push(() => {
  if (segment?.epoch_ != S.epoch_) segment = undefined;
  if (!allowed()) skipped = false;
  begin();
});
