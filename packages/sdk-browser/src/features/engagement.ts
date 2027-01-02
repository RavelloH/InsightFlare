import type { RuntimeConfig } from "@insightflare/sdk-config/runtime";
import { allowed, off, S, syncMode, type Visit } from "../kernel";
import { hideHooks } from "./hide";
import { listen } from "./listen";
import { record } from "./record";

declare const cfg: RuntimeConfig;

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

(() => {
  const FEATURE = "engagement";
  const DAY_MS = 86400000;
  const { idleTimeoutMs, minSegmentMs } = cfg.engagement!;
  const now = () => performance.now();
  let segment: Segment | undefined;
  let skipped = false;

  function count(part: Segment) {
    const t = Math.min(now(), part.start_ + DAY_MS);
    part.active_ += Math.max(0, Math.min(t, part.until_) - part.counted_);
    part.counted_ = t;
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
    const t = now();
    segment = {
      visit_: S.visit_,
      epoch_: S.epoch_,
      start_: t,
      counted_: t,
      until_: t + idleTimeoutMs,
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
  let activityAdded: unknown;
  const onActivity = (event: Event) => {
    const part = segment;
    // Scrolling fires all the time; check trust and the 1 s window before
    // running syncMode() / privacy signal checks.
    if (!event.isTrusted || (part && now() < part.counted_ + 1000)) return;
    syncMode();
    if (!allowed() || off(FEATURE)) return;
    begin();
    if (!part || segment != part) return;
    count(part);
    part.until_ = part.counted_ + idleTimeoutMs;
  };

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
  listen("visibilitychange", FEATURE, begin);
  listen("pageshow", FEATURE, begin);
  S.modes_.push(() => {
    if (segment?.epoch_ != S.epoch_) segment = undefined;
    if (!allowed()) return void (skipped = false);
    begin();
    if (!activityAdded)
      for (const type of ["pointerdown", "keydown", "wheel", "touchmove"])
        addEventListener(type, (activityAdded = onActivity), {
          capture: true,
          passive: true,
        });
  });
})();
